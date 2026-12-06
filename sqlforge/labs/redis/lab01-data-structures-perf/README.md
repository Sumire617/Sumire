# Lab 01：Redis 数据结构与性能实测

> 目标：把「我用哪个命令 → Redis 实际怎么存 → 性能/内存特征如何」这条因果链，用 `OBJECT ENCODING` 和 `MEMORY USAGE` 亲手钉死。
> 环境：Redis 7.4，主库 `127.0.0.1:6380`，从库 `127.0.0.1:6381`。

---

## 一、这个实验要证明什么

| 编号 | 论断 | 验证手段 |
|---|---|---|
| P1 | 你写 `SET/HSET/LPUSH/ZADD` 决定的是**逻辑类型**；底层**编码**由「数据类型 + 数据特征 + 阈值参数」自动决定 | `OBJECT ENCODING` |
| P2 | 小容器用 listpack/intset（连续内存、省内存），超过阈值**自动升级**为 hashtable/skiplist/quicklist（换 O(1) 定位，牺牲内存） | 逐条写入观察编码翻转 |
| P3 | 翻转阈值就是 `hash-max-listpack-entries` 等配置项；Redis 7.4 的默认值与本实验 `init-redis.conf` 里的值**并不一致** | `CONFIG GET` + 边界实测 |
| P4 | `OBJECT FREQ` **只在 LFU 策略下可用**，LRU 下直接报错；LRU 下要看的是 `OBJECT IDLETIME` | LRU / LFU 切换对比 |
| P5 | 同样"1000 条记录"，不同结构内存占用差 5~10 倍 | `MEMORY USAGE` 对比 |
| P6 | O(1) 类命令仍是 2~3 万 QPS 量级；选型错误的代价是**数量级** | `redis-benchmark`（独立实例） |
| P7 | `DEBUG OBJECT` 在 Redis 7.4 默认**不可用**且**运行时不可开启**（immutable 配置），必须用 `OBJECT ENCODING`/`MEMORY USAGE` 代替 | 见步骤 10 |

---

## 二、前置条件（含常用命令速查）

### 2.1 连接

```bash
redis-cli -h 127.0.0.1 -p 6380      # 主库，可写
redis-cli -h 127.0.0.1 -p 6381      # 从库，只读（写会报 READONLY）
```

Windows 未把 `redis-cli` 加入 PATH 时用完整路径（Git Bash 里建议写正斜杠）：

```bash
# Git Bash
RCLI='E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-cli.exe -h 127.0.0.1 -p 6380'
# PowerShell
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380
```

### 2.2 本实验用到的命令速查

| 命令 | 用途 |
|---|---|
| `OBJECT ENCODING <key>` | 看底层编码：int / embstr / raw / listpack / intset / hashtable / skiplist / quicklist |
| `OBJECT FREQ <key>` | LFU 访问频率计数器（**仅 LFU 策略下可用**）。注意：官方文档写作 `OBJECT FREQUENCY`，但 7.4 的实现里子命令名只有 `FREQ`，写全名会报 `unknown subcommand 'frequency'` |
| `OBJECT IDLETIME <key>` | 距上次访问的秒数（**仅 LRU 策略下可用**） |
| `OBJECT REFCOUNT <key>` | 该 key 的值被多少个 key 引用（共享对象） |
| `OBJECT HELP` | 列出 OBJECT 的全部子命令 |
| `MEMORY USAGE <key> [SAMPLES n]` | 该 key 占用字节数；`SAMPLES 0` 表示精确采样（更慢） |
| `MEMORY DOCTOR` / `MEMORY STATS` | 内存体检 / 分项统计 |
| `CONFIG GET <param>` | 读配置（一次可传多个参数） |
| `CONFIG SET <param> <value>` | **运行时改配置**，改完要复原 |
| `INFO memory` / `INFO stats` | 内存水位 / 命中率 |
| `redis-cli --bigkeys` / `--memkeys` | 扫描最大的 key（按元素数 / 按字节） |
| `redis-benchmark` | 压测（**必须打独立实例**，见步骤 11） |

### 2.3 记录原值（本实验会改 `maxmemory-policy`）

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy   # 预期：maxmemory-policy  allkeys-lru
```

> `CONFIG SET` 是**运行时**修改：不写配置文件，实例重启即失效；但运行中的实例会被立刻影响，所以必须在清理段复原。

---

## 三、步骤

### 步骤 1：建立基线（先知道自己在跟谁玩）

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO server | grep -E 'redis_version|os|arch_bits'
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|maxmemory_human|maxmemory_policy'
```

**预期观察**：`redis_version:7.4.x`；`maxmemory_human:128.00MB`（sqlforge 的 `init-redis.conf` 是 128mb；本机原生实例可能是 256mb，**以实测为准**）；`maxmemory_policy:allkeys-lru`（sqlforge 标准值；本机原生实例可能是 `volatile-lru`）。

**证明了什么**：淘汰策略是 `allkeys-lru`（或你实例的实际值），后面步骤 8 要切成 LFU 再切回来；`maxmemory` 决定你能造多大的数据（后面造大 key 要在 lab04 谨慎做）。

> **重要**：**记下 `maxmemory-policy` 的原值**，清理段要还原它。不同实例的原值不同（sqlforge 容器是 `allkeys-lru`，本机原生实例可能是 `volatile-lru`），硬编码还原值会误改你的环境。

---

### 步骤 2：一次看完所有编码（建立"逻辑类型 → 编码"的映射表）

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:str lab:enc:int lab:enc:raw lab:enc:hash lab:enc:list lab:enc:zset lab:enc:set lab:enc:intset

redis-cli -h 127.0.0.1 -p 6380 SET  lab:enc:str   hello
redis-cli -h 127.0.0.1 -p 6380 SET  lab:enc:int   12345
redis-cli -h 127.0.0.1 -p 6380 SET  lab:enc:raw   'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'   # 50 字节
redis-cli -h 127.0.0.1 -p 6380 HSET lab:enc:hash  f1 v1
redis-cli -h 127.0.0.1 -p 6380 LPUSH lab:enc:list a b c
redis-cli -h 127.0.0.1 -p 6380 ZADD lab:enc:zset 1 m1 2 m2
redis-cli -h 127.0.0.1 -p 6380 SADD lab:enc:set   a b c
redis-cli -h 127.0.0.1 -p 6380 SADD lab:enc:intset 1 2 3

for k in str int raw hash list zset set intset; do
  printf '%-8s => %s\n' "$k" "$(redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:$k)"
done
```

**预期观察**（Redis 7.4 实测）：

| key | 预期编码 | 说明 |
|---|---|---|
| `lab:enc:str` | `embstr` | 短字符串，SDS 头 + 字节数组一次分配 |
| `lab:enc:int` | `int` | 能解析成整数的字符串，直接存 int64 |
| `lab:enc:raw` | `raw` | 超过 44 字节，无法用 embstr |
| `lab:enc:hash` | `listpack` | 小 hash 用连续内存 |
| `lab:enc:list` | `listpack` | Redis 7.x 小 list 报 `listpack`（≤6.2 时代叫 `ziplist`） |
| `lab:enc:zset` | `listpack` | 小 zset |
| `lab:enc:set` | `listpack` | 小 set（字符串成员） |
| `lab:enc:intset` | `intset` | 纯整数成员的 set 用有序整型数组 |

**证明了什么**：**逻辑类型 ≠ 编码**。`SET` 一个字符串可以是 `int`/`embstr`/`raw` 三种编码；`SET` 一个集合可以是 `intset`/`listpack`/`hashtable` 三种。选型讨论必须落到编码层才有效。

---

### 步骤 3：字符串编码的边界（int / embstr / raw）

```bash
redis-cli -h 127.0.0.1 -p 6380 SET lab:enc:b43 "$(printf 'a%.0s' {1..43})"   # 43 字节
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:b43                    # 预期 embstr
redis-cli -h 127.0.0.1 -p 6380 SET lab:enc:b45 "$(printf 'a%.0s' {1..45})"   # 45 字节
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:b45                    # 预期 raw
redis-cli -h 127.0.0.1 -p 6380 SET lab:enc:neg -42
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:neg                   # 预期 int
redis-cli -h 127.0.0.1 -p 6380 SET lab:enc:notint '1.0'
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:notint                # 预期 embstr（1.0 不是整数）
```

**预期观察**：43 字节 → `embstr`；45 字节 → `raw`；`-42` → `int`；`1.0` → `embstr`。

**证明了什么**：embstr 的门槛是 **44 字节**（SDS hdr8 + 尾 nul + 分配对齐）；`int` 编码能省内存但**代价是换回字符串时要做一次 `strtoll` 转换**，所以 Redis 7 里 `int` 编码只在"值确实像整数"时使用。面试追问"为什么 44？"答：embstr 一次 malloc 分配「头部 + 内容」，44 字节内 `embstr` 仍比 `raw`（两次分配：对象头 + 独立 SDS）更省。

---

### 步骤 4：hash 的 listpack → hashtable 翻转（阈值由配置决定）

```bash
# 先确认阈值到底是什么，别背默认值
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-entries hash-max-listpack-value
```

**预期观察**：`hash-max-listpack-entries` 在本实验环境（`init-redis.conf` 显式设为 128）是 `128`；而 **Redis 7.4 官方默认是 512**（实测 `redis-server` 裸启动为 512）。`hash-max-listpack-value` 为 `64`。

> ⚠️ 因为阈值可配，**翻转点必须现场数出来**，不能照抄"128 就变"。用 `T` 记阈值：写入 `T` 个字段仍是 listpack，写入第 `T+1` 个变 hashtable（源码条件是 `len > max_listpack_entries`）。

```bash
# 先读出当前阈值 T（本实验环境=128；Redis 7.4 官方默认=512）
T=$(redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-entries | tail -n 1)
echo "当前阈值 T=$T"

redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:hashflip
for i in $(seq 1 "$T"); do printf 'HSET lab:enc:hashflip f%d v%d\r\n' "$i" "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 HLEN          lab:enc:hashflip   # 预期 T
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:hashflip # 预期 listpack
redis-cli -h 127.0.0.1 -p 6380 HSET lab:enc:hashflip f$((T+1)) v$((T+1))
redis-cli -h 127.0.0.1 -p 6380 HLEN          lab:enc:hashflip   # 预期 T+1
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:hashflip # 预期 hashtable  ← 翻转点
```

**预期观察**（本实验环境 T=128）：第 128 个字段时还是 `listpack`，第 129 个变 `hashtable`。

**证明了什么**：编码升级是**自动**的、**不可逆**的（不会因为删掉字段降回 listpack）。所以"hash 变慢/变大"往往发生在业务上线后某个时刻，而不是设计时——这是"小 hash 上线后突然变慢"的经典根因。

---

### 步骤 5：value 长度也会触发翻转（64 字节）

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:hashval
redis-cli -h 127.0.0.1 -p 6380 HSET lab:enc:hashval f1 v1
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:hashval          # 预期 listpack
redis-cli -h 127.0.0.1 -p 6380 HSET lab:enc:hashval f2 "$(printf 'v%.0s' {1..64})"   # 64 字节
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:hashval          # 预期仍是 listpack
redis-cli -h 127.0.0.1 -p 6380 HSET lab:enc:hashval f3 "$(printf 'v%.0s' {1..65})"   # 65 字节
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:hashval          # 预期 hashtable
```

**证明了什么**：阈值有**两条**：条目数（entries）和单个 value 长度（value）。只调一个不调另一个，会被另一个卡住。

---

### 步骤 6：set 的 intset → hashtable 翻转（阈值 512）

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-intset-entries set-max-listpack-entries
# 预期：512 / 128
TI=$(redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-intset-entries   | tail -n 1)
TS=$(redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-listpack-entries  | tail -n 1)

redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:intsetflip
for i in $(seq 1 "$TI"); do printf 'SADD lab:enc:intsetflip %d\r\n' "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 SCARD          lab:enc:intsetflip   # 预期 TI
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:intsetflip   # 预期 intset
redis-cli -h 127.0.0.1 -p 6380 SADD lab:enc:intsetflip $((TI+1))
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:intsetflip   # 预期 hashtable
```

**再验证"字符串成员"这条支线**：

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:setstr
for i in $(seq 1 "$TS"); do printf 'SADD lab:enc:setstr m%d\r\n' "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:setstr   # 预期 listpack
redis-cli -h 127.0.0.1 -p 6380 SADD lab:enc:setstr "m$((TS+1))"
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:setstr   # 预期 hashtable
```

**证明了什么**：set 有**三条**路径：整数成员且 ≤512 → `intset`；字符串成员且 ≤128 → `listpack`；否则 → `hashtable`。`intset` 是有序整型数组，成员**必须是整数**，混入一个字符串成员就整块降级为 listpack/hashtable。

---

### 步骤 7：zset 与 list 的翻转（listpack → skiplist / quicklist）

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:zsetflip
T=$(redis-cli -h 127.0.0.1 -p 6380 CONFIG GET zset-max-listpack-entries | tail -n 1)
for i in $(seq 1 "$T"); do printf 'ZADD lab:enc:zsetflip %d m%d\r\n' "$i" "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:zsetflip   # 预期 listpack
redis-cli -h 127.0.0.1 -p 6380 ZADD lab:enc:zsetflip $((T+1)) m$((T+1))
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:zsetflip   # 预期 skiplist
```

**list 的翻转规则和 hash/zset 不一样，必须先读配置再决定写多少**：

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET list-max-listpack-size
```

| `list-max-listpack-size` | 语义 | 实测（Redis 7.4.2） |
|---|---|---|
| **正数 N**（本实验 `init-redis.conf` 设为 **128**） | 每个 listpack 节点最多装 N 个**元素**，超了就拆成多节点 | 128 个 → `listpack`；**129 个 → `quicklist`** |
| **-1** | 节点字节上限 **4KB** | 39 个×103B（4017B）→ `listpack`；40 个（4120B）→ `quicklist` |
| **-2**（Redis 7.4 默认值） | 节点字节上限 **8KB** | 79 个×103B（8137B）→ `listpack`；80 个（8240B）→ `quicklist` |

```bash
# 正数语义（实验环境）
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:listflip
for i in $(seq 1 129); do printf 'RPUSH lab:enc:listflip item%d\r\n' "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 LLEN          lab:enc:listflip   # 预期 129
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:listflip # 预期 quicklist

# 负数语义（默认 -2 时）：用大元素撑爆 8KB 节点
redis-cli -h 127.0.0.1 -p 6380 DEL lab:enc:listflip2
for i in $(seq 1 100); do printf 'RPUSH lab:enc:listflip2 %s\r\n' "$(printf 'z%.0s' {1..100})"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:enc:listflip2 # 预期 quicklist
```

**预期观察**：zset 第 `T+1` 个成员 → `skiplist`；list 在正数阈值下第 129 个元素 → `quicklist`。

**证明了什么**：Redis 7 里 list 的结构是 **quicklist（链表 of listpack）**：`list-max-listpack-size` 控制每个 listpack 节点的容量；只要拆成多节点，编码就从 `listpack` 变成 `quicklist`。zset 升级后内部是 **skiplist + hashtable 双结构**（跳表管范围查询，哈希表管 O(1) 按 member 取 score），所以内存涨得比 hash 更多。

---

### 步骤 8：`OBJECT FREQ` 必须配 LFU（重点：它会报错）

```bash
# 8.1 先看 LRU 策略下的行为
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy        # 预期 allkeys-lru
redis-cli -h 127.0.0.1 -p 6380 SET lab:enc:freq v
redis-cli -h 127.0.0.1 -p 6380 GET lab:enc:freq > /dev/null
redis-cli -h 127.0.0.1 -p 6380 GET lab:enc:freq > /dev/null
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lab:enc:freq
# 预期报错：ERR An LFU maxmemory policy is not selected, access frequency not tracked.
redis-cli -h 127.0.0.1 -p 6380 OBJECT IDLETIME lab:enc:freq        # 预期 0（LRU 下 IDLETIME 可用）

# 8.2 切到 LFU 再看
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lfu
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lab:enc:freq        # 预期 0（切换策略后计数器需重新适应）
redis-cli -h 127.0.0.1 -p 6380 GET lab:enc:freq > /dev/null
redis-cli -h 127.0.0.1 -p 6380 GET lab:enc:freq > /dev/null
redis-cli -h 127.0.0.1 -p 6380 GET lab:enc:freq > /dev/null
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lab:enc:freq        # 预期 ≥2
redis-cli -h 127.0.0.1 -p 6380 OBJECT IDLETIME lab:enc:freq        # 预期报错：An LFU maxmemory policy is selected, idle time not tracked.
```

**预期观察**：LRU 下 `OBJECT FREQ` 报错、LFU 下 `OBJECT IDLETIME` 报错——两者互斥。
>
> ⚠️ 顺带一个"文档 vs 实现"的坑：官方文档写的是 `OBJECT FREQUENCY`，但 Redis 7.4 的实现里子命令名只有 `FREQ`。写全名会得到：
> `ERR unknown subcommand 'frequency'. Try OBJECT HELP.`
> 排查这类问题时，先 `OBJECT HELP` 看真实子命令表，别照抄文档。

**证明了什么**：
1. `OBJECT FREQ` 读的是 **LFU 计数器**（8 bit，取值 0~255，饱和后按 `lfu-log-factor` 决定的步长递增，并随 `lfu-decay-time` 做时间衰减），不是 LRU 空闲时间；**不开 LFU 它没有数据可返回**。
2. `CONFIG SET maxmemory-policy` 是运行时修改：切策略后旧的 LRU/LFU 计数需要时间重新适应，报错文案里也提示了这点——**排障时别把这个当成 bug**。
3. 生产切 LRU→LFU 是有代价的：LRU 对"突发热点"友好，LFU 对"长期热点"友好，且 LFU 需要 `lfu-log-factor` / `lfu-decay-time` 调参。

> 清理段会把策略还原成步骤 1 记录的**原值**（sqlforge 标准环境就是 `allkeys-lru`）。

---

### 步骤 9：`MEMORY USAGE` 对比同量数据的不同结构

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lab:mem:hash lab:mem:list lab:mem:set lab:mem:zset lab:mem:str

# hash：1000 个字段
for i in $(seq 1 1000); do printf 'HSET lab:mem:hash f%d v%d\r\n' "$i" "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
# list：1000 个元素
for i in $(seq 1 1000); do printf 'RPUSH lab:mem:list item%d\r\n' "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
# set：1000 个成员
for i in $(seq 1 1000); do printf 'SADD lab:mem:set m%d\r\n' "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
# zset：1000 个成员（带分数）
for i in $(seq 1 1000); do printf 'ZADD lab:mem:zset %d m%d\r\n' "$i" "$i"; done \
  | redis-cli -h 127.0.0.1 -p 6380 --pipe > /dev/null
# string：等字节数
redis-cli -h 127.0.0.1 -p 6380 SET lab:mem:str "$(printf 'x%.0s' {1..8000})"

for k in hash list set zset str; do
  printf '%-5s enc=%-10s bytes=%s\n' "$k" \
    "$(redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING lab:mem:$k)" \
    "$(redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE lab:mem:$k)"
done
```

**预期观察**（Redis 7.4 实测的量级，具体数值随 value 长度变化）：

| 结构 | 编码 | 1000 条数据的字节数（量级） |
|---|---|---|
| list | quicklist | ~9 KB |
| string（8000 字节） | raw | ~8 KB |
| set | hashtable | ~46 KB |
| hash | hashtable | ~60 KB |
| zset | skiplist | ~96 KB |

**证明了什么**：
1. **同样"1000 条数据"，内存差 10 倍**。zset 最贵（skiplist + hashtable 双份元数据），list 最便宜（连续内存）。
2. 这直接给出选型结论：**排行榜用 zset、消息队列用 list，不要用 list 模拟队列再手动排序，也不要用 hash 模拟集合**。
3. 推论：Redis 的内存成本 ≈ O(元素数 × 每元素元数据开销)。省内存的通用手段是**把多个字段合并成一个字符串**（如 `user:1` 存 `"name,age,city"`），代价是丧失按字段更新能力。

```bash
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE lab:mem:hash SAMPLES 0   # 精确值（慢）
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|used_memory_peak_human|mem_fragmentation_ratio'
```

---

### 步骤 10：`OBJECT HELP` 与 `DEBUG OBJECT`（后者默认不可用）

```bash
redis-cli -h 127.0.0.1 -p 6380 OBJECT HELP
```

**预期观察**（Redis 7.4 原文节选）：

```
OBJECT <subcommand> [<arg> [value] [opt] ...]. Subcommands are:
ENCODING <key>
    Return the kind of internal representation used in order to store the value
    associated with a <key>.
FREQ <key>
    Return the access frequency index of the <key>. ...
IDLETIME <key>
    Return the idle time of the <key> ...
REFCOUNT <key>
    Return the number of references of the value associated with the specified <key>.
HELP
    Print this help.
```

再试 `DEBUG OBJECT`：

```bash
redis-cli -h 127.0.0.1 -p 6380 DEBUG OBJECT lab:enc:str
```

**预期观察**（Redis 7.4 原文）：

```
ERR DEBUG command not allowed. If the enable-debug-command option is set to "local",
you can run it from a local connection, otherwise you need to set this option in the
configuration file, and then restart the server.
```

**为什么不能用、怎么才能用**：

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET enable-debug-command     # 预期：enable-debug-command  no
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET enable-debug-command local
# 预期报错：ERR CONFIG SET failed (possibly related to argument 'enable-debug-command')
#           - can't set immutable config
```

**证明了什么**（3 条硬结论）：
1. `enable-debug-command` 默认 `no`，Redis 7 起 `DEBUG` 系列默认关闭——**生产环境线上不可能临时开**。
2. 它是 **immutable 配置**：`CONFIG SET` 改不了，必须改配置文件 + **重启实例**。所以排障时不要指望在运行中的实例上开 `DEBUG OBJECT`。
3. 生产可用的等价手段就是本实验用的 `OBJECT ENCODING` / `OBJECT FREQ` / `OBJECT IDLETIME` / `MEMORY USAGE`——它们是 `OBJECT` 的正式子命令，无权限门槛。

> 面试可答："线上要看 key 的内部编码用 `OBJECT ENCODING`，`DEBUG OBJECT` 需要改配置文件重启，绝不能为了看一眼就重启线上实例。"

---

### 步骤 11：`redis-benchmark` 压测（**必须打独立实例**）

#### 11.1 为什么不能直接压 6380/6381

| 打在哪 | 后果 |
|---|---|
| 从库 6381 | 只读，`SET/HSET/LPUSH` 全部报 `READONLY`，压不出写 QPS |
| 主库 6380（本实验的主库） | benchmark 默认打 `-n 100000` 次写，会产生**同等大小的复制流**推给从库 → 从库延迟飙升、复制积压、`INFO replication` 的 `slave_repl_offset` 狂跳；还会污染本实验其它步骤的数据和内存占用（maxmemory 128mb） |

所以：**另起一个独立实例**，用完即杀。

#### 11.2 起独立实例（6399）

**Linux / macOS**

```bash
redis-server --port 6399 --save '' --appendonly no --daemonize yes --dir /tmp/redis-bench
```

**Windows（本机 MSYS2 版）**：分两步，**先建目录再起进程**——`redis-server` 的 `--dir`
指向的目录**不会自动创建**，目录不存在时它会直接 `Fatal error, can't open config file` 退出。

```powershell
# ① 建工作目录（幂等，已存在会直接跳过）
New-Item -ItemType Directory -Force -Path 'D:\tmp\redis-bench' | Out-Null

# ② 前台启动，窗口保持开着直到压测结束
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-server.exe' `
    --port 6399 --save '' --appendonly no --dir 'D:\tmp\redis-bench'
```

> **关于 `--save ''`**：Windows PowerShell 5.1 和 PowerShell 7 **都会把空字符串参数直接丢掉**，
> 传给 redis-server 的实际是 `--save --appendonly no`。这没关系——Redis 自己的参数解析规定：
> `--save` 后面只有当下一个 token **不以 `-` 开头**时才当作它的值，否则视为「不设保存点」。
> 实测启动后 `INFO` 里 `save` 为空、`appendonly:no`，正是想要的结果。
>
> 验证方式：新开一个终端跑 `redis-cli -p 6399 CONFIG GET save appendonly`，
> 应看到 `save` 为空串、`appendonly` 为 `no`。

#### 11.3 压测

```bash
# Linux / macOS
redis-benchmark -h 127.0.0.1 -p 6399 -t set,get,hset,lpush,zadd,sadd -n 100000 -c 50 -q

# Windows（redis-benchmark.exe 与 redis-server.exe 同目录）
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-benchmark.exe' `
    -h 127.0.0.1 -p 6399 -t set,get,hset,lpush,zadd,sadd -n 100000 -c 50 -q
```

**预期观察**（Redis **7.4** 的 `-q` 输出格式）：

```
SET: rps=0.0 (overall: 0.0) avg_msec=-nan (overall: -nan)
SET: rps=13219.1 (overall: 13166.7) avg_msec=3.253 (overall: 3.253)
SET: rps=15191.2 (overall: 14176.9) avg_msec=2.794 (overall: 3.007)
SET: rps=15460.0 (overall: 14602.9) avg_msec=2.854 (overall: 2.953)
SET: rps=15888.4 (overall: 14924.3) avg_msec=2.782 (overall: 2.908)
SET: 14947.68 requests per second, p50=2.879 msec      ← ★ 每个测试的最终汇总行，看这一行

GET: 17406.44 requests per second, p50=2.551 msec
LPUSH: 18148.82 requests per second, p50=2.463 msec
SADD: 18621.97 requests per second, p50=2.415 msec
HSET: 19743.34 requests per second, p50=2.111 msec
ZADD: 18281.54 requests per second, p50=2.455 msec
```

> ⚠️ **7.4 的 `-q` 不是「安静」模式**：每个测试会先吐 5 行 `rps=... avg_msec=...` 的分段进度行，
> **最后一行**才是 `XXX: N requests per second, p50=X msec` 的汇总。
> 老版本（6.x）的 `-q` 只吐最后那一行。看到一堆 `rps=` 别慌——**只读最后一行**。
>
> 数值随机器差异大（本机实测 1.5~2 万 rps、p50 约 2.5ms），**关键看量级和横向对比**，不要对绝对值。
> 另外 `redis-benchmark` 的 SET 测试**只用一个随机 key**（`key:__rand_int__`）反复覆盖，
> 不会像你担心的那样灌进几万个 key；但 GET 测试会先写满 key 空间再读。

**证明了什么**：
1. 这些命令**都是 O(1)**，所以 QPS 基本同一量级（本机实测 1.5~2 万，机器不同会差几倍）。**"选哪个命令更快"是伪命题**；真正的差距在**内存占用**（步骤 9）和**功能**（能不能按分数排序）。
2. `-c 50`（50 并发客户端）下 p50 延迟约 2.5ms，换算成单客户端串行 RTT 才 1ms 出头；QPS 上不去是**客户端/单机 CPU** 瓶颈，不是 Redis 内部。
3. 命令复杂度（`O(1)` vs `O(log N)` vs `O(N)`）才是决定性差异：

```bash
# 对比 O(1) 的 GET 与 O(logN) 的 ZRANGE/BZPOPMIN 队列类命令
redis-benchmark -h 127.0.0.1 -p 6399 -t zadd,zrange,incr,incrby -n 100000 -c 50 -q
```

> `ZRANGE`/`LRANGE`/`SMEMBERS` 这类**整段取回**的命令是 O(N)，数据量一大就能把实例打挂（也是 lab04 大 key 事故的伏笔）。

#### 11.4 压测完关掉独立实例

```bash
# Linux/macOS / Windows 通用：走协议关，不会误杀别的实例
redis-cli -h 127.0.0.1 -p 6399 shutdown nosave
```

Windows 也可以直接关掉那个前台窗口。

> ⚠️ **不要用 `taskkill /F /IM redis-server.exe`**：Windows 上 6380 / 6381 / 6399 都是同一个
> `redis-server.exe`，`/IM` 会**一次全杀**，连你的实验主从一起干掉。
> 实在要按进程杀，用 `taskkill /F /PID <pid>`，`pid` 从 `redis-cli -p 6399 INFO server` 的
> `process_id` 取；或者用 PowerShell 按命令行精确匹配：
> ```powershell
> Get-CimInstance Win32_Process -Filter "Name='redis-server.exe'" |
>   Where-Object { $_.CommandLine -like '*--port 6399*' } |
>   ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
> ```

---

### 步骤 12：查大 key（为 lab04 预热）

```bash
redis-cli -h 127.0.0.1 -p 6380 --bigkeys -i 0.1
redis-cli -h 127.0.0.1 -p 6380 --memkeys -i 0.1 --pattern 'lab:*'
```

**预期观察**（输出格式）：

```
Biggest   hash found "lab:mem:hash" has 1000 fields
Biggest    set found "lab:mem:set" has 1000 members
Biggest   zset found "lab:mem:zset" has 1000 members
...
4 hashs with 2117 fields (18.92% of keys, avg size 302.43)
```

**证明了什么**：`--bigkeys` 按**元素个数**排，`--memkeys` 按**字节数**排，两者结论可能完全不同（例如 1 个 1MB 的 string 元素数很少但内存极大）。**两个都要跑。**

> `--bigkeys` 会遍历全库并对每个 key 取 size：key 数量巨大时非常慢（`-i` 控制每 100 次采样之间的 sleep 秒数）。生产上用 `--bigkeys` 要限定 `--pattern` 和时间窗。

---

## 四、结论（留空表格，自己填）

| 编号 | 我观察到的现象（写具体数值/编码） | 它证明了什么 | 与预期一致？ |
|---|---|---|---|
| P1 | | | |
| P2 | | | |
| P3 | | | |
| P4 | | | |
| P5 | | | |
| P6 | | | |
| P7 | | | |

---

## 五、延伸追问

1. **为什么 Redis 7 把 `ziplist` 改名成 `listpack`？**（提示：6.2 的 ziplist 用"前后各 16bit 长度"做链式遍历，扩展字段后容易溢出；listpack 用 backlen 字段，容量可扩展；再答 listpack 的"元素个数 vs 元素长度"两个维度阈值为什么要分开配）
2. **`OBJECT REFCOUNT` 什么时候会 >1？**（共享对象；`SET a x; SET b x` 后 `OBJECT REFCOUNT a` 为 2；谁能打破共享？`SET a x x` 会破坏共享吗？引出"in-place 改写"与"copy-on-write"）
3. **intset 为什么比 listpack 更省内存，却只支持整数？**（intset 是连续 int64 数组，`SISMEMBER` 是 O(log N) 二分查找；引出"为什么 Redis 6.2 之后 set 也支持 listpack"——因为 listpack 可以装字符串）
4. **hash 用 hashtable 编码后 `HGET` 是 O(1)，用 listpack 也是 O(1)（线性扫描小数组），为什么阈值是 128 而不是 1024？**（答"缓存局部性 vs 内存"：listpack 越大，线性扫描的 cache miss 越多；引出 listpack 的遍历是"顺着内存走"，很快）
5. **`CONFIG SET hash-max-listpack-entries 2048` 能优化内存吗？**（能，但会让 hash 永远不升级 → 线性扫描变慢；给出"按 value 大小与访问模式选阈值"的实际建议）
6. **`DEBUG OBJECT` 在生产上不可用，那线上排查"某个 key 为什么特别大"还有什么手段？**（答：`MEMORY USAGE`/`--memkeys`/`--bigkeys`/`MEMORY STATS`/`OBJECT ENCODING`/`INFO memory`/`SLOWLOG`；再答 Redis 4.0+ 的 `MEMORY PURGE` 与碎片率 `mem_fragmentation_ratio`）

---

## 六、清理

```bash
# 1) 恢复淘汰策略（本实验改成过 allkeys-lfu）
#    还原步骤 1 记录的原值，而不是硬编码某个值：
#    sqlforge 标准环境的原值是 allkeys-lru；本机原生实例可能是 volatile-lru
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy        # 确认当前值
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy <步骤1记录的原值>
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy        # 预期：等于步骤 1 的原值

# 2) 删除本实验所有 key（SCAN 渐进遍历，不用 KEYS 阻塞）
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:enc:*' | xargs -r redis-cli -h 127.0.0.1 -p 6380 DEL
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:mem:*' | xargs -r redis-cli -h 127.0.0.1 -p 6380 DEL
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:*'         # 预期：无输出

# 3) 确认
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
```

> **`SCAN` vs `KEYS`**：`KEYS *` 是一次性遍历**整张哈希表**，O(N) 且**阻塞主线程**；`SCAN` 用游标分批返回，每批只扫一小段，可以被中途打断（`COUNT` 控制批大小）。生产上永远用 `SCAN`。
> `xargs -r`（GNU 版）在输入为空时不执行命令，避免 `DEL` 报错。
> Windows PowerShell 等价写法：`redis-cli --scan --pattern 'lab:*' | ForEach-Object { redis-cli DEL $_ }`。

---

## 附：与 `commands.sh` 的对应关系

| 步骤 | commands.sh 段 |
|---|---|
| 1 | `# ===== 步骤 1 =====` |
| 2~7 | `# ===== 步骤 2 =====` ~ `# ===== 步骤 7 =====` |
| 8 | `# ===== 步骤 8 =====` |
| 9 | `# ===== 步骤 9 =====` |
| 10 | `# ===== 步骤 10 =====` |
| 11~12 | `# ===== 步骤 11 =====` ~ `# ===== 步骤 12 =====` |
| 清理 | `# ===== 清理 =====` |
