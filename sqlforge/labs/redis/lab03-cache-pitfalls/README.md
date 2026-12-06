# Lab 03：缓存三大问题复现（穿透 / 击穿 / 雪崩）+ 一致性

> 目标：把"穿透/击穿/雪崩"从名词变成**你亲眼看到的现象**，并且每种现象都配上对应的解法验证。
> 环境：Redis 7.4，主库 `127.0.0.1:6380`（写操作都打在主库）。

---

## 一、这个实验要证明什么

| 编号 | 论断 | 验证手段 |
|---|---|---|
| P1 | **穿透**：查不存在的 key → 缓存永远不命中 → 请求**每次**都打到 DB | `INFO commandstats` 的 `cmdstat_get:calls` 增量 + `MONITOR` |
| P2 | 空值缓存能挡住穿透，但只是"负缓存"，必须有**短 TTL**，否则新数据写不进缓存 | 空值缓存前后 GET 次数对比 |
| P3 | 布隆过滤器能在**请求进 Redis 之前**挡掉不存在的 key | `SETBIT/GETBIT` 模拟 |
| P4 | **击穿**：热点 key 过期瞬间，命中率断崖、`keyspace_misses` 暴涨 | `INFO stats` 的 `keyspace_hits/misses` |
| P5 | 互斥锁重建 vs 逻辑过期：一个"数据新鲜但会阻塞"，一个"永不阻塞但可能读到旧值" | 两种方案的 Lua 脚本 |
| P6 | **雪崩**：大量 key 同时过期 → `expired_keys` 集中跳增、延迟毛刺 | `INFO stats` + `redis-cli --latency` |
| P7 | TTL 加**随机抖动**能把"同一时刻集体过期"摊平成"均匀过期" | 加抖动前后 `expired_keys` 曲线对比 |
| P8 | "先删缓存再更新 DB"会产生**旧值被写回缓存**的长期脏数据窗口；"先更新 DB 再删缓存"没有这个窗口 | 时序推演 + 双删时序图 |

---

## 二、前置条件（含常用命令速查）

### 2.1 连接

```bash
redis-cli -h 127.0.0.1 -p 6380
```

### 2.2 监控命令速查（本实验的"仪表盘"）

| 命令 | 看什么 | 关键字段 |
|---|---|---|
| `redis-cli --latency` | 实时延迟 | 输出 `max avg min samples`，连续刷新 |
| `redis-cli --latency-history` | 延迟随时间变化 | 适合看雪崩前后的尖峰 |
| `redis-cli INFO commandstats` | 每个命令的调用次数/耗时 | `cmdstat_get:calls=N` —— **穿透的证据就在这里** |
| `redis-cli INFO stats` | 命中/过期统计 | `keyspace_hits`、`keyspace_misses`、`expired_keys` |
| `redis-cli SLOWLOG GET 10` | 慢命令 | 超过 `slowlog-log-slower-than`(10ms) 的命令 |
| `redis-cli MONITOR` | **每一条**命令流 | 穿透现场的最直接证据；会拖慢实例，慎用 |
| `redis-cli INFO keyspace` | 过期 key 数 | `db0:keys=N,expires=M` |

### 2.3 重要细节：`--no-raw` 才能区分"空值"和"未命中"

`redis-cli` **非交互**模式下，key 不存在时打印的是**空行**，和"缓存了一个空字符串"**完全一样**：

```bash
redis-cli -h 127.0.0.1 -p 6380 SET t:empty ""
redis-cli -h 127.0.0.1 -p 6380 GET t:empty        # 输出：空行（长度 0）
redis-cli -h 127.0.0.1 -p 6380 GET t:notexist     # 输出：空行（长度 0）  ← 两者无法区分！
redis-cli -h 127.0.0.1 -p 6380 --no-raw GET t:empty    # 输出：""   （长度 2）
redis-cli -h 127.0.0.1 -p 6380 --no-raw GET t:notexist # 输出：(nil) （长度 5）  ← 能区分
```

**所以本实验所有模拟业务逻辑的 GET 统一加 `--no-raw`**，用 `(nil)` 判断"缓存未命中"。
> 这不是 redis-cli 的坑，而是**业务上本来就要区分**的问题：真实代码里 `cache.get(k)` 返回 `null` 和返回 `""` 必须是两回事，否则空值缓存方案根本没法实现。

---

## 三、步骤

### 步骤 1：建立基线 + 打开仪表盘

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses|expired_keys'
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep cmdstat_get
redis-cli -h 127.0.0.1 -p 6380 INFO keyspace
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 5
```

**另开一个终端**跑延迟监控（保持运行）：

```bash
redis-cli -h 127.0.0.1 -p 6380 --latency
# 输出形如：0 1 0.61 66     (max avg min samples)
```

再开一个终端（可选）看命令流：

```bash
redis-cli -h 127.0.0.1 -p 6380 MONITOR
```

**预期观察**：`cmdstat_get:calls=...` 是一个累积计数器；`expired_keys` 是"本实例启动以来被删除的过期 key 总数"。

**证明了什么**：这三个指标是后面所有实验的"证据来源"。记住它们的语义：
- `cmdstat_get:calls` = **累计**调用次数 → 要看**增量**才有意义；
- `keyspace_hits/misses` = 累计命中/未命中 → 算**命中率**用 `hits/(hits+misses)`；
- `expired_keys` = 累计过期删除数 → **差值**能看出"这一秒过期了多少"。

---

### 步骤 2：穿透复现（查不存在的 key）

先写一个模拟业务逻辑的函数（这是本实验的核心工具）：

```bash
# 模拟业务代码：先查缓存，未命中就查 DB
# DB 用 echo 代替（真接 MySQL 的话把 echo 换成 mysql 查询）
get_or_db() {
  local key="$1"
  local v
  v=$(redis-cli -h 127.0.0.1 -p 6380 --no-raw GET "$key" 2>/dev/null)
  if [ "$v" = "(nil)" ]; then
    echo "DB-HIT   key=$key   (缓存未命中 -> 打 DB)"
  else
    echo "CACHE-HIT key=$key   value=$v"
  fi
}
```

制造"恶意/无效"的请求（模拟前端传了不存在的 id）：

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:cache:notexist
# 记录基线
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep cmdstat_get
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep keyspace_misses

for i in $(seq 1 100); do get_or_db "lab:cache:notexist" > /dev/null; done

redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep cmdstat_get
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep keyspace_misses
redis-cli -h 127.0.0.1 -p 6380 EXISTS lab:cache:notexist     # 预期：0（缓存里根本没有这个 key）
```

**预期观察**：
- `cmdstat_get:calls` **增加了 100**；
- `keyspace_misses` **增加了 100**；
- `EXISTS` = 0。

**证明了什么**：这就是**缓存穿透**的定义——请求的 key 在缓存和 DB 里都不存在，于是
1. 缓存**永远不命中**（`keyspace_misses` 单调上升）；
2. **100 个请求 = 100 次 DB 查询**（`cmdstat_get:calls` 增量 = DB 查询次数，1:1）；
3. 攻击者用不存在的 id 就能把你的 DB 打穿——**缓存在这里不但没帮上忙，还额外吃掉了 100 次 Redis 往返**。

> MONITOR 窗口里会看到 100 条连续的 `GET lab:cache:notexist`——这就是"无效请求打到数据库"的现场。
> 注意 `MONITOR` 本身会明显拖慢实例（它要把每条命令广播给所有监控连接），生产上严禁常开。

---

### 步骤 3：穿透解法一 —— 空值缓存（负缓存）

```bash
# 给"不存在的 key"缓存一个空值，TTL 短
redis-cli -h 127.0.0.1 -p 6380 SET lab:cache:notexist "" EX 60
redis-cli -h 127.0.0.1 -p 6380 --no-raw GET lab:cache:notexist   # 预期：""（不是 (nil)）
redis-cli -h 127.0.0.1 -p 6380 TTL lab:cache:notexist             # 预期：1~60

# 再打 100 次：这次应该全部 CACHE-HIT，DB 不再被访问
for i in $(seq 1 100); do get_or_db "lab:cache:notexist" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep cmdstat_get
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses'
```

**预期观察**：`cmdstat_get:calls` 仍然 +100（Redis 还是被访问了 100 次），但 **`keyspace_hits` +100、`keyspace_misses` 不再增长**。

**证明了什么**：
1. 空值缓存**不能减少 Redis 的请求数**（命令照发），但**能把打到 DB 的请求数从 100 降到 0**——这才是穿透要解决的问题。
2. **TTL 必须短**（60s / 300s）：因为一旦这个 id 真的被创建出来了，空值缓存会把"不存在"这个结论**锁住**直到过期。新数据要等 TTL 到了才能被缓存住。
3. 代价：缓存里存了一堆 `""`，占内存；且**语义变复杂**——所有读这个 key 的代码都必须能处理"空值 = 已知不存在"。

> 面试追问："空值缓存和布隆过滤器能同时用吗？"→ 能，且是标准组合：**布隆过滤器挡掉绝大多数不存在的 key（不打到 Redis）**，空值缓存兜住布隆过滤器的**假阳性**（布隆说"可能存在"但其实不存在 → 这时缓存一个空值，避免反复查 DB）。

---

### 步骤 4：穿透解法二 —— 布隆过滤器模拟

Redis 没有原生布隆过滤器（RedisBloom 模块才有），用 `SETBIT/GETBIT` 模拟一个最简单的：

```bash
# 定义布隆过滤器：100000 位（约 12.5KB），3 个哈希函数
BLOOM_KEY="lab:cache:bloom"
BLOOM_BITS=100000

bloom_hash() {  # $1=item $2=seed -> 位下标
  local h=$(printf '%s%s' "$1" "$2" | cksum | awk '{print $1}')
  echo $(( h % BLOOM_BITS ))
}

bloom_add() {   # 把 item 加进过滤器
  local item="$1"
  for s in 1 2 3; do
    redis-cli -h 127.0.0.1 -p 6380 SETBIT "$BLOOM_KEY" "$(bloom_hash "$item" "$s")" 1 > /dev/null
  done
}

bloom_maybe() { # 返回 0=可能存在(要查DB) 1=一定不存在(直接拒绝)
  local item="$1"
  for s in 1 2 3; do
    if [ "$(redis-cli -h 127.0.0.1 -p 6380 GETBIT "$BLOOM_KEY" "$(bloom_hash "$item" "$s")")" = "0" ]; then
      return 1     # 某个位是 0 -> 一定不存在
    fi
  done
  return 0         # 所有位都是 1 -> 可能存在
}

# 1) 把"数据库里真实存在的 100 个 id"加进过滤器
for i in $(seq 1 100); do bloom_add "user:$i"; done
redis-cli -h 127.0.0.1 -p 6380 STRLEN "$BLOOM_KEY"          # 预期：约 12500 字节

# 2) 测试
for id in user:1 user:50 user:100; do
  if bloom_maybe "$id"; then echo "$id -> 可能存在 -> 查 DB"; else echo "$id -> 一定不存在 -> 直接拒绝"; fi
done
for id in user:9999 user:12345 nonexistent; do
  if bloom_maybe "$id"; then echo "$id -> 可能存在 -> 查 DB"; else echo "$id -> 一定不存在 -> 直接拒绝"; fi
done
```

**预期观察**：
- `user:1` / `user:50` / `user:100`（已加入）→ "可能存在"；
- `user:9999` / `user:12345` / `nonexistent`（未加入）→ **"一定不存在"**；
- 布隆过滤器本身只占 ~12.5KB，却能表示 100 个（或理论上几十万个）元素。

**证明了什么**：
1. 布隆过滤器的核心性质：**说"不存在"就一定不存在**（无假阴性）；说"可能存在"**可能骗你**（假阳性）。
2. 它的价值在于**把拦截放在 Redis 之前**——请求在到达缓存之前就被挡掉，连一次 Redis 往返都不产生。
3. 布隆过滤器**不支持删除**（把某位置 0 会影响其他元素）；要删除只能用 Counting Bloom Filter 或 Cuckoo Filter。
4. 真实工程里通常用 **RedisBloom 模块**（`BF.RESERVE` / `BF.ADD` / `BF.EXISTS`），本实验是用 `SETBIT` 手搓的等价物。

---

### 步骤 5：击穿复现（热点 key 过期瞬间）

```bash
# 热点 key，5 秒后过期
redis-cli -h 127.0.0.1 -p 6380 SET lab:cache:hot v1 EX 5

# 第一批：key 还在，100% 命中
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses'
for i in $(seq 1 100); do redis-cli -h 127.0.0.1 -p 6380 GET lab:cache:hot > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses'

# 等 key 过期
sleep 5
redis-cli -h 127.0.0.1 -p 6380 TTL lab:cache:hot      # 预期：-2（已过期/不存在）

# 第二批：key 已过期，100% 未命中 —— 这就是击穿
for i in $(seq 1 100); do redis-cli -h 127.0.0.1 -p 6380 GET lab:cache:hot > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses'
```

> ⚠️ 注意：100 次 `redis-cli` 进程往返大约要 2 秒。**TTL 必须大于这一批的耗时**，否则第一批跑一半 key 就过期了，`misses` 会不为 0——那本身就是一次真实的击穿（可以留着当演示）。
> 生产上这批请求是**并发**的，100 个请求在几十毫秒内打完，TTL 几秒都嫌短。

**预期观察**：第一批之后 `keyspace_hits` +100；**第二批之后 `keyspace_misses` +100，`keyspace_hits` 不动**。

**证明了什么**：
1. **击穿 ≠ 穿透**：击穿的 key **是存在的**（在 DB 里），只是缓存里刚好过期了。区别在观察上：
   - 穿透：`misses` 持续涨，**缓存里永远不会出现这个 key**；
   - 击穿：`misses` 在**某个时刻集中跳增**，紧接着缓存被重新填充。
2. **单个热点 key 的过期瞬间，等价于一瞬间把这个 key 的全部并发请求都放行到 DB**。这个 key 的 QPS 有 10 万，DB 就瞬间吃 10 万 QPS——**一个 key 打穿整个数据库**。
3. 击穿的危害是**瞬时、尖峰**的；穿透是**持续、线性**的。排障时看 `keyspace_misses` 的**曲线形状**就能区分。

---

### 步骤 6：击穿解法 A —— 互斥锁重建（Lua 原子脚本）

只有第一个线程重建缓存，其余线程要么等待、要么降级返回旧值。

```bash
# 完整 Lua 脚本（推荐存成文件用 --eval，或单行用 EVAL）
# KEYS[1]=缓存 key  KEYS[2]=重建锁 key
# ARGV[1]=token  ARGV[2]=缓存 TTL 秒  ARGV[3]=重建出来的值
# 返回 {状态, 值}：1=命中 2=未命中且抢到锁(已重建) 3=未命中且没抢到锁
REBUILD_LUA='
local v = redis.call("GET", KEYS[1])
if v then
    return {1, v}
end
local lock = redis.call("SET", KEYS[2], ARGV[1], "NX", "PX", 5000)
if not lock then
    return {3, ""}
end
redis.call("SET", KEYS[1], ARGV[3], "EX", tonumber(ARGV[2]))
redis.call("DEL", KEYS[2])
return {2, ARGV[3]}
'
redis-cli -h 127.0.0.1 -p 6380 EVAL "$REBUILD_LUA" 2 lab:cache:hot lab:cache:lock tok-1 300 rebuilt-value
# 预期（管道/脚本模式下每个元素一行）：
#   2
#   rebuilt-value           ← 未命中 + 抢到锁 + 已重建
redis-cli -h 127.0.0.1 -p 6380 EVAL "$REBUILD_LUA" 2 lab:cache:hot lab:cache:lock tok-2 300 rebuilt-value
# 预期：
#   1
#   rebuilt-value           ← 命中，直接返回
redis-cli -h 127.0.0.1 -p 6380 GET lab:cache:hot
```

> 在 **redis-cli 交互式 REPL** 里同样的命令会显示成 `1) 2) "rebuilt-value"`（带序号和引号）；脚本/管道模式下是纯文本分行。两种都是正常的。

**看"抢不到锁"的情况**（先手工占住锁）：

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:cache:hot
redis-cli -h 127.0.0.1 -p 6380 SET lab:cache:lock other-owner NX PX 5000   # 预期 OK（锁被占）
redis-cli -h 127.0.0.1 -p 6380 EVAL "$REBUILD_LUA" 2 lab:cache:hot lab:cache:lock tok-3 300 rebuilt-value
# 预期：
#   3
#   （第二行空）            ← 没抢到锁，调用方应该降级（返回旧值 / 返回兜底 / 快速失败）
```

**证明了什么**：
1. 用 **Lua 脚本**而不是"先 GET 再 SET"的原因是**原子性**：脚本在 Redis 里是单线程执行的，中间不会被别的命令插入。如果拆成三条命令，两个线程可能同时认为自己没命中、同时去重建。
2. 锁的 TTL（`PX 5000`）必须**大于**一次重建的耗时，否则锁先过期 → 又会有第二个线程进来重建。
3. 抢不到锁的线程**绝不能阻塞等待**（否则等于把击穿换成排队雪崩），应该**降级返回旧值**——所以真实系统通常还要保留一份"旧值"（逻辑过期方案就是干这个的）。

---

### 步骤 7：击穿解法 B —— 逻辑过期（永不过期 + 时间戳）

缓存不过期（或者 TTL 很长），值里带一个"逻辑过期时间"；读到过期时间戳就**返回旧值**，同时**异步触发重建**。

```bash
# KEYS[1]=缓存 hash（field: value / expire_at，expire_at 是毫秒时间戳）
# 返回 {是否已逻辑过期(0/1), 值}
LOGICAL_LUA='
local value = redis.call("HGET", KEYS[1], "value")
if not value then
    return {0, ""}
end
local t = redis.call("TIME")
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expireAt = tonumber(redis.call("HGET", KEYS[1], "expire_at") or "0")
local expired = 0
if now >= expireAt then
    expired = 1
end
return {expired, value}
'

# 写入一个"已经逻辑过期"的缓存
NOW=$(date +%s%3N)
redis-cli -h 127.0.0.1 -p 6380 DEL lab:cache:logical
redis-cli -h 127.0.0.1 -p 6380 HSET lab:cache:logical value v1 expire_at $((NOW - 1000))
redis-cli -h 127.0.0.1 -p 6380 EVAL "$LOGICAL_LUA" 1 lab:cache:logical
# 预期：
#   1
#   v1                     ← 已逻辑过期（但仍能拿到旧值 v1，不会阻塞）

# 改成未来时间 -> 未过期
redis-cli -h 127.0.0.1 -p 6380 HSET lab:cache:logical expire_at $((NOW + 60000))
redis-cli -h 127.0.0.1 -p 6380 EVAL "$LOGICAL_LUA" 1 lab:cache:logical
# 预期：
#   0
#   v1                     ← 未过期
```

> `date +%s%3N` 是 GNU date 的毫秒时间戳；Git Bash 支持，macOS/Linux 的 BSD date 不支持，要用 `python3 -c 'import time;print(int(time.time()*1000))'`。

**两个方案对比表**：

| | 互斥锁重建 | 逻辑过期 |
|---|---|---|
| 触发时机 | key **物理过期** | key **逻辑过期**（时间戳） |
| 并发读行为 | 一个重建，其余**等待或降级** | 全部**立即返回旧值**，后台异步重建 |
| 数据新鲜度 | 新（重建完成即最新） | 可能读到旧值 |
| 对 DB 的压力 | 重建瞬间有 1 次 DB 查询 | 重建瞬间有 1 次 DB 查询 |
| 延迟毛刺 | 有（等待锁/降级路径） | **无**（读路径永不阻塞） |
| 复杂度 | 需要锁 + 释放逻辑 + 超时兜底 | 需要在 value 里带时间戳 + 异步任务 |
| 适合 | 数据不能旧、且能接受短暂降级 | **读多写少、要求 P99 稳定**（如首页/推荐） |

**证明了什么**：
1. 逻辑过期的本质是**把"缓存过期"从 Redis 的物理机制里拿出来，变成业务字段**——于是读路径永远不会因为过期而阻塞。
2. 代价是**可能返回过期数据**。所以它的前提是业务能接受（"最多旧 5 秒"）。
3. `redis.call("TIME")` 在脚本内部取服务器时间，好处是**不受客户端时钟漂移影响**。

---

### 步骤 8：雪崩复现（批量相同 TTL）

```bash
# 批量写 1000 个 key，TTL 完全相同（60s）
redis-cli -h 127.0.0.1 -p 6380 DEL lab:cache:snow:1 lab:cache:snow:2 > /dev/null
for i in $(seq 1 1000); do
  printf 'SET lab:cache:snow:%d v%d EX 60\r\n' "$i" "$i"
done | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null

redis-cli -h 127.0.0.1 -p 6380 INFO keyspace
# 预期：db0:keys=...,expires=1000   ← 1000 个 key 都带过期时间
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep expired_keys   # 记下基线
```

**另开终端**观察延迟（这一步建议提前 60 秒就开起来）：

```bash
redis-cli -h 127.0.0.1 -p 6380 --latency-history
```

等这批 key 集体过期后：

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep expired_keys
# 预期：一次性跳增 1000
```

**证明了什么**：
1. **雪崩 = 大量 key 在同一时刻集体过期**。表现是 `expired_keys` 在某一秒**跳增一个台阶**，而不是平滑上升。
2. 危害：这一瞬间所有请求都 miss → 全部回源 DB → **DB 被打穿**（比击穿严重，因为是成千上万个 key 同时失效）。
3. `INFO keyspace` 的 `expires=` 能看出"有多少 key 带 TTL"，这是雪崩风险的**预警指标**。

> 雪崩还有一个来源：**Redis 实例宕机**——所有 key 同时"消失"。这时必须靠**多级缓存 / 熔断降级 / 数据预热**兜底，不是调 TTL 能解决的。

---

### 步骤 9：雪崩解法 —— TTL 加随机抖动

```bash
# 同样 1000 个 key，但 TTL 加 0~10 秒的随机抖动
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:cache:snow:*' | xargs -r redis-cli -h 127.0.0.1 -p 6380 DEL
for i in $(seq 1 1000); do
  ttl=$((60 + RANDOM % 11))          # 60~70 秒随机
  printf 'SET lab:cache:jitter:%d v%d EX %d\r\n' "$i" "$i" "$ttl"
done | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null

redis-cli -h 127.0.0.1 -p 6380 INFO keyspace
# 预期：expires=1000（数量一样，但到期时刻被摊平到 10 秒的窗口里）
```

**怎么"看见"抖动效果**：

```bash
# 观察每个 key 的 TTL 是否分散
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:cache:jitter:*' | head -5 | \
  while read k; do printf '%s TTL=%s\n' "$k" "$(redis-cli -h 127.0.0.1 -p 6380 TTL "$k")"; done
# 预期：TTL 值各不相同（60~70 之间），而不是全一样
```

**预期观察**：不加抖动时，1000 个 key 的 TTL **完全相同**；加抖动后 TTL **分散在 60~70**。

**证明了什么**：
1. 抖动把"一次集体失效"摊成"**每秒失效一小撮**"，把尖峰削成波浪。这是**成本最低、收益最高**的一个改动，一行代码的事。
2. 抖动的**幅度**要能覆盖"重建一个 key 的耗时"：如果重建要 5 秒，抖动至少给 5 秒以上的窗口。
3. 抖动也有副作用：**数据新鲜度变差**（TTL 最长的那个 key 会多缓存 10 秒）。所以抖动幅度要在"削峰"和"新鲜度"之间取舍。

> 补充方案：**永不过期 + 后台定时刷新**（即步骤 7 的逻辑过期，本质上是"用主动刷新替代被动过期"，彻底消灭集体过期的可能）。

---

### 步骤 10：缓存一致性 —— 两种更新顺序的差别（重点）

#### 10.1 方案 A：先更新 DB，再删缓存（Cache-Aside 常用）

```text
时刻   线程A(写)                 线程B(读)                 缓存         DB
t1     UPDATE db = 2
t2     DEL cache
t3                              GET cache -> 1  (旧值)
```

**危险窗口**：`t1 ~ t2` 之间，别的线程可能读到**旧缓存**。
- 但这是**旧值**，不是错值；等 `t2` 删掉缓存后，下一次读会回源拿到新值 2。
- **不会把旧值写回缓存**（缓存里本来就还是 1，t2 直接删了）。

#### 10.2 方案 B：先删缓存，再更新 DB（看起来更"安全"，其实更危险）

```text
时刻   线程A(写)                 线程B(读)                    缓存      DB
t1     DEL cache
t2                              GET cache -> miss
t3                              SELECT db -> 1   (旧值)
t4                              SET cache = 1   ← 旧值被写回缓存！
t5     UPDATE db = 2
```

**危险窗口**：`t1 ~ t5`，线程 B 把**旧值 1 写回了缓存**。之后即使 A 更新了 DB，
**缓存里仍然是 1**，直到它自然过期为止——这是**长期脏数据**，不是一瞬间。

> 这就是为什么业界默认推荐 **"先更新 DB，再删缓存"**（Cache-Aside）。

#### 10.3 延迟双删（方案 B 的改良版）

```text
时刻   线程A(写)                          线程B(读)             缓存      DB
t1     DEL cache                          (第一次删)
t2     UPDATE db = 2
t3     sleep(延迟)   ← 等 B 把旧值写回来
t4     DEL cache                          (第二次删：清掉旧值)

线程B 在 t1~t4 之间仍然可能：
    GET cache -> miss -> SELECT db -> 1(旧) -> SET cache = 1
但 t4 的第二次 DEL 会把这份旧值删掉，
最坏情况只是"多一次回源 DB"，而不是"脏数据长期存在"。
```

**实现（伪代码）**：

```text
delete cache(key)
update db(key, value)
sleep(500ms)            # 延迟双删的"延迟"，需大于一次回源+写回耗时
delete cache(key)
```

#### 10.4 三种方案对比表

| | 先更新 DB 再删缓存 | 先删缓存再更新 DB | 延迟双删 |
|---|---|---|---|
| 脏数据窗口 | 无（只读到旧值） | **有**（旧值被写回） | 无（第二次删兜住） |
| 读到旧值的概率 | 低 | 中 | 低 |
| 额外代价 | 无 | 无 | 多一次 Redis 往返 + 一次 sleep |
| 能否保证强一致 | 否 | 否 | 否（只能缩短窗口） |
| 适用 | **默认选择** | 不推荐单独使用 | DB 压力大 / 对一致性要求高时 |

> **诚实的话**：三种方案都**不能保证强一致**。要强一致得靠：把缓存放进同一个事务边界（一般做不到）、用**版本号/时间戳**做 CAS 校验、或者直接**不用缓存**（对一致性要求极高的场景，绕过缓存 + 本地缓存 + 短 TTL）。
> 面试高频追问："先更新 DB 再删缓存也可能读到旧值啊？" → 是的，**但只是旧值不是错值**，而且窗口极短；这就是工程上可接受的原因。

---

### 步骤 11：把监控命令跑一遍（收尾体检）

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'keyspace_hits|keyspace_misses|expired_keys|evicted_keys'
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 10
redis-cli -h 127.0.0.1 -p 6380 INFO keyspace
redis-cli -h 127.0.0.1 -p 6380 --latency-history
```

**预期观察**：能把这几个指标的来源对上——
`cmdstat_get:calls`（Redis 被访问了多少次）→ `keyspace_hits/misses`（其中多少命中）→ `expired_keys`（多少 key 因为过期被删）→ `evicted_keys`（多少 key 因为内存不足被淘汰）→ `SLOWLOG`（哪些慢命令）。

**证明了什么**：**排查"缓存效果不好"的顺序**：
1. `INFO stats` 看命中率（`hits/(hits+misses)`）→ 判断是"大量未命中"还是"慢命令"；
2. 未命中多 → `commandstats` 看是哪条命令 → `MONITOR` 看请求打在什么 key 上；
3. `expired_keys` 跳增 → 查 TTL 是不是设得太短/太一致（雪崩）；
4. `evicted_keys` 跳增 → 是**内存淘汰**导致的 miss，不是 TTL 问题（这是最容易被误诊的一种）；
5. `SLOWLOG` → 有没有慢命令拖垮整体。

---

## 四、结论（留空表格，自己填）

| 编号 | 我观察到的现象（写具体数值） | 它证明了什么 | 与预期一致？ |
|---|---|---|---|
| P1 | | | |
| P2 | | | |
| P3 | | | |
| P4 | | | |
| P5 | | | |
| P6 | | | |
| P7 | | | |
| P8 | | | |

---

## 五、延伸追问

1. **空值缓存的 TTL 怎么定？** 太大了新数据进不来，太小了防护失效。除了"短 TTL"还有什么办法让新数据立刻生效？（答：删除时同时删掉空值缓存 / 用版本号 / 空值 TTL 随重建次数递增）
2. **布隆过滤器的假阳性率怎么算？** m 位、n 个元素、k 个哈希函数时，`p ≈ (1-e^(-kn/m))^k`。如果给你 1% 的误判率、100 万个元素，该开多大？（答：m ≈ 9.6M bit ≈ 1.2MB，k=7）
3. **布隆过滤器里的数据什么时候重建？** DB 新增了 id 但布隆里没有，会怎样？（答：新 id 一律走 DB，DB 查不到就缓存空值；同时需要定期/增量重建布隆；或者用"布隆 + 空值缓存"组合）
4. **击穿时如果重建失败（DB 挂了）怎么办？**（答：锁要有 TTL 自动释放；要有降级默认值；重试要有限次 + 退避，否则变成缓存雪崩）
5. **为什么"逻辑过期"里要放时间戳而不是靠 Redis 的 TTL？**（答：Redis 物理过期后 key 就没了，读不到旧值；而逻辑过期要"过期了还能读到旧值"）
6. **缓存和 DB 的双写一致性，除了延迟双删还有什么方案？**（答：订阅 binlog/MQ 异步删除缓存（Canal/Debezium）；延迟消息队列；只写 DB + 由独立任务刷新缓存；放弃缓存用强一致存储）
7. **如果 DB 更新成功但删缓存失败怎么办？**（答：这就是"删缓存失败"必须**重试 + 告警**的原因；实践中用 MQ 重试；或者干脆用"binlog 订阅"这个最终一致的兜底通道）

---

## 六、清理

```bash
# 删除本实验所有 key（SCAN 渐进遍历）
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:cache:*' | xargs -r redis-cli -h 127.0.0.1 -p 6380 DEL
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:cache:*'   # 预期：无输出
redis-cli -h 127.0.0.1 -p 6380 DBSIZE

# 本实验没有改运行时配置；如果你为了观察 LFU 改过 maxmemory-policy，
# 请还原成你实例的原值（sqlforge 标准环境 = allkeys-lru）：
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy <你实例的原值>
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy
```

> `MONITOR` 和 `--latency` 是**前台持续输出**的，跑完记得 `Ctrl+C` 关掉；`MONITOR` 开着会持续拖慢实例。
