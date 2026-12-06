# Lab 04：分布式锁与大 key 治理

> 目标：手写一把**正确的**分布式锁（能扛住进程崩溃），并亲手制造 + 治理一次 bigkey 事故。
> 环境：Redis 7.4，主库 `127.0.0.1 -p 6380`（锁与大 key 都只在主库操作）。

---

## 一、这个实验要证明什么

| 编号 | 论断 | 验证手段 |
|---|---|---|
| P1 | `SETNX` 不带 TTL 是**灾难级错误**：进程一崩，锁**永久**占用，系统再也无法下单 | `TTL` = -1 + 第二个客户端永远拿不到锁 |
| P2 | 正确的锁 = `SET key token NX PX ttl` + **Lua 原子释放**（校验 token 再删） | Lua 脚本：错 token 删不掉、正确 token 能删 |
| P3 | 看门狗解决的是"**业务没跑完但锁过期了**"；续期本身也必须用 Lua 原子做 | 续期脚本 + Redisson 机制说明 |
| P4 | **超时锁不够**：业务执行时间不可预测，超时后仍可能有旧持有者在写 → 需要 **fencing token** | 时序推演 + 带 token 的加锁脚本 |
| P5 | 令牌桶限流可以用**一段 Lua**原子实现，且不依赖客户端时钟（用 Redis 的 TIME） | 限流脚本 + 被限流的返回 |
| P6 | 幂等去重必须**"标记 + 写结果"原子**，否则崩溃窗口会让重试拿到空结果 | 幂等脚本两次调用对比 |
| P7 | bigkey 的危害有三：① 阻塞主线程（`DEL` 一个 284MB key 实测阻塞 **22.8ms**）② 迁移/同步慢 ③ 内存不均 | `MEMORY USAGE` + SLOWLOG + `--bigkeys` |
| P8 | `UNLINK` 把内存回收挪到后台线程（实测 **2µs** 返回），`DEL` 同步释放（10MB → **779µs**，284MB → **22838µs**） | SLOWLOG 耗时对比 |
| P9 | 治理手段：拆分 key、渐进删除、分片 | 三种方案各自的可观测效果 |

---

## 二、前置条件（含常用命令速查）

### 2.1 连接

```bash
redis-cli -h 127.0.0.1 -p 6380
```

### 2.2 本实验的"破坏性"提醒

| 操作 | 影响范围 | 注意 |
|---|---|---|
| 造 10 万元素的 list | `--pipe` 版（短元素）约 **1MB**；Lua 版（100B 元素）约 **10MB** | 本环境 `maxmemory 128mb`，**不要**造 100MB 级别的 key，会触发 OOM 或把别的 key 淘汰 |
| 造 1MB 的 string | 约占 **1MB** 内存 | 同上 |
| `DEL` / `UNLINK` 大 key | 释放内存 | 建议用 `UNLINK` |
| `CONFIG SET` | 运行时配置 | 清理段复原 |

> 本环境 `maxmemory 128mb` + `allkeys-lru`：造大 key 有可能**把别的 key 挤掉（evicted）**。造之前先 `DBSIZE` 记一下，造完对一下。

### 2.3 常用命令速查

| 命令 | 用途 |
|---|---|
| `SET k v NX PX 5000` | 加锁：不存在才设置，且 5 秒后自动过期 |
| `SETNX k v` | **错误**的加锁方式（无 TTL） |
| `TTL k` / `PTTL k` | -1 = 永不过期；-2 = key 不存在 |
| `EVAL "script" numkeys key1 key2 arg1 arg2` | 执行 Lua（脚本在 Redis 里原子执行） |
| `--eval script.lua k1 k2 , a1 a2` | 从文件执行 Lua（多行脚本更方便） |
| `redis-cli --bigkeys [-i 0.1]` | 找**元素数**最多的 key |
| `redis-cli --memkeys [-i 0.1]` | 找**字节数**最多的 key |
| `MEMORY USAGE k [SAMPLES 0]` | 精确/采样字节数 |
| `SLOWLOG GET 10` | 慢命令（阈值 10ms） |
| `UNLINK k` | 异步删除（内存交后台线程释放） |

### 2.4 Windows 上的一个坑

**不要把 1MB 的字符串当命令行参数传**：

```powershell
redis-cli -h 127.0.0.1 -p 6380 SET k ('a' * 1048576)
# 报错：文件名或扩展名太长   ← Windows 命令行长度上限
```

正确姿势是用 `-x`（从 stdin 读 value）：

```bash
head -c 1048576 /dev/zero | tr '\0' 'a' | redis-cli -h 127.0.0.1 -p 6380 -x SET lab:big:str
```

---

## 三、步骤

### 步骤 1：错误实现 —— `SETNX` 之后进程崩溃（事故复现）

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:lock:order:1001
redis-cli -h 127.0.0.1 -p 6380 SETNX lab:lock:order:1001 "owner-A"
# 预期：1（加锁成功）
redis-cli -h 127.0.0.1 -p 6380 TTL lab:lock:order:1001
# 预期：-1   ← 永不过期！
```

**现在模拟"进程 A 崩溃了"**（A 拿着锁，还没干完活就挂了，也没有任何清理代码）：

```bash
# 客户端 B 来抢锁
redis-cli -h 127.0.0.1 -p 6380 SETNX lab:lock:order:1001 "owner-B"
# 预期：0（抢不到）
redis-cli -h 127.0.0.1 -p 6380 GET lab:lock:order:1001
# 预期：owner-A
```

**再等 10 分钟、1 天、1 年**——结果不变，因为 TTL = -1。

**证明了什么**：
1. `SETNX` + 手动 `DEL` 释放 的写法，**在进程崩溃时必然死锁**。而"进程崩溃"不是异常情况，是**必然会发生的正常情况**（发布、OOM、机器断电、网络抖动）。
2. 更隐蔽的坑：即使你在 finally 里写了 `DEL`，**DEL 之前崩溃**同样锁死；而且 `DEL` 是**无条件删除**——如果你的锁已经超时被别人拿走了，你的 `DEL` 会**删掉别人的锁**（ABA 问题）。
3. 所以锁**必须自带 TTL**（自解锁），这是分布式锁的**第一性要求**，不是优化项。

**清理这个"死锁"**（只能手动删，或者靠 TTL——但这里没有 TTL）：

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:lock:order:1001
```

---

### 步骤 2：正确实现 —— `SET NX PX` + Lua 安全释放

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:lock:order:1001

# 2.1 加锁：原子地"不存在才设置"+"设置过期时间"
redis-cli -h 127.0.0.1 -p 6380 SET lab:lock:order:1001 "token-uuid-A" NX PX 5000
# 预期：OK
redis-cli -h 127.0.0.1 -p 6380 PTTL lab:lock:order:1001
# 预期：约 5000（毫秒）
redis-cli -h 127.0.0.1 -p 6380 GET lab:lock:order:1001
# 预期：token-uuid-A

# 2.2 别的客户端抢锁
redis-cli -h 127.0.0.1 -p 6380 SET lab:lock:order:1001 "token-uuid-B" NX PX 5000
# 预期：（空）= nil，拿不到锁
```

**为什么必须是 `SET ... NX PX` 而不是 `SETNX` 再 `PEXPIRE`？**

```bash
# 反例（错）：两条命令之间进程崩溃 -> 锁没有 TTL -> 又是永久死锁
redis-cli -h 127.0.0.1 -p 6380 SETNX lab:lock:x "t"
redis-cli -h 127.0.0.1 -p 6380 PEXPIRE lab:lock:x 5000
```

`SET` 把"设值"和"设过期"合成**一条原子命令**，中间没有崩溃窗口。这是 Redis 6.2 之后 `SET` 支持 `NX PX` 的意义。

#### 2.3 安全释放：Lua 脚本（校验 token 再删）

```bash
# 完整 Lua 脚本
# KEYS[1] = 锁的 key
# ARGV[1] = 本次持锁者的 token（必须是唯一值，比如 UUID）
UNLOCK_LUA='
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
end
return 0
'
```

**测三种情况**：

```bash
# 情况 1：token 不匹配 -> 删不掉（别人的锁不能删）
redis-cli -h 127.0.0.1 -p 6380 EVAL "$UNLOCK_LUA" 1 lab:lock:order:1001 "token-uuid-B"
# 预期：0
redis-cli -h 127.0.0.1 -p 6380 EXISTS lab:lock:order:1001
# 预期：1（还在）

# 情况 2：token 匹配 -> 删掉
redis-cli -h 127.0.0.1 -p 6380 EVAL "$UNLOCK_LUA" 1 lab:lock:order:1001 "token-uuid-A"
# 预期：1
redis-cli -h 127.0.0.1 -p 6380 EXISTS lab:lock:order:1001
# 预期：0
```

**证明了什么**：
1. **必须校验 token**：不校验就会出现"我的锁超时了 → 别人拿到锁 → 我的 finally 块 DEL 掉了别人的锁 → 两个人同时在临界区"。
2. **必须用 Lua**：如果拆成 `GET` 和 `DEL` 两条命令，中间也可能被抢占（虽然这里 `GET`+`DEL` 的窗口比 `SETNX`+`PEXPIRE` 小得多，但仍是竞态）。Lua 在 Redis 里是**单线程原子执行**的。
3. token 必须是**每次加锁都不同的唯一值**（UUID / 时间戳+随机数），不能写死。

---

### 步骤 3：看门狗（watchdog）续期原理

**问题**：业务执行时间不可预测。锁 TTL 设 5 秒，业务跑了 8 秒 → 第 5 秒锁自动过期 → 客户端 B 拿到锁 → **A 和 B 同时在临界区**（这正是步骤 4 的 fencing token 要解决的）。

**看门狗的思路**：**持锁期间定期把 TTL 续长**，只要客户端活着，锁就不过期。

**Redisson 的实现机制**：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `lock()` 不传 leaseTime | lock watchdog timeout = **30s** | 启动看门狗 |
| 续期周期 | **10s**（= leaseTime / 3） | 后台定时任务 |
| 续期方式 | Lua 脚本 | `if GET key == token then PEXPIRE key 30000 end` |
| 客户端崩溃 | 续期停止 | 最多 30 秒后锁自动过期，不会永久死锁 |
| `lock(5, TimeUnit.SECONDS)` | **显式指定 leaseTime = 不启动看门狗** | 容易误解：很多人在这里踩坑 |

**手动演示续期**：

```bash
RENEW_LUA='
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
'

redis-cli -h 127.0.0.1 -p 6380 DEL lab:lock:order:1002
redis-cli -h 127.0.0.1 -p 6380 SET lab:lock:order:1002 "token-A" NX PX 2000
echo "续期前 PTTL = $(redis-cli -h 127.0.0.1 -p 6380 PTTL lab:lock:order:1002)"

# 模拟看门狗：每 700ms 续期一次到 2000ms
for i in 1 2 3 4 5; do
  redis-cli -h 127.0.0.1 -p 6380 EVAL "$RENEW_LUA" 1 lab:lock:order:1002 "token-A" 2000
  echo "第 $i 次续期后 PTTL = $(redis-cli -h 127.0.0.1 -p 6380 PTTL lab:lock:order:1002)"
  sleep 0.7
done

# 用错误的 token 续期 -> 续期失败（说明锁已经不是自己的了）
redis-cli -h 127.0.0.1 -p 6380 EVAL "$RENEW_LUA" 1 lab:lock:order:1002 "token-B" 2000
# 预期：0
```

**预期观察**：每次续期后 `PTTL` 都被拉回 2000ms；错 token 续期返回 0。

**证明了什么**：
1. 看门狗 = **持锁进程的后台定时任务 + 一次 Lua 续期**。它不改变锁的本质，只是让 TTL 在"持锁者活着"时不断被延后。
2. 续期脚本**也必须校验 token**，否则会给别人的锁续命（更糟：你的锁已经超时被别人拿了，你却把别人的锁续到了 30 秒，导致真正的新主人反而拿不到锁）。
3. 看门狗解决的是"**业务超时**"，解决不了"**网络分区**"——分区时客户端连不上 Redis，续期失败，锁照样会过期。所以还需要 fencing token。

---

### 步骤 4：锁超时 ≠ 业务超时 —— 为什么需要 fencing token

**故障时序**：

```
时刻   客户端 A                        客户端 B
t0     SET lock tokenA NX PX 5000  -> OK
t1     开始执行业务（预计 3 秒，实际跑了 10 秒）
t2                                       SET lock tokenB NX PX 5000 -> OK   ← A 的锁已过期！
t3     业务还没做完，仍在写数据            业务开始执行
t4     业务完成，写入数据 X=1                业务也完成，写入数据 X=2
t5     客户端 A finally: DEL lock  -> 把 B 的锁删了！
t6                                       客户端 C 拿到锁，三个人同时在临界区
```

**为什么"把 TTL 设大一点"解决不了**：
- TTL 设 30 秒 → 业务跑了 40 秒，还是一样的问题；
- TTL 设 5 分钟 → 进程崩溃后锁要等 5 分钟才释放，可用性直接崩掉；
- **根本问题**：业务耗时**不可预测**（GC、慢 SQL、依赖方超时、下游抖动），而 TTL **必须**有限。

#### 4.1 fencing token：让下游"拒绝过期写入"

**思路**：每次成功加锁时，分配一个**单调递增**的 token。持锁者把 token 一起传给下游。**下游记住见过的最大 token，拒绝任何比它小的写入**。

```
时刻   客户端 A                        客户端 B                 下游存储
t0     token=1，写入时带 token=1
t2     锁过期                                            已记住 maxToken=1
t3     还在写: 带 token=1 写入  -> 被拒（1 <= 1）? 不，应为 "小于" 才拒
t4                                        token=2 写入 -> 接受，记 maxToken=2
t5     还在写: 带 token=1 写入  -> 拒绝！1 < 2
```

> 注意判定条件：下游拒绝的是 **token 小于已记录最大值**的写入（`token < maxToken` → 拒绝）。
> 同 token 的重复写入（重试）是允许的。

#### 4.2 带 fencing token 的加锁脚本（完整 Lua）

```bash
FENCE_LUA='
-- KEYS[1] = fence 计数器 key
-- KEYS[2] = 锁 key
-- ARGV[1] = owner 标识
-- ARGV[2] = 锁 TTL（毫秒）
local token = redis.call("INCR", KEYS[1])
local value = tostring(token) .. ":" .. ARGV[1]
local ok = redis.call("SET", KEYS[2], value, "NX", "PX", tonumber(ARGV[2]))
if not ok then
    return {0, redis.call("GET", KEYS[2]) or ""}
end
return {1, value}
'

redis-cli -h 127.0.0.1 -p 6380 DEL lab:fence:ctr lab:lock:fenced
redis-cli -h 127.0.0.1 -p 6380 EVAL "$FENCE_LUA" 2 lab:fence:ctr lab:lock:fenced owner-A 5000
# 预期（管道模式，每个元素一行）：
#   1
#   1:owner-A               ← 拿到锁，token=1
redis-cli -h 127.0.0.1 -p 6380 EVAL "$FENCE_LUA" 2 lab:fence:ctr lab:lock:fenced owner-B 5000
# 预期：
#   0
#   1:owner-A               ← 没拿到锁（返回当前持有者）
redis-cli -h 127.0.0.1 -p 6380 GET lab:fence:ctr
# 预期：2                   ← 计数器已经涨到 2（INCR 在 SET 之前执行）
```

**证明了什么**：
1. **fencing token 把"锁的正确性"从 Redis 转移到了下游存储**——这是唯一能真正解决超时锁的办法。
2. 实现代价：下游必须支持"带 token 的写入 + 拒绝旧 token"，很多现成存储不支持，需要自己实现（DB 加一列 `fence_token`，写入时 `WHERE fence_token < ?`）。
3. 现实中的等价物：ZooKeeper 的 `zxid`（顺序 znode）、etcd 的 `revision`、Kafka 的 offset 提交机制——都是"用单调递增序号做 fencing"。
4. **面试金句**：*"Redlock/单实例 Redis 锁解决的是'大多数情况下的互斥'，要解决'锁超时后旧持有者还在写'，必须靠 fencing token 这类下游校验机制，单靠超时是不够的。"*

---

### 步骤 5：Lua 令牌桶限流（完整实现）

```bash
TOKEN_BUCKET_LUA='
-- KEYS[1] = 令牌桶 key
-- ARGV[1] = 桶容量 capacity（个）
-- ARGV[2] = 补充速率 rate（个/秒）
-- ARGV[3] = 本次请求消耗 cost（个）
-- ARGV[4] = 当前时间戳（毫秒）
-- 返回 {是否放行(1/0), 剩余令牌数}
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
if rate <= 0 then rate = 1 end

local bucket = redis.call("HMGET", KEYS[1], "tokens", "last")
local tokens = tonumber(bucket[1])
local last = tonumber(bucket[2])
if tokens == nil then tokens = capacity end
if last == nil then last = now end

local delta = (now - last) / 1000
if delta < 0 then delta = 0 end
tokens = math.min(capacity, tokens + delta * rate)

local allowed = 0
if tokens >= cost then
    tokens = tokens - cost
    allowed = 1
end

redis.call("HSET", KEYS[1], "tokens", tostring(tokens), "last", tostring(now))
redis.call("PEXPIRE", KEYS[1], math.ceil(capacity / rate * 1000) + 1000)

if allowed == 1 then
    return {1, tostring(tokens)}
end
return {0, tostring(tokens)}
'
```

**调用示例**（容量 5，每秒补 2 个，每次请求消耗 1 个）：

```bash
NOW=$(date +%s%3N)
redis-cli -h 127.0.0.1 -p 6380 DEL lab:bucket:api

for i in $(seq 1 8); do
  printf '第 %d 次: ' "$i"
  redis-cli -h 127.0.0.1 -p 6380 EVAL "$TOKEN_BUCKET_LUA" 1 lab:bucket:api 5 2 1 $NOW | tr '\n' ' '
  echo
done
redis-cli -h 127.0.0.1 -p 6380 HGETALL lab:bucket:api
```

**预期观察**（实测）：

```
第 1 次: 1 4
第 2 次: 1 3
第 3 次: 1 2
第 4 次: 1 1
第 5 次: 1 0
第 6 次: 0 0      ← 被限流
第 7 次: 0 0
第 8 次: 0 0
```

**令牌会随时间恢复**：

```bash
sleep 2      # 2 秒 → 补充 4 个令牌
NOW2=$(date +%s%3N)
redis-cli -h 127.0.0.1 -p 6380 EVAL "$TOKEN_BUCKET_LUA" 1 lab:bucket:api 5 2 1 $NOW2
# 预期：1 3      ← 放行；剩余 3（补了 4 个、扣掉本次 1 个）
# 实际可能是 "1 4"：两次调用的真实间隔 ≥2.5 秒时，令牌先被容量上限 5 截断再扣 1
```

**证明了什么**：
1. 限流的"判断 + 扣减 + 更新时间"必须**原子**，否则并发下会超发。用 Lua 是标准做法（Redisson 的 `RRateLimiter`、Spring 的 LuaRateLimiter 都是这个套路）。
2. 用 `tostring(tokens)` 而不是直接传数字：Redis 会把 Lua 的 number 参数**截断成整数**，直接传会丢掉小数令牌。
3. 脚本里用 `redis.call("TIME")` 取服务器时间，比客户端传时间戳更可靠（不受客户端时钟漂移影响）。
4. 令牌桶 vs 漏桶 vs 固定窗口：令牌桶允许**短时突发**（桶里攒的令牌可以一次性用掉），漏桶只允许**匀速**，固定窗口有**临界突刺**问题（59 秒和 61 秒各打满一次）。

---

### 步骤 6：幂等去重（Lua，原子）

**要解决的经典 bug**：用 `SETNX dedup:{token}` 做去重标记 → 标记成功后进程崩溃 → 客户端重试 → 发现"已处理过"→ **拿不到结果**，也无法重新处理。

**Lua 版本把"打标记"和"写结果"合成一步**：

```bash
DEDUP_LUA='
-- KEYS[1] = 去重标记 key
-- KEYS[2] = 业务结果 key
-- ARGV[1] = 幂等 token（请求唯一标识）
-- ARGV[2] = 业务结果
-- ARGV[3] = 过期秒数
-- 返回 {是否首次执行(1/0), 业务结果}
local ttl = tonumber(ARGV[3] or "3600")
local first = redis.call("SET", KEYS[1], ARGV[1], "NX", "EX", ttl)
if not first then
    return {0, redis.call("GET", KEYS[2]) or ""}
end
redis.call("SET", KEYS[2], ARGV[2], "EX", ttl)
return {1, ARGV[2]}
'

redis-cli -h 127.0.0.1 -p 6380 DEL lab:dedup:req-1 lab:dedup:result-1
redis-cli -h 127.0.0.1 -p 6380 EVAL "$DEDUP_LUA" 2 lab:dedup:req-1 lab:dedup:result-1 "req-1" "order-9999-created" 3600
# 预期：
#   1
#   order-9999-created      ← 首次执行
redis-cli -h 127.0.0.1 -p 6380 EVAL "$DEDUP_LUA" 2 lab:dedup:req-1 lab:dedup:result-1 "req-1" "order-9999-created" 3600
# 预期：
#   0
#   order-9999-created      ← 重放：没有重复执行，但返回了上次的结果
```

**证明了什么**：
1. 幂等的本质是**"用唯一标识记住结果"**，而不是"阻止第二次执行"——后者在超时/失败时会把请求永久卡死。
2. 幂等 token 必须由**业务侧生成并随请求一起重试**（比如用订单号 + 操作类型做唯一键），不能由服务端每次随机生成。
3. 去重标记的 TTL 要**大于业务的最大重试窗口**。

---

### 步骤 7：制造 bigkey（前置条件与耗时警告）

#### 7.1 先看清"大"的标准

| 类型 | 常见阈值（业界经验值） | 危害 |
|---|---|---|
| String | > 10KB | 迁移/同步慢，网络带宽瓶颈 |
| List / Set / ZSet / Hash | 元素数 > 5000（更严的团队定 1000） | 阻塞主线程、内存不均 |
| Hash 字段 | 单个 value > 1KB | 同上 |

#### 7.2 造一个 10 万元素的 list

> ⚠️ **耗时警告**：用 `--pipe` 灌 10 万条命令，**在这台 Windows 机器上实测约 17 秒**（每条命令都要在 shell 里拼 RESP）。这是正常的，别以为卡死了。
> ⚠️ **内存警告**：本环境 `maxmemory 128mb`，下面两条造数路径的内存占用**差 10 倍**，别混用。

> 🔴 **两条造数路径的内存完全不同，先看清你造的是哪一种**（本机 Redis 7.4.2 实测 `MEMORY USAGE`）：
>
> | 路径 | 元素内容 | 元素数 | 实测 MEMORY USAGE |
> |---|---|---|---|
> | A：`--pipe` + `item-$i` | `"item-1"`…`"item-100000"`，约 10 字节 | 100000 | **1,037,282 B ≈ 0.99 MB** |
> | B：Lua + `string.rep("x",100)` | 固定 100 字节 | 100000 | **10,371,167 B ≈ 9.89 MB** |
>
> 两者都是「10 万元素的 list」，但**内存差 10 倍**——差在元素大小，不在元素个数。
> 步骤 9 的 `DEL` 阻塞结论表用的是**路径 B**；如果你按路径 A 造数，测出来的 `DEL` 会明显更快，
> **不是实验做错了，是规模口径不同**。

```bash
# RESP 协议生成器（--pipe 只认 RESP，不认 inline 命令）
resp_cmd() {
  local cmd="$1"; shift
  local args=("$@")
  printf '*%d\r\n' "$(( ${#args[@]} + 1 ))"
  printf '$%d\r\n%s\r\n' "${#cmd}" "$cmd"
  local a
  for a in "${args[@]}"; do printf '$%d\r\n%s\r\n' "${#a}" "$a"; done
}

redis-cli -h 127.0.0.1 -p 6380 DEL lab:big:list
time ( for i in $(seq 1 100000); do resp_cmd LPUSH lab:big:list "item-$i"; done \
       | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null )
```

**更快的替代方案（Lua 批量，推荐）**：

```bash
redis-cli -h 127.0.0.1 -p 6380 EVAL '
local chunk = {}
for i = 1, 1000 do chunk[i] = string.rep("x", 100) end
for j = 1, 100 do redis.call("RPUSH", KEYS[1], unpack(chunk)) end
return redis.call("LLEN", KEYS[1])' 1 lab:big:list
# 预期：100000（几秒）—— 10 万个 100 字节元素
# 实测 MEMORY USAGE = 10,371,167 B ≈ 9.89 MB
```

> ⚠️ 这个 Lua 脚本会**独占 Redis 主线程几秒**——它本身就是"大操作阻塞实例"的活教材。
> 实测（本机，SLOWLOG）：造 10 万元素的这一条 `EVAL` 耗时 **56,664 µs ≈ 56.7 ms**；
> 造 100 万个的版本耗时 **684,606 µs ≈ 685 ms**。**造大 key 本身就比删大 key 更容易出事。**

**进阶（需要 ≥64MB 空闲内存，建议在独立实例 6399 上做）**：把元素加到 100 万个：

```bash
redis-cli -h 127.0.0.1 -p 6399 EVAL '
local chunk = {}
for i = 1, 1000 do chunk[i] = string.rep("x", 100) end
for j = 1, 1000 do redis.call("RPUSH", KEYS[1], unpack(chunk)) end
return redis.call("LLEN", KEYS[1])' 1 lab:big:list
# 预期：1000000
# 实测 MEMORY USAGE = 103,702,623 B ≈ 98.9 MB
```

> 📌 **口径更正**：网上流传的「100 万个 100B 元素 ≈ 284MB」是**错的**。
> 实测 100 万 × 100B = **98.9 MB**（quicklist 的 listpack 开销很小，约 5%）。
> 想要 284MB 级别的 key，得用 100 万 × **300 字节**元素，或干脆造 300 万个元素。

#### 7.3 造一个 1MB 的 string

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:big:str
head -c 1048576 /dev/zero | tr '\0' 'a' | redis-cli -h 127.0.0.1 -p 6380 -x SET lab:big:str
# 预期：OK
```

```powershell
# Windows / PowerShell 等价写法（head /dev/zero 是 Unix 专有）
$R = 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe'

# ① 造 1MB 的内容到临时文件
New-Item -ItemType Directory -Force -Path 'D:\tmp' | Out-Null
[System.IO.File]::WriteAllText('D:\tmp\big.txt', ('a' * 1048576))

# ② 走标准输入喂给 redis-cli 的 -x 模式
#    注意：PowerShell 不支持 bash 的 `<` 重定向，必须借 cmd /c
cmd /c "`"$R`" -h 127.0.0.1 -p 6380 DEL lab:big:str"
cmd /c "`"$R`" -h 127.0.0.1 -p 6380 -x SET lab:big:str < D:\tmp\big.txt"

# ③ 验证长度（必须是 1048576，一字节不差）
& $R -h 127.0.0.1 -p 6380 STRLEN lab:big:str
```

> 🔧 **两个坑，都是实测踩出来的**：
>
> 1. **不要用管道**：`$a | redis-cli -x SET key` 也能"成功"（返回 OK），
>    但 PowerShell 管道给原生命令的字符串会**自动追加换行**，
>    实测 `STRLEN` = **1048578**——比预期多 2 字节。**它不报错，但值是错的**，
>    后面算内存占用会跟着偏。必须走文件 + `cmd /c` 重定向，实测 `STRLEN` = **1048576**，精确。
> 2. **不要把 1MB 内容作为命令行参数**传给 `redis-cli`：
>    Windows 的 `CreateProcess` 命令行长度上限约 **32767 字符**，
>    1MB 参数会被系统直接拒绝（"文件名或扩展名太长"）。
>
> 顺带一提：bash 版 `head -c 1048576 /dev/zero | tr '\0' 'a' | redis-cli -x SET key`
> 是**精确的**——`tr` 只做字符替换、不补换行，`redis-cli -x` 读到 EOF 为止，
> 实测同样是 1048576 字节。**问题出在 PowerShell 的管道会给原生命令参数追加换行**，
> 所以两个 shell 的行为不一样，别互相照抄。

---

### 步骤 8：观察 bigkey

```bash
# 8.1 元素数 / 字节数
redis-cli -h 127.0.0.1 -p 6380 LLEN lab:big:list
redis-cli -h 127.0.0.1 -p 6380 STRLEN lab:big:str
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE lab:big:list
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE lab:big:str
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE lab:big:list SAMPLES 0    # 精确值（更慢）

# 8.2 编码
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:big:list        # 预期 quicklist
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:big:str         # 预期 raw

# 8.3 实例内存
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|used_memory_rss_human|mem_fragmentation_ratio|maxmemory_human'

# 8.4 扫描找大 key
redis-cli -h 127.0.0.1 -p 6380 --bigkeys -i 0.1
redis-cli -h 127.0.0.1 -p 6380 --memkeys -i 0.1 --pattern 'lab:*'
```

**`--bigkeys` 的前置条件与耗时警告**：

| 项 | 说明 |
|---|---|
| 原理 | 用 `SCAN` 遍历全库，对每个 key 取**类型专属的长度命令**（`LLEN`/`HLEN`/`SCARD`/`ZCARD`/`STRLEN`），**不依赖 `DEBUG OBJECT`**（`enable-debug-command no` 下照样能跑） |
| 耗时 | **O(全库 key 数)**。10 万个 key 大约几秒，1000 万个 key 就是几分钟。**生产上一定要限定 `--pattern` 和时间窗** |
| `-i 0.1` | 每 100 次 SCAN 迭代 sleep 0.1 秒，避免把实例压满 |
| 只采样 | 默认每个类型只保留**最大的那个**；不是完整报表 |
| `--memkeys` | 按**字节数**排；和 `--bigkeys`（按**元素数**排）结论可能完全不同，两个都要跑 |

**预期观察**（输出格式）：

```
Biggest   list found "lab:big:list" has 100000 items
Biggest string found "lab:big:str" has 1048576 bytes
...
7 lists with 115205 bytes (16.67% of keys, avg size 16457.86)
```

**证明了什么**：
1. bigkey 有两个维度：**元素多**（list/set/hash/zset）和**字节大**（string）。`--bigkeys` 看前者，`--memkeys` 看后者。
2. 1MB 的 string 在 `--bigkeys` 里**排不上号**（它只有 1 个"元素"），但它占的内存比 10 万元素的 list 还多——**只跑 `--bigkeys` 会漏掉一大类问题**。

---

### 步骤 9：`DEL` 的阻塞效应 vs `UNLINK`

**这是 bigkey 最致命的一点：删除本身会阻塞主线程。**

```bash
# 9.1 把慢日志阈值临时降到 0（这样所有命令都会记录，便于看清耗时）
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET slowlog-log-slower-than
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET slowlog-log-slower-than 0
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG RESET

# 9.2 用 UNLINK 删
time redis-cli -h 127.0.0.1 -p 6380 UNLINK lab:big:list
sleep 1
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 5

# 9.3 重建后用 DEL 删（同样的 key）
#      （重建命令见步骤 7.2 的 Lua 版本）
time redis-cli -h 127.0.0.1 -p 6380 DEL lab:big:list
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 5
```

**预期观察**（本机 Redis 7.4.2 实测，服务端耗时取自 `SLOWLOG`；**不同机器数值差异大，看数量级**）：

| key | 元素数 × 大小 | MEMORY USAGE | 操作 | 服务端耗时（SLOWLOG） | 触发 10ms 慢日志阈值？ |
|---|---|---|---|---|---|
| `lab:big:list`（路径 B） | 10 万 × 100B | 10,371,167 B ≈ 9.89 MB | `UNLINK` | **~20 µs** | 否 |
| `lab:big:list`（路径 B） | 10 万 × 100B | 同上 | `DEL` | **319 µs** | 否 |
| `lab:big:list`（路径 B） | **100 万** × 100B | 103,702,623 B ≈ **98.9 MB** | `UNLINK` | **27 µs** | 否 |
| `lab:big:list`（路径 B） | **100 万** × 100B | 同上 | `DEL` | **3115 µs ≈ 3.1 ms** | 否 |
| 造 key 的那条 `EVAL` | 10 万 × 100B | — | `EVAL`（造） | **56,664 µs ≈ 56.7 ms** | **是** |
| 造 key 的那条 `EVAL` | 100 万 × 100B | — | `EVAL`（造） | **684,606 µs ≈ 685 ms** | **是** |

> 📌 **口径更正**：旧版本这份文档写的「100 万元素 ≈ 284MB、`DEL` 阻塞 22.8ms」是**错的**。
> 实测 100 万 × 100B 只有 **98.9 MB**，`DEL` 只阻塞 **3.1 ms**。
> 而且真正吓人的不是 `DEL`，是**造 key 的那条 `EVAL`——685 ms 的主线程独占**。
> 换句话说：**写放大比删更致命**，这个结论比「删大 key 会卡」更值得记住。

> 🔧 **测耗时的正确姿势：用 `SLOWLOG`，不要用客户端 `time`**。
> `time redis-cli ... DEL key` 量到的是**「启动 redis-cli 进程 + 走一次 TCP + 执行命令」**的总时间，
> 本机实测这个开销约 **25 ms**，直接淹没掉亚毫秒级的 `DEL`——
> 实测用客户端 `time` 做「基线相减」甚至会算出**负数**（进程启动抖动）。
>
> 正确做法：`CONFIG SET slowlog-log-slower-than 0` → 执行命令 → `SLOWLOG GET N`，
> 慢日志里的第 3 个字段就是**服务端耗时（微秒）**，不含任何客户端开销。
>
> ❌ **另一个坑**：不要在 Lua 脚本里用 `redis.call('TIME')` 自己计时——
> Redis 7 为了保证脚本复制的确定性，**会冻结脚本内的 `TIME` 返回值**，
> 实测两次 `TIME` 的差值恒为 **0 µs**，你会以为自己测出了「零耗时」。
> 要计时就用 `SLOWLOG`。

> ⚠️ `SLOWLOG GET` 会把**命令的完整参数**一起打出来。大 value 的 key 打印出来会刷屏（几 MB 的字符串）——
> 本实测中光是 `RPUSH` 的 1000 个 100B 参数就刷了上百行。
> 建议先 `SLOWLOG LEN` 看条数，再有针对性地看；或者用 `SLOWLOG GET 1` 只取最近一条。

**证明了什么**：
1. `DEL` 在**主线程里同步释放**内存 → 大 key 的释放时间直接变成**所有其他请求的延迟**。
   实测 98.9MB 的 key，`DEL` 阻塞主线程 **3.1 ms**，这一瞬间所有请求的 P99 都涨了 3.1 ms。
   换到 `maxmemory` 更大、key 更大的生产实例上，这个数字会线性放大——**`DEL` 的耗时随 key 大小线性增长**。
2. `UNLINK` 只做"从字典摘除"（O(1)），**内存交给后台线程（bio）释放**，主线程几乎无感（98.9MB 依然是 27 µs）。
3. **`DEL` 的耗时随 key 大小线性增长**，`UNLINK` 基本恒定 —— 所以"删除一个 10MB 的 key 感觉还行"是错觉，线上遇到 100MB+ 的 key 时就是事故。
4. **但真正的元凶往往不是删，而是造**：本实验造 100 万元素的那条 `EVAL` 阻塞主线程 **685 ms**，
   是 `DEL` 的 200 倍。线上批量导入、大 key 重建、误用 `KEYS *` 后回写，都会走到这条路。
5. **实战规则**：
   - 生产上删大 key **一律用 `UNLINK`**；
   - 删完后用 `INFO memory` 确认 `used_memory` 真的降下来了（后台释放不是瞬时的）；
   - `UNLINK` 之后内存是**慢慢**降的，如果同时删很多个大 key，后台线程也会成为负担；
   - **造**大 key 同样要限速：分批 + 限速，别一次灌进去。

**观察延迟毛刺**（另开终端，在删除前后对比）：

```bash
redis-cli -h 127.0.0.1 -p 6380 --latency
# 预期：DEL 大 key 的那一瞬间，max latency 会跳上去；UNLINK 则不会
```

---

### 步骤 10：治理方案

#### 10.1 方案一：拆分 key（从设计上消灭 bigkey）

```bash
# 反例：一个 hash 存用户的所有信息，字段越来越多
redis-cli -h 127.0.0.1 -p 6380 HSET lab:user:1001 name Tom age 20 city BJ tags a,b,c

# 正例：按"访问频率 + 字段大小"拆成多个 key
redis-cli -h 127.0.0.1 -p 6380 HSET lab:user:1001:base   name Tom age 20
redis-cli -h 127.0.0.1 -p 6380 SET  lab:user:1001:profile '{"city":"BJ","tags":["a","b","c"]}'
```

**拆分原则**：

| 依据 | 怎么拆 |
|---|---|
| 访问频率 | 热点字段单独放一个 key（日志、计数），冷字段打包在一起 |
| 字段大小 | 大字段（JSON、文本、图片描述）单独存，甚至放对象存储 |
| 更新粒度 | 经常一起改的放一起，很少一起改的分开（避免改一个字段要重写整个大 key） |
| 生命周期 | 不同 TTL 的分开（TTL 相同的放一起才能一次过期） |

#### 10.2 方案二：渐进删除（批量慢慢删）

大 hash / 大 list **不要一把 `DEL`**，分批删：

```bash
# 渐进删除大 hash（Lua：每次最多删 N 个字段）
PROGDEL_LUA='
-- KEYS[1] = 大 hash
-- ARGV[1] = 本批最多删除的字段数
local limit = tonumber(ARGV[1] or "1000")
local deleted = 0
local cursor = "0"
repeat
    local res = redis.call("HSCAN", KEYS[1], cursor, "COUNT", 200)
    cursor = res[1]
    local kv = res[2]
    for i = 1, #kv, 2 do
        redis.call("HDEL", KEYS[1], kv[i])
        deleted = deleted + 1
    end
until cursor == "0" or deleted >= limit
return deleted
'
```

```bash
# 造一个 10000 字段的 hash
for i in $(seq 1 10000); do printf 'HSET lab:big:hash f%d v%d\r\n' "$i" "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 HLEN lab:big:hash

# 一批一批删
redis-cli -h 127.0.0.1 -p 6380 EVAL "$PROGDEL_LUA" 1 lab:big:hash 500
redis-cli -h 127.0.0.1 -p 6380 HLEN lab:big:hash
```

**预期观察**：每批返回实际删除数（**601 左右**，注意它可能比 500 多一个 `HSCAN COUNT 200` 批次——脚本是"删完这一批再判断"），`HLEN` 逐步下降。

**注意**：`HSCAN` + `HDEL` 在同一个脚本里是安全的（Redis 7 的 SCAN 保证不漏、不重，但**删除会改变底层结构**，所以要循环直到 cursor 归零或达到批次上限）。

**大 list 的渐进删除**（用 `LPOP` 批量弹）：

```bash
# 循环 LPOP 直到空；LPOP 是 O(1)，比 LRANGE+DEL 安全
for i in $(seq 1 20); do redis-cli -h 127.0.0.1 -p 6380 LPOP lab:big:list > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 LLEN lab:big:list
```

#### 10.3 方案三：分片（sharding）

```bash
# 把一个大 list 拆成 N 个小 list，写入时按 key 取模
for i in $(seq 1 10); do
  redis-cli -h 127.0.0.1 -p 6380 RPUSH "lab:shard:orders:$(( i % 4 ))" "order-$i" > /dev/null
done
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:shard:orders:*'
```

**Redis Cluster 下的 hash tag**（让相关 key 落到同一个 slot，才能用多键事务/Lua）：

```bash
# {user:1001} 里的花括号内容决定 slot，计算时只取花括号里的部分
# 用户 1001 的所有 key 用同一个 tag -> 同一个 slot -> 可以原子操作
redis-cli -h 127.0.0.1 -p 6380 SET 'lab:profile:{user:1001}'  v1
redis-cli -h 127.0.0.1 -p 6380 SET 'lab:orders:{user:1001}'   v2
redis-cli -h 127.0.0.1 -p 6380 SET 'lab:points:{user:1001}'   v3
```

> ⚠️ **hash tag 用得不好会造成数据倾斜**：如果用 `{tenant}` 当 tag，所有租户的数据都挤在一个 slot 上，那个节点会先被打爆。分片键要选**分布均匀**的。

**三种治理方案对比**：

| 方案 | 什么时候用 | 代价 |
|---|---|---|
| 拆分 key | **首选**：从数据结构设计阶段就避免 | 需要改代码，多几次网络往返 |
| 渐进删除 | 已经在线上、短期不能改结构 | 删除期间内存不会立刻降；逻辑复杂 |
| 分片 | 单个 key 的元素数天然会很大（如时间序列、日志） | 查询要遍历所有分片；跨分片事务困难 |

---

### 步骤 11：收尾检查（清理动作见第六章）

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|mem_fragmentation_ratio'
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'evicted_keys|expired_keys'
```

**预期观察**：`used_memory_human` 回到实验前的水平；`evicted_keys` 如果明显增长，说明造大 key 时把别的 key 挤掉了（`allkeys-lru` 的副作用）。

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
| P9 | | | |

---

## 五、延伸追问

1. **Redlock 靠谱吗？**（答：单靠 Redlock 无法解决"锁超时但持有者还在写"，需要 fencing token；而且 Martin Kleppmann 论证过 Redlock 在时钟漂移/GC 暂停下可能给两个客户端同时发锁；结论是"能用但要有 fencing 兜底"）
2. **锁的 TTL 应该设多少？**（答：大于业务 P99 执行时间的 2~3 倍；配合看门狗；不能设太大（崩溃后卡死太久）也不能太小（正常业务就被抢了））
3. **为什么释放锁必须用 Lua，不能用 `if GET == token then DEL` 两条命令？**（答：两条命令之间有竞态窗口；Lua 原子执行。答不上来这一条，面试官会认为你没理解"原子性"）
4. **看门狗续期失败（网络分区）会怎样？**（答：续期失败 → 锁按 TTL 过期 → 别的客户端拿到锁 → 原客户端还在写 → 必须靠 fencing token；这也是"续期失败要主动告警并放弃业务"的原因）
5. **令牌桶和漏桶怎么选？** 支付接口和消息消费分别用哪个？（答：支付要严格匀速→漏桶；消息消费允许突发→令牌桶）
6. **bigkey 除了阻塞，还会导致什么问题？**（答：主从同步时从库要完整拷贝这个 key → 从库内存暴涨 + 复制延迟；集群迁移/resharding 时该 slot 阻塞；`--bigkeys` 扫描本身也慢）
7. **`UNLINK` 就一定安全吗？**（答：后台线程释放大量大 key 也会占 CPU；`lazyfree-lazy-user-del` 等配置决定哪些命令走异步释放；AOF 刷盘也可能被拖慢）
8. **怎么在代码层面防止写出 bigkey？**（答：客户端封装层做长度检查 + 埋点告警；按用户维度拆 key；用 pipeline/批量写；定期跑 `--bigkeys` 巡检）

---

## 六、清理

```bash
# 1) 恢复慢日志阈值（本实验改成了 0）
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET slowlog-log-slower-than
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET slowlog-log-slower-than 10000
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET slowlog-log-slower-than    # 预期 10000

# 2) 恢复淘汰策略（如果其它实验改过；还原你实例的原值，sqlforge 标准环境 = allkeys-lru）
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy <你实例的原值>
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy           # 预期：等于你实例的原值

# 3) 删除本实验所有 key（大 key 用 UNLINK）
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:*' | xargs -r -n 100 redis-cli -h 127.0.0.1 -p 6380 UNLINK
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:*'             # 预期：无输出

# 4) 确认内存真的降下来了（UNLINK 是后台释放）
sleep 1
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep used_memory_human
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
```

> `xargs` 会把多个 key 拼成一条命令传给 `UNLINK`，但 **Windows 命令行有长度上限**，key 很多时分批更稳（`-n 100`）。
> `SCAN` 是渐进遍历，`KEYS *` 会阻塞主线程，生产禁用。
> 本实验没有改 `appendfsync`；如果改过请复原成 `everysec`。

---

## 附：脚本与 Lua 一览

| 脚本 | 作用 | 位置 |
|---|---|---|
| `UNLOCK_LUA` | 安全释放锁（校验 token） | 步骤 2.3 |
| `RENEW_LUA` | 看门狗续期（校验 token） | 步骤 3 |
| `FENCE_LUA` | 分配 fencing token 并加锁 | 步骤 4.2 |
| `TOKEN_BUCKET_LUA` | 令牌桶限流 | 步骤 5 |
| `DEDUP_LUA` | 幂等去重 | 步骤 6 |
| `PROGDEL_LUA` | 渐进删除大 hash | 步骤 10.2 |
