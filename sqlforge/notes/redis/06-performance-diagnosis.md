# Redis 性能诊断与热点治理

> 一句话本质：性能诊断的核心是**把"用户说慢"翻译成"哪条命令慢、为什么慢、谁在拖慢"**，Redis 提供了三层观测工具（**慢查询日志**看单条慢命令、**latency 监控**看系统级延迟尖刺、**INFO commandstats** 看命令维度的聚合耗时），三者的定位能力互补，缺一层就会漏掉一类问题。

## 1. 是什么

Redis 的诊断工具按**定位粒度**分三层：

| 工具 | 粒度 | 回答什么问题 | 数据来源 |
|---|---|---|---|
| **SLOWLOG** | **单条命令** | 哪条命令执行超过阈值？耗时多少？参数是什么？ | 内存环形缓冲区（**7.4 内建默认 128 条**，本实验环境 256） |
| **LATENCY MONITOR** | **事件类型** | 最近有没有延迟尖刺？是 fork 还是命令执行导致的？ | 延迟事件直方图 |
| **INFO commandstats** | **命令维度聚合** | 哪个命令调用最多？平均耗时多少？ | 计数器 |
| **INFO memory / stats** | 实例维度 | 内存水位、碎片、淘汰数、命中率 | 计数器 |
| **--bigkeys / --memkeys** | **key 维度** | 哪些 key 太大/元素最多？ | 遍历采样 |

**关键区别**：
- SLOWLOG **不记录**执行时间低于阈值的命令，也无法告诉你"某类慢命令调用了 1 万次"。
- commandstats **记录所有命令**，能看到聚合趋势，但**没有单次耗时的分布**（只有平均）。
- LATENCY MONITOR 记录的是**系统级事件**（fork 耗时、AOF fsync 延迟、命令执行延迟），它能告诉你"延迟尖刺不是慢命令导致的，而是 fsync 卡了"。

**这三者必须一起用**——这是本篇的核心方法论。

## 2. 为什么这么设计（不这样会出什么问题）

### 2.1 慢查询日志：为什么用内存环形缓冲

**设计**（Redis 7.4 的慢日志**只有两个**配置项）：
```bash
slowlog-log-slower-than 10000   # 阈值，单位微秒（10000us = 10ms）；7.4 内建默认 10000
slowlog-max-len 128             # 环形缓冲最多保留多少条；7.4 内建默认 128（本实验环境改成 256）
```
> **`slowlog-entry-max-len` 在 Redis 7.4 里不存在**（老资料常写这一条，容易被追问）：实测 `CONFIG GET '*slowlog*'` 只返回 `slowlog-log-slower-than` 与 `slowlog-max-len` 两项，7.4 的 `redis.conf` 也只有这两行。**参数截断在 7.x 是编译期常量**（`src/slowlog.h`）：`SLOWLOG_ENTRY_MAX_ARGC = 32`（一条日志最多记 32 个参数）、`SLOWLOG_ENTRY_MAX_STRING = 128`（每个参数最多保留 128 字节）。
**每条记录包含 6 个字段**：
```
1. 唯一标识（自增 ID）
2. 命令发生的时间戳（Unix 秒）
3. 命令执行耗时（微秒）← 最关键
4. 执行该命令的客户端地址和端口
5. 执行的命令名
6. 命令参数（最多 64 个，每个最多 128 字节）
```

**为什么放在内存环形缓冲区**：
- 慢命令日志是**诊断数据，不是业务数据**，没必要落盘（落盘会增加 IO 压力，且慢命令发生时 IO 往往已经很紧张）。
- **环形缓冲**（固定大小、满了覆盖最旧的）保证内存占用有上限，不会因为持续慢命令把内存撑爆。
- **内存读取快**，排障时 `SLOWLOG GET` 是微秒级响应。

**为什么不用采样**：慢命令**本身就是异常信号**，采样会漏掉关键的尖峰事件。全量记录（受条数上限约束）是合理的。

**为什么参数会被截断**：防止某个命令带了巨大的参数（比如一个 1MB 的 value）把日志撑爆。7.x 没有对应的配置项，靠上面那两个**编译期常量**兜底：超过 32 个参数就截断并记录成 `... (N more arguments)`，单个参数超过 128 字节也会被截断。

**重要限制**：
1. **慢日志是"事后"的**：命令已经执行完才记录，无法看到还没执行完的卡住命令。
2. **阈值配置决定了能看到什么**：阈值设 10ms 能看到"明显慢"的；设 1ms 能看到"开始变慢"的（但日志量激增，要配合 `slowlog-max-len` 防止内存问题）。**生产建议先设 1~10ms 观察一段时间，再根据基线调整。**
3. **慢日志**不记录执行耗时**低于**阈值的命令** → 无法用它做全量分析。

### 2.2 latency-monitor：延迟事件监控

**设计**：
```bash
latency-monitor-threshold 100   # 单位毫秒，超过此值的事件会被记录
```
> **默认值**：**7.4 内建默认是 `0` = 关闭**（官方注释："By default latency monitoring is disabled"），本实验环境显式设成了 **100**（毫秒）。**不打开的话 `LATENCY LATEST` 永远是空的**——很多排查时"没有延迟事件"其实是"监控没开"。

Redis 为每种延迟事件维护一个**直方图**（`latency-monitor-threshold` 的倍数划分桶）。

**监控的事件类型（Redis 7.4 源码里的真实事件名，别背老资料）**：

| 事件 | 含义 | 备注 |
|---|---|---|
| `command` | 命令执行耗时超阈值 | 7.4 里"快速命令"也归到 `command` 下（源码里是 `"fast-command" : "command"`） |
| `fork` | fork 子进程耗时过长（BGSAVE / 全量同步） | |
| `aof-write` | AOF 写入耗时 | AOF 写入路径的泛指 |
| `aof-write-alone` | 非重写期间的 AOF 写入 | |
| `aof-write-active-child` | **AOF 重写期间**的 AOF 写入 | ⚠️ 老资料里的 **`aof-rewrite` 在 7.4 根本不是事件名** |
| `aof-write-pending-fsync` | 等待 fsync 的写入 | **everysec 模式下 fsync 抖动要看这个** |
| `aof-fsync-always` | `appendfsync always` 时的 fsync 耗时 | **只有 `appendfsync=always` 才会出现**；本实验环境是 `everysec` → 这个事件永远不会出现 |
| `aof-fstat` / `aof-rename` / `rdb-unlink-temp-file` | 落盘 / 改名 / 删临时文件的 I/O 抖动 | |
| `expire-cycle` | 周期删除耗时过长 | |
| `eviction-cycle` | 淘汰周期耗时过长 | 另有 `eviction-del`、`eviction-lazyfree` |
| `active-defrag-cycle` | 主动碎片整理耗时 | 本机 msys2 构建**不支持** activedefrag → 不会出现 |
| `while-blocked-cron` | 有阻塞命令时 cron 仍在运行 | |
| `command-unblocking` | 阻塞命令被唤醒的延迟 | |
| `module-acquire-GIL` | 模块获取全局锁 | |

**使用**：
```bash
redis-cli -h 127.0.0.1 -p 6380 LATENCY LATEST        # 最近事件
redis-cli -h 127.0.0.1 -p 6380 LATENCY HISTORY command  # command 事件的历史
redis-cli -h 127.0.0.1 -p 6380 LATENCY DOCTOR          # 人话版诊断报告
redis-cli -h 127.0.0.1 -p 6380 LATENCY RESET           # 重置
```

**`LATENCY DOCTOR` 的输出是"人话"**，例如：
```
Dave, no latency spike was observed during the lifetime of this Redis instance...
```
或
```
Dave, I have observed the following events in the recent past:
<command> command: 3 latencies exceeding the threshold of 100ms.
```
**这是最值得面试时提的工具**——它把原始直方图翻译成可执行的诊断建议。

**为什么需要它**：慢日志告诉你"某条命令慢了 500ms"，但没告诉你"**为什么**"。latency monitor 能区分是**命令本身慢**（应用逻辑重）还是**系统层卡**（fork 卡、fsync 卡、AOF rewrite 卡）。这是**根因定位**的分水岭。

### 2.3 commandstats：聚合适用性

**格式**：
```
cmdstat_get:calls=141,usec=1877,usec_per_call=13.30,rejected_calls=0,failed_calls=0
cmdstat_hgetall:calls=3,usec=980898,usec_per_call=326966.00,...
```
字段含义：
- `calls`：调用次数。
- `usec`：总耗时（微秒）。
- `usec_per_call`：平均耗时。
- `rejected_calls`：被拒绝的次数（如 OOM、maxclients 超限）。
- `failed_calls`：失败的次数。

**为什么"平均耗时"不够用**：平均值会**掩盖长尾**。1000 次调用平均 1ms，可能是 999 次 0.9ms + 1 次 101ms —— 平均值看起来正常，实际有一次 100ms 的毛刺。**要看长尾必须配合慢日志**。

**`rejected_calls` 和 `failed_calls` 是常被忽略的重要字段**：
- `rejected_calls > 0` → 有请求被 Redis **拒绝**（OOM、maxclients 超限、正在加载中等）→ **这些请求在客户端看来是失败**。
- `failed_calls > 0` → 命令执行出错（类型错误、参数错误等）。

**Redis 7.x 的改进**：commandstats 支持**子命令级别**统计（如 `cmdstat_xgroup|create`），能精确定位到具体的子命令。

### 2.4 --bigkeys / --memkeys：原理与代价

**`redis-cli --bigkeys`**：
- 原理：**遍历整个 keyspace**（用 SCAN），对每个 key 采样，统计**元素的个数**（list 长度、hash 字段数、set 成员数、zset 成员数、string 的字节数）。
- 输出：每种类型中"最大的"几个 key + 每种类型的平均大小。
- **局限**：它找的是"**元素数量最多**"的 key，不一定是"**内存占用最大**"的 key。比如一个只有 10 个字段但每个 value 是 1MB 的 hash，元素数不多但内存巨大。

**`redis-cli --memkeys`**：
- 原理：同样遍历 keyspace，但用 **`MEMORY USAGE <key>`** 统计每个 key 的**实际内存占用**。
- 输出：真正"最占内存"的 key。
- **这是找 BigKey 更准的工具**（Redis 官方推荐用 `--memkeys`）。

**实测对比**（本环境，构造了 20 万字段的 hash）：
```
# --bigkeys 的输出
Biggest   hash found "bighash" has 200000 fields
2 hashs with 200001 fields (10.53% of keys, avg size 100000.50)

# --memkeys 的输出
Biggest   hash found "bighash" has 33585841 bytes
2 hashs with 33586099 bytes (10.53% of keys, avg size 16793049.50)
```
**结论**：`--bigkeys` 给的是"元素数"，`--memkeys` 给的是"**字节数**"。找内存大户要用 `--memkeys`。

**代价（必须知道）**：
1. **遍历整个 keyspace** → O(N) 的 key 数量。1000 万 key 的实例上，扫描本身要花**几十秒到几分钟**。
2. **每个 key 都要执行 `MEMORY USAGE`/`OBJECT ENCODING`/`STRLEN` 等命令** → 产生大量命令，虽然单条很快，但累积起来会**占用主线程**，期间业务请求的延迟会上升。
3. **不是采样，是全量遍历**（虽然对结果做了聚合展示）。
4. **对从库跑**会加重复制负担（虽然读操作不影响复制流）。
5. **`--memkeys` 还要计算每个 key 的内存**，比 `--bigkeys` 更重。

**正确用法**：
- 在**从库**上跑（不干扰主库）。
- 在**低峰期**跑。
- **先小范围试**（配合 `-i 0.1` 参数，让工具每 100 次 SCAN 睡 0.1 秒，主动降低压力）：
  ```bash
  redis-cli -h 127.0.0.1 -p 6381 --memkeys -i 0.1
  ```
- 大实例考虑用 `--pipe` 模式或自己写脚本分批扫。

**Redis 7.x 的替代方案**：除了 `MEMORY USAGE`，还可以用 `DEBUG OBJECT`、`OBJECT ENCODING`、`MEMORY DOCTOR`、`MEMORY STATS`。
> **`DEBUG OBJECT` 的前提（必须讲清，否则会当场翻车）**：`DEBUG` 系列命令**默认被禁用**。要用必须先在**配置文件**里设 `enable-debug-command`（取值 `no` / `local` / `yes`；7.4 多了 `local` 这一档——只允许来自 127.0.0.1 / ::1 / unix socket 的连接使用），**改完必须重启才生效**，因为它是 **immutable（不可运行时修改）**的配置项。
> 本机实测：`CONFIG SET enable-debug-command yes` → `ERR CONFIG SET failed (possibly related to argument 'enable-debug-command') - can't set immutable config`，值仍为 `no`；直接跑 `DEBUG OBJECT key` → `ERR DEBUG command not allowed. If the enable-debug-command option is set to "local", you can run it from a local connection, otherwise you need to set this option in the configuration file, and then restart the server.`
> → **结论：生产环境默认拿不到 `DEBUG OBJECT` 的输出**，巡检要靠**无门槛**的 `MEMORY USAGE`（字节数）+ `OBJECT ENCODING`（编码）；要开 `DEBUG` 就得改配置文件 + 重启，**不要在生产临时开**（`DEBUG` 能干的事太多，属于高危命令集）。

### 2.5 pipeline vs MULTI/EXEC

**Pipeline**：客户端把多条命令**一次性发给服务端**，服务端依次执行，**一次性返回所有结果**。作用是**减少网络往返（RTT）**。

**MULTI/EXEC（事务）**：
```bash
MULTI     # 开始事务
SET a 1   # 返回 QUEUED（只入队，不执行）
INCR b    # 返回 QUEUED
EXEC      # 一次性执行所有队列命令，返回结果数组
```
**关键特性**：
- `MULTI` 之后的命令**只入队不执行**（返回 `QUEUED`），所以 `EXEC` 前**看不到中间状态**。
- **执行过程中不会被打断**（没有 `WATCH` 时），其他客户端的命令**不能插进来**。
- **但没有回滚**：如果队列中某条命令**运行时**出错（如 `INCR` 一个非数字），**只有那条命令返回错误，其余照常执行**。
- `DISCARD` 可以丢弃整个队列。
- `WATCH` 提供**乐观锁**（监控被监控的 key，被别人改了则 `EXEC` 返回 nil）。

**核心区别（高频考点）**：

| 维度 | Pipeline | MULTI/EXEC |
|---|---|---|
| 目的 | **减少网络往返**（性能优化） | **保证原子性 + 隔离**（正确性） |
| 中间状态可见性 | **可见**（其他客户端能读到已执行的中间结果） | **不可见**（全部执行完才可见） |
| 错误处理 | 各命令独立报错 | 各命令独立报错，**不回滚** |
| 网络往返 | 1 次 | 1 次（`MULTI` 到 `EXEC` 之间算一次交互） |
| 是否阻塞 | 不阻塞 | `EXEC` 执行期间阻塞其他命令 |

**关键理解**：**Pipeline 不保证原子性**。如果你用 Pipeline 发 `INCR balance` 和 `DECR balance`，其他客户端的命令可以插在中间 → 余额可能算错。**需要原子性就用 MULTI/EXEC**。

**但 MULTI/EXEC 也不是万能的**：
- 它只保证**这个 Redis 实例内**这批命令的原子性，**不保证跨实例/跨 DB**。
- 事务队列里的命令如果很慢（`HGETALL` 大 hash），会**阻塞整个实例**直到 `EXEC` 完成。
- Redis 的事务**不提供隔离级别**（没有 RR/RC），只有"不被打断"这一层。

**生产建议**：
- **纯性能优化**（批量读写）→ **Pipeline**（更轻量，无事务语义开销）。
- **需要中间状态不可见** → **MULTI/EXEC**（或 Lua）。
- **需要复杂逻辑** → **Lua 脚本**（见 2.8）。

### 2.6 Lua 脚本的原子性与阻塞风险

**原子性**：Redis 执行 Lua 脚本期间**不执行任何其他命令**（单线程）。脚本内所有命令的执行对其他客户端**不可见**。

**用途**：
1. **复合操作的原子化**（如"检查+设置"、令牌桶计算）。
2. **减少 RTT**：把 10 条命令的往返变成 1 次（脚本本身传输一次 + 执行一次）。

**阻塞风险（这是重点）**：
- Lua 脚本**没有超时保护**（Redis 7.0 有 `redis.breakpoint` 等调试手段，但仍不推荐长脚本）。
- 脚本里**循环遍历大 key** → 阻塞整个实例几十秒甚至几分钟。
- 脚本里 `redis.call('KEYS', '*')` → 直接灾难。

**危险示例**：
```lua
-- 危险：遍历百万字段的 hash
local keys = redis.call('HGETALL', KEYS[1])   -- 一次性拉回全部数据
for i = 1, #keys, 2 do
  redis.call('SET', 'k'..i, keys[i+1])
end
```
这段脚本会**阻塞整个 Redis 实例几十秒**。

**安全原则**：
1. 脚本只操作 **O(1) 个 key**。
2. 脚本内**不做大范围遍历**。
3. 脚本内**不调用会阻塞的命令**（如 `BLPOP`、大 key 的全量读）。
4. 用 `EVALSHA` 代替 `EVAL`（脚本体只传一次 SHA1，之后传 40 字节）：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 SCRIPT LOAD "return 1"
   # 返回 sha1，之后用 EVALSHA <sha1> 0 调用
   ```

**Redis 7.x 的函数（Functions）**：比 Lua 脚本更现代的方案，支持**函数库**（`FUNCTION LOAD`）、**集群路由**（`no-writes` 声明）、**更细的权限控制**。生产环境推荐用 Functions 替代裸 Lua。

### 2.7 SCAN 的游标语义与 COUNT 危险

**SCAN vs KEYS**：
- `KEYS *`：**阻塞主线程**，遍历全部 key 并返回完整结果。百万 key 时会卡住 Redis **几百毫秒到几秒**。**生产环境禁止使用。**
- `SCAN`：**增量迭代**，每次返回少量 key + 一个游标。

**游标语义（核心）**：
```
cursor = 0        → 开始扫描
SCAN cursor [MATCH pattern] [COUNT count] [TYPE type]
返回：new_cursor, keys...
new_cursor == 0   → 扫描结束
```
**关键点**：
1. **游标是"反向二进制迭代"的游标**，不是偏移量。**游标的值不连续、不单调、不可解释**，只能"拿上次的游标喂给下次"。
2. **COUNT 是"每次返回的量级提示"，不是保证**：
   - 实际返回数量可能**大于** COUNT（因为要保证不漏元素，某些情况下会多返回）。
   - 也可能**小于** COUNT（keyspace 剩余的桶用完了）。
   - COUNT **默认 10**。
3. **COUNT 越大 → 单次扫描时间越长 → 对主线程的阻塞越久**。COUNT=100000 在百万 key 的实例上意味着**一次扫描要遍历 10 万个桶**，可能阻塞几十毫秒到几百毫秒。
4. **COUNT 太小 → 往返次数暴增**。COUNT=1 在百万 key 上要发 100 万次请求。
5. **单次 SCAN 可能返回重复的 key**（在扩容/rehash 期间）。**去重责任在客户端**。
6. **可能漏掉 key**？——**如果遍历期间没有修改 keyspace，SCAN 保证每个 key 至少返回一次**。但**遍历期间的增删改可能导致漏或重**。所以官方明确说：**SCAN 只能保证"在稳定 keyspace 上完整遍历"**。

**危险配置**：
```bash
# 危险：COUNT 过大，单次阻塞主线程
redis-cli -h 127.0.0.1 -p 6380 SCAN 0 COUNT 100000

# 危险：直接用 KEYS
redis-cli -h 127.0.0.1 -p 6380 KEYS *
```

> **Windows 客户端的 `*` 参数陷阱（实测踩坑）**：Windows 版 `redis-cli.exe`（msys2 构建）会把**单独成词的 `*`** 当作 **shell glob 模式做展开**，导致命令参数被改写。实测：
> - `redis-cli ... KEYS *` → `ERR wrong number of arguments for 'keys' command`（`*` 被展开成空/目录列表）
> - `redis-cli ... KEYS '*'` → 同样报错（单引号在 msys2 客户端里不阻止展开）
> - `redis-cli ... XADD stream * f v` → `ERR Invalid stream ID specified as stream command argument`
>
> **解决办法**：
> 1. **改用不含 glob 语义的等价写法**：`SCAN 0 MATCH '*'`（`MATCH` 后面紧跟引号包裹的 `*`，实测正常）。
> 2. **通过 stdin 管道传命令**（实测有效，Windows 下也正常）：
>    ```bash
>    # 在 bash（Git Bash / WSL / Linux）里
>    echo -e "KEYS *\n" | redis-cli -h 127.0.0.1 -p 6380
>    # 在 PowerShell 里（注意用 UTF8 无 BOM 写文件，避免 BOM 破坏首条命令）
>    "KEYS *`n" | redis-cli -h 127.0.0.1 -p 6380
>    ```
> 3. **对 Stream 用显式 ID**：`XADD stream 1-1 f v`（或用 `XADD stream * ...` 时走 stdin）。
>
> 这属于**客户端怪癖，不是 Redis 语义问题**——服务端对 `*` 的处理完全正确（用裸 RESP 协议实测 `XADD key * f v` 正常返回自动生成的 ID）。

> **另一类客户端坑：nil 与空字符串都打印成空行**（非交互模式、默认 raw 输出）。实测 `GET nosuchkey` 输出的是**一个空行**，与"key 存在但值是空字符串"在终端上**完全无法区分**；要区分必须加 `--no-raw`（实测 `redis-cli --no-raw GET nosuchkey` 输出 `(nil)`）。
> **排查启示**：① `OBJECT FREQ <不存在的 key>`、`MEMORY USAGE <不存在的 key>` 返回 nil 时**看到的是空行而不是报错**，别误判成"命令挂了"；② 写校验脚本时要显式区分 nil 与空串（用 `EXISTS` / `TYPE` 二次确认），不要只看输出是不是空。

**SCAN 的 MATCH 陷阱**：
```bash
SCAN 0 MATCH "user:*" COUNT 100
```
**这不会减少遍历量**！SCAN 依然要遍历**整个 keyspace**（所有桶），只是把不匹配的过滤掉。**COUNT 也不会因为有 MATCH 而自动变大**。所以在百万 key 里找特定前缀的 key，SCAN 依然昂贵——**这种情况应该用 `SCAN ... TYPE` 或直接建索引（Set/ZSet）**。

**SCAN TYPE 参数**（Redis 6.0+）：`SCAN 0 TYPE hash`，能减少返回结果，但**同样不减少遍历量**。

**实测验证**（本环境，10 个 key）：
```
DBSIZE → 10
SCAN 0 COUNT 1    → 返回 cursor=4, 1 个 key（ck）
SCAN 0 COUNT 100  → 返回 cursor=0, 全部 10 个 key
```
**证明结论**：COUNT=1 时一次只返回 1 个 key 且游标非 0（未结束）；COUNT=100 时一次返回全部且游标为 0（结束）。**COUNT 决定的是"每次扫描的桶数"**，返回数量由 key 分布决定。

### 2.8 大 key 治理方案

**排查**：
```bash
redis-cli -h 127.0.0.1 -p 6380 --memkeys      # 找最占内存的 key
redis-cli -h 127.0.0.1 -p 6380 --bigkeys      # 找元素最多的 key
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE <key>
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING <key>
redis-cli -h 127.0.0.1 -p 6380 DEBUG OBJECT <key>   # 需 enable-debug-command
```

**治理方案对比**：

| 方案 | 做法 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **UNLINK** | `UNLINK key` | **O(1)**，异步释放 | 内存释放是异步的（短时间内不降） | 删除大 key 的首选 |
| **渐进式删除** | 分批 `LTRIM`/`HDEL`/`ZREMRANGEBYRANK` | 可控内存释放速率 | 需多次往返 | 需要"边删边用"的场景 |
| **拆分** | `key:{id}:{shard}` | **治本**，每个 key 都小 | 需改代码；跨分片查询要聚合 | 长期方案 |
| **压缩** | 存 gzip+base64 | 减少内存和网络 | CPU 开销；不可直接当结构用 | 大 value |
| **换结构** | Hash 代替大 JSON | 按字段取，避免全量 | 字段多了会变 hashtable | 对象类数据 |
| **限制写入** | Lua 校验元素数 | **预防**而非治理 | 需要改造写入路径 | 新功能上线时 |

**渐进式删除的具体命令**：
```bash
# List：保留前 1000 个，删掉其余
redis-cli -h 127.0.0.1 -p 6380 LTRIM biglist 1000 -1

# Hash：分批 HDEL（先用 HSCAN 拿到 field 名）
redis-cli -h 127.0.0.1 -p 6380 HSCAN bighash 0 COUNT 500
redis-cli -h 127.0.0.1 -p 6380 HDEL bighash field1 field2 ...

# ZSet：按 rank 删
redis-cli -h 127.0.0.1 -p 6380 ZREMRANGEBYRANK bigzset 0 999

# Set：分批 SREM
redis-cli -h 127.0.0.1 -p 6380 SSCAN bigset 0 COUNT 500
```

**`lazyfree` 配置项**（让特定场景自动走异步释放）：
```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-user-del
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-user-flush
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-expire
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-eviction
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-server-del
```
> **事实口径（实测纠正，与常见资料相反）**：**Redis 7.4 的 `lazyfree-lazy-*` 五项内建默认全部是 `no`**——`lazyfree-lazy-user-del` / `lazyfree-lazy-user-flush` / `lazyfree-lazy-expire` / `lazyfree-lazy-eviction` / `lazyfree-lazy-server-del` 都是 `no`（核对依据：官方 `redis.conf` 的 6.2 / 7.0 / 7.4 分支全是 `no`）。**本实验环境实测同样是 `no`**——`scripts/local/redis-master.conf` 没有覆盖这些项，所以看到的 `no` 就是 7.4.2 的内建默认值。
> **要异步释放必须显式开**：
> ```bash
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-user-del yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-user-flush yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-expire yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-eviction yes
> ```
> （`CONFIG SET` 只对当前进程生效；要持久生效得写进 `scripts/local/redis-master.conf` 并用 `pwsh -File scripts/start-local.ps1` 重启。）
> **它解决什么问题、不开影响多大**：不设 `lazyfree-lazy-user-del yes` 时，**`DEL` 大 key 会在主线程同步释放**（量级几百毫秒到秒级，可用 `SLOWLOG GET` 抓这条 `DEL` 来量化——`DEL` 会进慢日志，`UNLINK` 不会），期间**全实例请求排队**；开了之后 `DEL` 与 `UNLINK` 一样只做 O(1) 的字典摘除，实际释放交给 **bio 后台线程**。同理 `lazyfree-lazy-expire yes` 让大 key 的过期释放不卡 `activeExpireCycle`，`lazyfree-lazy-eviction yes` 让淘汰释放不卡淘汰周期。
> **版本差异**：这几个开关 **Redis 6.0 才引入**，且各发行版 / 托管服务（ElastiCache、MemoryDB 等）给的参数模板可能预置成 `yes`——**线上以 `CONFIG GET` 实测为准，别背默认值**。

### 2.9 连接池与客户端优化

**问题**：每次请求新建 TCP 连接 + AUTH + SELECT，开销巨大。高并发下：
- **TIME_WAIT 堆积**（短连接场景）→ 端口耗尽。
- **握手开销**（TCP 3 次握手 + TLS 握手 + AUTH 往返）可能比命令本身还慢。

**连接池要点**：
1. **最大连接数**：`maxclients`（Redis 侧限制）+ 客户端池大小。**注意**：每个连接在 Redis 侧约占 20KB 内存（客户端缓冲区 + 输出缓冲），10000 连接 ≈ 200MB。
2. **`maxclients` 的实际值**：受操作系统的文件描述符限制（`ulimit -n`）。Redis 启动时会检查并**自动下调** maxclients（实测本环境：`maxclients:3168`，因为 OS 限制是 3200）。
3. **连接空闲回收**：客户端池要设置 `minIdle`/`maxIdle`，空闲连接定期回收（避免服务端已经关闭连接，客户端还拿着用 → 报错）。
4. **连接健康检查**：使用前发 `PING`，避免拿到已失效的连接。

**Redis 侧的连接相关配置**：
```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxclients
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET timeout
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET tcp-keepalive
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET client-output-buffer-limit "normal 0 0 0"
```

> **语法细节**（实测踩坑）：`CONFIG SET client-output-buffer-limit` 的整段值**必须作为一个带引号的字符串传入**。拆成 `normal 0 0 0` 四个独立参数会返回 `ERR syntax error`；写成 `"normal 0 0 0"` 才能成功。同理，`CONFIG GET` 返回的格式是 `normal 0 0 0 slave 268435456 67108864 60 pubsub 33554432 8388608 60`（三个 class 连在一起）。

**`client-output-buffer-limit`** 很重要：
- 格式：`normal <soft> <hard> <seconds>`、`replica`、`pubsub`。
- **soft/hard**：客户端输出缓冲区超过软限 → Redis 开始**异步**断开；超过硬限 → **立即断开**。
- 目的：**防止慢客户端把 Redis 的内存撑爆**（一个大 value + 一个不读的客户端 = 内存泄漏）。
- **生产建议**：给 `normal` 设置合理的硬限制（如 `0 0 0` = 不限制 是**危险**的）。

**其他客户端优化**：
| 优化 | 做法 | 收益 |
|---|---|---|
| **Pipeline** | 批量命令一次发送 | 减少 RTT，**收益最大** |
| **连接复用** | 长连接 + 连接池 | 省握手 |
| **就近访问** | 同机房/同可用区 | 减少网络延迟 |
| **避免大 value** | 拆分 | 减少传输和序列化 |
| **客户端本地缓存** | Caffeine/Guava | 减少 Redis 请求 |
| **连接超时 + 重试** | 合理设置 | 避免雪崩，但要防重试风暴 |
| **Lua 批处理** | 多条命令合一 | 减少 RTT（但注意阻塞风险） |

**重试的坑**：客户端超时后重试，如果第一次请求其实**已经成功**（只是响应没回来），就会**重复执行**。**所以写操作必须幂等**（见 05 篇）。

### 2.10 pika 与多线程模型

**背景**：Redis 的单线程模型在**极高并发 + 简单操作**（如 10 万 QPS 的 GET）场景下，单核 CPU 就打满了，无法用上多核。

**pika**（基于 Twemproxy 改造）：
- **架构**：多个工作线程（worker）+ 一个 **Coordinator**（负责协议解析、路由计算）+ 后端 Redis 存储。
- **特点**：
  - **哈希分片**：key 按哈希分布到多个后端 Redis 实例（可以是同一实例的多个 DB，或多台机器）。
  - **多线程**：N 个 worker 线程并行处理请求，**用上了多核**。
  - **存储分离**：Redis 只存数据不做计算，两者可以独立扩容。
- **代价**：
  - **多一跳网络**（客户端 → pika → Redis），延迟**增加**。
  - **不支持跨分片的原子操作**（`MGET` 多 key、`MGET` 跨 slot）——只能对**同一个分片**做批量。
  - **不支持事务/多 key 命令/发布订阅/脚本**（大部分复杂命令被禁用）。
  - **数据按哈希分布**，**没有副本机制**（Redis 侧的复制可以用，但要配置）。
  - **不能做二级缓存**（Redis 的 LRU 失效逻辑失效）。

**Redis 官方的多线程方案（Redis 7.x）**：
- **I/O 线程**（`io-threads`）：只做 socket 读写，**不做命令执行**。适合**网络密集型**（大 value 传输）场景。
- Redis 7.x 的 `io-threads` 默认是 1（即不启用额外 I/O 线程）。配置示例：
  ```
  io-threads 4
  ```
  **注意**：Redis 官方明确说明，当使用 I/O 线程时，**不要设置超过 CPU 核数的一半**。
- **Redis 8 才支持真正的多线程命令执行**（`io-threads` 扩展），7.x 没有。

**选型对比**：

| 方案 | 适用 | 代价 |
|---|---|---|
| **单实例 Redis 7.x** | 大多数场景，QPS < 10 万 | 单核瓶颈 |
| **Redis + I/O 线程** | 大 value、网络瓶颈 | 命令执行仍是单线程 |
| **pika** | 超高 QPS、简单操作、可接受多一跳 | 功能受限、无副本 |
| **Codis** | 需要分片 + 迁移工具 | 同 pika |
| **Twemproxy** | 纯粹的哈希分片缓存 | 功能更受限 |
| **Redis Cluster** | 需要分片 + 副本 + 高可用 | 客户端要支持 MOVED/ASK |

**判断口诀**：**先看瓶颈在哪**——是 CPU（命令执行）、网络（大 value）、还是内存？再选工具。

### 2.11 Redis 监控指标清单

**必备监控项**（生产环境至少要有这些）：

| 类别 | 指标 | 来源 | 报警建议 |
|---|---|---|---|
| **可用性** | `ping` 是否成功 | 客户端 | 立即报警 |
| | `master_link_status` | `INFO replication` | `down` 立即报警 |
| | `connected_slaves` | `INFO replication` | 少于预期报警 |
| **延迟** | `instantaneous_ops_per_sec` | `INFO stats` | 突增 3 倍报警 |
| | `latency_percentiles_usec` | `LATENCY HISTOGRAM` | p99 超阈值报警 |
| | 慢日志数量 | `SLOWLOG LEN` | 持续 > 0 报警 |
| **内存** | `used_memory` / `maxmemory` | `INFO memory` | > 85% 报警 |
| | `used_memory_rss` | `INFO memory` | 接近物理内存报警 |
| | `mem_fragmentation_ratio` | `INFO memory` | > 1.5 或 < 0.8 报警 |
| | `used_memory_peak` | `INFO memory` | 超 maxmemory 报警 |
| **连接** | `connected_clients` | `INFO clients` | 接近 maxclients 报警 |
| | `blocked_clients` | `INFO clients` | > 0 持续报警 |
| | `rejected_connections` | `INFO stats` | > 0 报警 |
| **数据** | `evicted_keys` | `INFO stats` | 持续增长报警 |
| | `expired_keys` | `INFO stats` | 突增报警（雪崩） |
| | `keyspace_hits/misses` | `INFO stats` | 命中率下降报警 |
| | `instantaneous_input/output_kbps` | `INFO stats` | 带宽异常 |
| **复制** | `master_repl_offset` 差值 | `INFO replication` | 延迟 > 1s 报警 |
| | `slave0:lag` | `INFO replication` | 持续增大报警 |
| **持久化** | `rdb_last_bgsave_status` | `INFO persistence` | `err` 报警 |
| | `aof_last_write_status` | `INFO persistence` | `err` 报警 |
| | `rdb_changes_since_last_save` | `INFO persistence` | 持续增大（快照没生效） |
| | `aof_rewrite_in_progress` 耗时 | `INFO persistence` | 超时报警 |
| **错误** | `errorstat_*` | `INFO errorstats` | 任何错误增长报警 |
| | `rejected_calls` | `INFO commandstats` | > 0 报警 |
| | `failed_calls` | `INFO commandstats` | > 0 报警 |
| **CPU** | `used_cpu_sys` / `used_cpu_user` | `INFO cpu` | 持续 100% 报警 |
| **fork** | `latest_fork_usec` | `INFO persistence` | > 100ms 报警 |
| | `current_cow_size` | `INFO persistence` | 大值报警 |

**标准采集命令**：
```bash
redis-cli -h 127.0.0.1 -p 6380 INFO            # 全量
redis-cli -h 127.0.0.1 -p 6380 INFO memory
redis-cli -h 127.0.0.1 -p 6380 INFO stats
redis-cli -h 127.0.0.1 -p 6380 INFO replication
redis-cli -h 127.0.0.1 -p 6380 INFO clients
redis-cli -h 127.0.0.1 -p 6380 INFO persistence
redis-cli -h 127.0.0.1 -p 6380 INFO cpu
redis-cli -h 127.0.0.1 -p 6380 INFO errorstats
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG LEN
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 10
redis-cli -h 127.0.0.1 -p 6380 LATENCY LATEST
redis-cli -h 127.0.0.1 -p 6380 LATENCY DOCTOR
```
**生产建议**：用 `redis_exporter`（Prometheus exporter）+ Grafana 看板，配好上述指标的告警规则。

## 3. 怎么用 / 边界与退化场景

### 3.1 诊断流程（排障 SOP）

```
用户反馈"Redis 慢"
   ↓
1. 看延迟整体：INFO stats → instantaneous_ops_per_sec 是否突增
   ↓
2. 看是不是真慢：LATENCY LATEST / LATENCY DOCTOR
   ├─ 有延迟尖刺 → LATENCY HISTORY <event> 定位事件类型
   │    ├─ fork 事件 → 看 BGSAVE/全量同步，内存够不够
   │    ├─ aof-fsync-always → 换 everysec，或换 SSD
   │    ├─ expire-cycle → 大量 key 同时过期 → 调整 TTL
   │    └─ command 事件 → 进第 3 步
   └─ 无尖刺 → 是"一直慢"而非"偶尔慢" → 进第 3 步
   ↓
3. 找慢命令：SLOWLOG GET 20
   ├─ 有记录 → 看命令名和参数 → 定位到具体 key
   │    └─ 用 MEMORY USAGE / OBJECT ENCODING 查这个 key 是不是 big key
   └─ 无记录 → 阈值设太高 → 调低 slowlog-log-slower-than 再观察
   ↓
4. 看命令聚合：INFO commandstats
   ├─ 某命令 calls 很高 → 是热点命令，考虑缓存/批量
   └─ rejected_calls/failed_calls > 0 → 有请求被拒，查 OOM/maxclients
   ↓
5. 看内存：INFO memory
   ├─ used_memory 接近 maxmemory → 触发淘汰 → evicted_keys 增长
   ├─ fragmentation_ratio 异常 → 碎片问题
   └─ RSS 远大于 used_memory → COW 或碎片
   ↓
6. 看连接：INFO clients
   ├─ blocked_clients > 0 → 有阻塞命令（BLPOP 大 key 等）
   └─ connected_clients 接近 maxclients → 连接池问题
```

### 3.2 各工具的能力边界（速查表）

| 工具 | 能看到 | 看不到 | 主要代价 |
|---|---|---|---|
| SLOWLOG | 单条慢命令的参数和耗时 | 低于阈值的命令、聚合趋势、未完成的卡住命令 | 极低（内存环形缓冲） |
| LATENCY DOCTOR | 延迟事件的**根因分类** | 具体是哪条命令 | 极低 |
| INFO commandstats | 所有命令的调用量和平均耗时 | 耗时的**分布**（长尾被平均掩盖） | 极低 |
| INFO memory/stats | 水位、碎片、淘汰、命中率 | key 级别信息 | 极低 |
| --bigkeys | 元素最多的 key | **内存占用最大**的 key | **遍历全 keyspace + 每 key 一条命令** |
| --memkeys | **内存占用最大**的 key | 元素的分布 | **遍历全 keyspace + MEMORY USAGE（更重）** |
| SCAN | 增量遍历 key | 单次遍历期间的修改一致性 | 低（但 COUNT 大时单次阻塞） |
| MONITOR | 所有命令的实时流 | 性能（**MONITOR 本身会严重拖慢 Redis**） | **极高，慎用** |

### 3.3 退化场景

- **慢日志被冲掉**：慢命令持续产生时，环形缓冲会覆盖旧记录。`slowlog-max-len` 太小 → 关键慢命令被冲走。
- **阈值设置的两难**：阈值太低 → 日志量大、真正的尖刺被淹没；太高 → 看不到"开始变慢"的趋势。**建议先用 1ms 观察基线，再调到基线的 3~5 倍**。
- **`--memkeys` 拖慢实例**：在千万 key 实例上跑一次可能要几分钟，期间主线程一直在处理扫描命令。
- **SCAN 的 COUNT 陷阱**：COUNT 太大阻塞主线程，太小则网络往返爆炸。
- **MONITOR 的破坏性**：`MONITOR` 会让 Redis 的命令执行速度**下降几十个百分点**，且会把**所有客户端的命令（包括密码）**打印出来。**只在测试环境短时间使用。**
- **Pipeline 的陷阱**：一次性发送太多命令（如 1 万条）→ 服务端一次性处理，**阻塞其他客户端**；且客户端要缓存全部响应，占内存。
- **Lua 脚本的阻塞**：见 2.6。
- **多线程的假象**：I/O 线程只加速网络传输，**命令执行仍是单线程**。用 I/O 线程后 CPU 依然可能打满。

## 4. 动手验证

> **环境提示**：实验环境走**本机方式**（`pwsh -File scripts/start-local.ps1` 启停），`docker compose` 只是备用路径（国内直连 Docker Hub 常超时）。
> **需要重启实例的实验**（改 `enable-debug-command`、改 `activedefrag`、换 AOF/RDB 恢复来源等）：改 `scripts/local/redis-master.conf` 后用 `pwsh -File scripts/start-local.ps1` 重新拉起。
> **路径坑**：本机 Redis 是 **msys2 构建**，命令行上的 Windows 绝对路径会被翻译成 `/cygdrive/...`（实测 `INFO server` 里 `config_file:/cygdrive/g/Sumire/sqlforge/scripts/local/redis-master.conf`），所以配置里的路径要写正斜杠形式（`G:/Sumire/sqlforge/.runtime/redis`）。

### 4.1 制造一条慢命令并用 SLOWLOG 捕获

```bash
# 构造一个大 hash（约 33MB，20 万字段）
redis-cli -h 127.0.0.1 -p 6380 DEL bigdemo
redis-cli -h 127.0.0.1 -p 6380 EVAL "for i=1,200000 do redis.call('HSET','bigdemo','f'..i,string.rep('v',100)) end return redis.call('HLEN','bigdemo')" 0
redis-cli -h 127.0.0.1 -p 6380 HLEN bigdemo
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE bigdemo

# 清空慢日志，然后执行一条注定很慢的命令
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG RESET
redis-cli -h 127.0.0.1 -p 6380 HGETALL bigdemo > /dev/null
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG LEN
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 1
```

**预期观察**：`HGETALL` 耗时在**几百毫秒**量级（20 万字段 × 100B ≈ 33MB，实测常见 200~400ms；超过 `slowlog-log-slower-than`=10000µs=10ms 就会被记录）；`SLOWLOG LEN` = 1；`SLOWLOG GET 1` 显示 `HGETALL` / `bigdemo` / 耗时约 `280898` 微秒。
**证明结论**：**单条慢命令能被精确定位到"哪条命令 + 哪个 key + 耗时多少"**。这就是慢日志的价值——commandstats 只会告诉你 `cmdstat_hgetall` 平均很慢，但**慢日志能给出具体的参数**。

### 4.2 观察 commandstats 的聚合视图

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep -E 'cmdstat_hgetall|cmdstat_get|cmdstat_set'
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET slowlog-log-slower-than
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET slowlog-max-len
```

**预期观察**：能看到每个命令的 `calls` / `usec` / `usec_per_call` / `rejected_calls` / `failed_calls`。
**证明结论**：**commandstats 提供全量聚合视角（慢日志只有超阈值的）**。两者结合：慢日志定位单条、commandstats 看趋势。注意 `usec_per_call` 是**平均值，会掩盖长尾**。

### 4.3 验证 LATENCY MONITOR 能区分"命令慢"与"系统卡"

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET latency-monitor-threshold
redis-cli -h 127.0.0.1 -p 6380 LATENCY LATEST
redis-cli -h 127.0.0.1 -p 6380 LATENCY HISTORY command
redis-cli -h 127.0.0.1 -p 6380 LATENCY DOCTOR
redis-cli -h 127.0.0.1 -p 6380 LATENCY RESET
```

**预期观察**：`LATENCY LATEST` 能列出 `command`、`fork` 等事件及各自的最大/平均延迟；`LATENCY DOCTOR` 输出人话诊断。
**证明结论**：**延迟事件是分类的**——`command` 说明是命令本身慢，`fork` 说明是 BGSAVE/全量同步卡，`aof-fsync-always` 说明是磁盘 fsync 卡。**这是根因定位的关键**，慢日志只能告诉你"某条命令慢了"，latency monitor 能告诉你"**慢的是哪一类事**"。

### 4.4 对比 --bigkeys 与 --memkeys 的结果

```bash
redis-cli -h 127.0.0.1 -p 6380 --bigkeys | tail -12
redis-cli -h 127.0.0.1 -p 6380 --memkeys | tail -12
```

**预期观察**：
```
# --bigkeys：按元素个数
Biggest   hash found "bigdemo" has 200000 fields
# --memkeys：按字节数
Biggest   hash found "bigdemo" has 33585841 bytes
```
**证明结论**：**`--bigkeys` 按"元素个数"排序，`--memkeys` 按"实际内存字节"排序**。找"最占内存的 key"要用 `--memkeys`（它用的是 `MEMORY USAGE`）。两者都要**遍历整个 keyspace**，对大实例代价很高，应在从库低峰期跑。

### 4.5 验证 UNLINK 的异步释放

```bash
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE bigdemo
redis-cli -h 127.0.0.1 -p 6380 UNLINK bigdemo
redis-cli -h 127.0.0.1 -p 6380 EXISTS bigdemo        # 0（逻辑上立即删除）
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE bigdemo   # 0
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep used_memory_human
```

**预期观察**：`UNLINK` 立即返回（不等待释放），`EXISTS` 为 0。
**证明结论**：`UNLINK` 把**实际内存释放交给 bio 后台线程**，主线程只做 O(1) 的字典摘除。对比 `DEL` 会在主线程同步释放大对象，造成数百毫秒的阻塞。

### 4.6 验证 Pipeline 与 MULTI/EXEC 的差别

```bash
# Pipeline：一次发多条（用 --pipe 或 stdin）
redis-cli -h 127.0.0.1 -p 6380 DEL p1 p2 p3
# MULTI/EXEC：同一连接内
redis-cli -h 127.0.0.1 -p 6380 MULTI
redis-cli -h 127.0.0.1 -p 6380 SET tx1 v1
redis-cli -h 127.0.0.1 -p 6380 INCR txcount
redis-cli -h 127.0.0.1 -p 6380 EXEC
redis-cli -h 127.0.0.1 -p 6380 GET tx1
```

**预期观察**：`MULTI` 后的命令返回 **`QUEUED`**（入队但不执行），`EXEC` 后一次性返回所有结果；其他客户端在此期间**看不到中间状态**。
**证明结论**：**MULTI/EXEC 提供原子性 + 隔离（中间状态不可见），Pipeline 只减少 RTT、不保证原子性**。另外注意：**Redis 事务没有回滚**——队列里某条命令运行时出错，只有它返回错误，其余照常执行。

### 4.7 验证 SCAN 的 COUNT 与游标语义

```bash
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
redis-cli -h 127.0.0.1 -p 6380 SCAN 0 COUNT 1      # 只返回少量，游标非 0
redis-cli -h 127.0.0.1 -p 6380 SCAN 0 COUNT 100    # 返回全部，游标为 0（结束）
redis-cli -h 127.0.0.1 -p 6380 SCAN 0 MATCH 'user:*' COUNT 100
```

**预期观察**：COUNT=1 时游标非 0（还没扫完），COUNT=100 时游标为 0（扫完了）。
**证明结论**：**游标是"桶迭代游标"而非偏移量**，必须把上次的游标喂给下一次；**COUNT 是每次扫描的桶数量级提示**，不保证返回数量。**MATCH 只过滤结果、不减少遍历量**——这是最常见的误解。

### 4.8 清理

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL bigdemo p1 p2 p3 tx1 txcount
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG RESET
redis-cli -h 127.0.0.1 -p 6380 LATENCY RESET
```

## 5. 面试追问链

**Q: 慢查询日志怎么用？它的局限是什么？**
A: 用法：`CONFIG SET slowlog-log-slower-than 10000`（**单位微秒**）、`slowlog-max-len 256`（环形缓冲上限）、`SLOWLOG GET n` / `LEN` / `RESET`。**Redis 7.4 的慢日志只有这两个配置项**——老资料里的 `slowlog-entry-max-len` 已经不存在了，参数截断改为编译期常量（32 个参数 / 每个 128 字节）。**局限**：① 只记录**超过阈值**的命令，低频慢命令可能看不到；② **事后记录**，看不到还在执行中的卡住命令；③ **环形缓冲会被覆盖**，慢命令持续产生时旧的被冲掉；④ 阈值是**全局**的，无法按命令类型分别设置；⑤ 不记录命令内部的子步骤耗时（一条 `HGETALL` 慢是数据多还是网络慢，日志区分不了）；⑥ 记录的耗时不包含 IO（网络往返）时间，**"客户端超时但慢日志没记录"是正常现象**。**所以必须配合 commandstats 看聚合趋势、latency monitor 看根因。**

**Q: slowlog-log-slower-than 的单位是什么？设成 10000 是 10 秒还是 10 毫秒？**
A: **单位是微秒**。`10000` 微秒 = **10 毫秒**。设成 `0` 表示记录所有命令（慎用，日志量巨大）；设成 `-1` 表示**禁用**慢日志。**这是高频陷阱**，很多人以为单位是毫秒。

**Q: `LATENCY DOCTOR` 有什么用？和 SLOWLOG 有什么区别？**
A: `LATENCY DOCTOR` 是**人话版诊断报告**，把延迟事件直方图翻译成可读结论（"我观察到 N 次 command 延迟超过 100ms"）。它监控的是**系统级事件类型**（`command`、`fork`、`aof-write`、`aof-fsync-always`、`expire-cycle`、`eviction-cycle` 等），能区分"**命令本身慢**"和"**fork 卡 / fsync 卡 / 周期删除卡**"。SLOWLOG 只告诉你"某条命令慢了 500ms"，latency monitor 告诉你"**慢的是哪一类事**"。**根因定位必须两者配合**。

**Q: INFO commandstats 的 usec_per_call 够用吗？**
A: **不够**。平均值会**掩盖长尾**：1000 次调用平均 1ms，实际可能是 999 次 0.9ms + 1 次 101ms 的毛刺。要看长尾必须用**慢日志**。commandstats 的独特价值是：① 包含**所有**命令（不只慢的）；② 暴露 `rejected_calls`（被 OOM/maxclients 拒绝）和 `failed_calls`（执行错误）——这两个字段常被忽略但极其重要；③ Redis 7.x 支持**子命令级别**统计（`cmdstat_xgroup|create`）。**结论：commandstats 看趋势和总量，慢日志看单次细节。**

**Q: `--bigkeys` 和 `--memkeys` 有什么区别？代价是什么？**
A: `--bigkeys` 按**元素个数**排序（list 长度、hash 字段数、string 字节数），`--memkeys` 按**`MEMORY USAGE` 的字节数**排序。**找"最占内存"的 key 要用 `--memkeys`**（一个只有 10 个字段但每个 1MB 的 hash，元素数不多但内存巨大，`--bigkeys` 找不到它）。**代价**：两者都**遍历整个 keyspace** 且**对每个 key 执行至少一条命令**（`--memkeys` 还要算内存，更重），大实例上要跑几十秒到几分钟，期间**主线程被占用、业务延迟上升**。**正确姿势**：在**从库**跑、**低峰期**跑、加 `-i 0.1` 降速、避开超大实例或自研分批扫描。

**Q: Pipeline 和 MULTI/EXEC 的区别是什么？什么时候用哪个？**
A: **Pipeline 是性能优化**（减少 RTT），**MULTI/EXEC 是正确性保证**（原子性 + 中间状态不可见）。关键差异：① Pipeline 的**中间状态可见**——其他客户端能读到已执行的中间结果；MULTI/EXEC 不可见。② Pipeline **没有回滚**，各命令独立报错；MULTI/EXEC 也没回滚（运行时出错只影响那一条），但**没有 `WATCH` 时执行过程不会被打断**。③ Pipeline 更轻量，适合批量读写；需要原子性用 MULTI/EXEC；需要复杂逻辑用 Lua。**注意**：用 Pipeline 发 `INCR`/`DECR` 不保证原子，中间会被其他客户端插入。

**Q: Lua 脚本是原子的吗？有什么风险？**
A: **是原子的**——Redis 执行脚本期间不执行其他命令，所有客户端看不到中间状态。**风险是阻塞**：脚本没有超时保护，脚本内**循环遍历大 key**或调用 `KEYS *` 会**阻塞整个实例**几十秒甚至几分钟。**原则**：脚本只操作 O(1) 个 key、不做大范围遍历、不调用阻塞命令；用 `EVALSHA` 减少传输；Redis 7.x 推荐用 **Functions**（支持函数库、集群路由声明、细粒度权限）替代裸 Lua。

**Q: SCAN 的 COUNT 参数怎么理解？有什么危险？**
A: COUNT 是"**每次扫描的桶数量级提示**"，不是"返回多少个 key"——实际返回数可能大于或小于 COUNT。**危险**：COUNT 太大会让**单次扫描阻塞主线程**（COUNT=100000 在百万 key 实例上可能阻塞几百毫秒）；太小则**网络往返暴增**（COUNT=1 在百万 key 上要 100 万次请求）。**正确做法**：默认 10，或按 keyspace 大小设 100~1000，并观察单次耗时。**额外陷阱**：`SCAN 0 MATCH "xxx*"` **不会减少遍历量**（照样遍历所有桶，只是过滤结果）——在海量 key 里找特定前缀，SCAN 依然昂贵，应该改用 `TYPE` 参数或**建索引**。

**Q: SCAN 会漏 key 吗？会重复返回 key 吗？**
A: **在 keyspace 稳定（遍历期间没有增删改）时，SCAN 保证每个 key 至少返回一次**。遍历期间有修改，则可能**漏或重复**——官方明确说 SCAN 只保证"稳定快照下完整遍历"。**重复是常态**（rehash 期间），**去重责任在客户端**。**结论**：SCAN 适合"遍历做统计/批量删除"，**不适合"要求精确全量"的场景**。

**Q: 为什么不能直接用 KEYS *？**
A: `KEYS *` **阻塞主线程**：一次性遍历全部 key 并把完整结果集返回，百万 key 时卡住几百毫秒到几秒，期间**所有客户端的请求全部排队**。SCAN 是**增量**的，把工作分散到多次调用，每次只占用很短的时间。**生产环境 `KEYS *` 是禁止操作**（很多运维手册第一条就写这个）。即使是 `SCAN`，也要注意 COUNT 不能设太大。

**Q: 大 key 怎么治理？为什么 UNLINK 优于 DEL？**
A: 治理方案按优先级：**拆分**（治本）> **UNLINK**（删除优化）> **渐进式删除**（分批 LTRIM/HDEL/ZREMRANGEBYRANK）> **压缩/换结构**（预防）。**UNLINK 优于 DEL**：`DEL` 在主线程**同步**释放内存（涉及成百上千次 free 调用，大对象可达数百毫秒），`UNLINK` 只做 O(1) 的字典摘除，把释放交给 **bio 后台线程**。**注意**：`UNLINK` 后 `EXISTS` 立即为 0，但**物理内存释放是异步的**，`used_memory` 短时间内不会立刻下降。

**Q: 连接池怎么配？Redis 侧要注意什么？**
A: 客户端侧：设置合理的 `maxIdle`/`minIdle`、**空闲连接回收**（否则可能拿到服务端已关闭的连接）、连接健康检查。**Redis 侧的关键配置**：
- `maxclients`：受 OS 文件描述符限制（实测本机 `ulimit -n`=3200 时 Redis 自动把 maxclients 下调到 **3168**）。每个连接占 Redis 约 20KB 内存。
- **`client-output-buffer-limit`**：**必须设限**，否则慢客户端的输出缓冲会把 Redis 内存撑爆。格式 `normal <soft> <hard> <seconds>`，超过硬限**立即断开**。生产上 `normal 0 0 0`（不限制）是危险配置。
- `timeout`：关闭空闲连接的时间。
- 客户端**重试要防雪崩**，且**写操作必须幂等**（超时重试可能重复执行）。

**Q: pika 是什么？为什么需要它？它的代价是什么？**
A: pika 是基于 Twemproxy 改造的**多线程 Redis 代理**：Coordinator 负责协议解析和路由，多个 worker 线程并行处理请求，key 按哈希分布到多个后端 Redis 实例。**解决的是 Redis 单线程的 CPU 瓶颈**（10 万 QPS 的简单 GET 就能打满单核）。**代价**：① **多一跳网络**，延迟增加；② **不支持跨分片的多 key 命令、事务、脚本、发布订阅**（大部分复杂命令被禁用）；③ **没有副本机制**；④ **Redis 侧的 LRU 失效逻辑失效**（数据分布在多个后端，淘汰不精准）。**选型**：Redis 官方在 7.x 提供 **I/O 线程**（`io-threads`）来并行化网络传输，但**命令执行仍是单线程**（Redis 8 才支持多线程命令执行）。判断顺序是：**先定位瓶颈是 CPU、网络还是内存**，再选工具。

**Q: 生产环境要监控哪些 Redis 指标？**
A: 分六类：① **可用性**——`ping`、`master_link_status`、`connected_slaves`；② **延迟**——`instantaneous_ops_per_sec`、`latency_percentiles_usec`、`SLOWLOG LEN`；③ **内存**——`used_memory/maxmemory`（>85% 报警）、`used_memory_rss`、`mem_fragmentation_ratio`（>1.5 或 <0.8 报警）、`used_memory_peak`；④ **连接**——`connected_clients`、`blocked_clients`、`rejected_connections`；⑤ **数据**——`evicted_keys`（持续增长=数据在丢）、`expired_keys`（突增=雪崩）、`keyspace_hits/misses`（命中率）；⑥ **复制与持久化**——`slave0:lag`、`rdb_last_bgsave_status`、`aof_last_write_status`、`latest_fork_usec`。实现上用 **redis_exporter + Prometheus + Grafana**。

## 6. 推导 / 手写题

### 题目 1：线上 Redis 突然变慢（延迟从 1ms 涨到 500ms），给出完整排查路径

**考察点**：诊断工具的组合使用与排查逻辑。

**解题思路**：
1. **先判断范围**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep instantaneous_ops_per_sec
   redis-cli -h 127.0.0.1 -p 6381 INFO stats | grep instantaneous_ops_per_sec   # 对比从库
   ```
   - **主库慢、从库不慢** → 问题在主库的**写路径**（持久化、复制）或是主库独有的命令（`KEYS`/`SCAN`/大 key 操作）。
   - **主从都慢** → 问题是**数据量/内存/CPU**相关（GC、碎片、大 key）。
   - **QPS 突增** → 可能是**上游流量异常**或**缓存失效导致回源暴增**（雪崩）。
2. **看延迟事件（找根因类型）**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 LATENCY LATEST
   redis-cli -h 127.0.0.1 -p 6380 LATENCY DOCTOR
   redis-cli -h 127.0.0.1 -p 6380 LATENCY HISTORY fork
   ```
   - `fork` 事件高 → **BGSAVE/全量同步导致的 COW**，查 `current_cow_size` 和 `latest_fork_usec`。
   - `aof-fsync-always` 高 → fsync 慢（磁盘问题），改 `everysec`。
   - `command` 事件高 → **命令本身慢**，进第 3 步。
   - `expire-cycle` / `eviction-cycle` 高 → 周期删除或淘汰耗时过长，查内存压力。
3. **看慢日志（定位具体命令）**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 SLOWLOG RESET     # 或直接 GET 20
   redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 20
   ```
   - 看到 `HGETALL`/`LRANGE 0 -1`/`SMEMBERS` → **大 key 全量读**，去查那个 key。
   - 看到 `KEYS`/`SCAN COUNT 100000` → 有人在扫全库。
   - 看到 `SET` 慢 → 可能是**写入被阻塞**（AOF fsync 卡住）。
4. **看内存（找压力源）**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|mem_fragmentation_ratio|maxmemory_human'
   redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'evicted_keys|expired_keys'
   ```
   - `used_memory` 接近 `maxmemory` → 触发频繁淘汰 → 淘汰本身耗时 + 缓存失效导致回源暴增（双重打击）。
   - `evicted_keys` 猛增 → 缓存装不下，**这是雪崩的根因之一**。
   - `expired_keys` 猛增 → TTL 集中到期 → 检查 TTL 是否有抖动。
   - `fragmentation_ratio > 1.5` → 碎片严重 → `activedefrag yes` 或扩容。
     > **环境约束（实测）**：`CONFIG SET activedefrag yes` 需要 Redis 编译时使用**定制的 jemalloc**。官方 Linux 发行版和官方 Docker 镜像（`redis:7.4-alpine`）都带这个定制 jemalloc，**可以开启**；而 Windows 版（`Redis-7.4.2-Windows-x64-msys2`）**不支持**，会返回：
     > `ERR CONFIG SET failed ... Active defragmentation cannot be enabled: it requires a Redis server compiled with a modified Jemalloc like the one shipped by default with the Redis source distribution`
     > 遇到这个报错说明该发行版不支持，**不是配置写错了**，只能改用其他手段（重启释放、重启换实例、或换发行版）。
5. **看连接与阻塞**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 INFO clients | grep -E 'connected_clients|blocked_clients'
   redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep rejected_connections
   ```
   - `blocked_clients > 0` → 有 `BLPOP` 等待（正常）或有命令卡住。
   - `rejected_connections > 0` → 达到 maxclients，**新连接被拒** → 上游在疯狂重连（雪崩放大）。
6. **看复制**：
   ```bash
   redis-cli -h 127.0.0.1 -p 6380 INFO replication
   ```
   - `slave0:lag` 持续增大 → 主库写压力过大或磁盘慢。
7. **最终定位后的处置**：
   - 大 key → `UNLINK` 或渐进删除 + 拆分。
   - 内存打满 → 扩容或调 maxmemory + 换策略。
   - 慢命令 → 优化调用方（加 LIMIT、用 HMGET 替代 HGETALL）。
   - 持久化卡 → 改 `everysec`、调 `auto-aof-rewrite-min-size`、把 BGSAVE 挪到低峰期。

**追问**：为什么第一步要对比主从？——因为**这是区分"数据问题"和"实例问题"的最快分界线**：主从都慢 → 数据量/内存/CPU；只有主库慢 → 写路径或主库特有操作。跳过这一步容易在错误的方向上花很久。

### 题目 2：给一个 500 万 key 的 Redis 实例设计一套大 key 排查与治理流程

**考察点**：工具选型、代价意识、治理的完整闭环。

**解题思路**：
1. **排查阶段（分片进行，不能全量硬扫）**：
   - **先用 `--memkeys -i 0.1`** 在**从库**低峰期跑一次（约 500 万 key，耗时数分钟）。
   - **同时用 `--bigkeys`** 交叉验证（元素多的和内存大的不完全重合）。
   - **抽样验证**：对 TOP 50 的 key 执行 `MEMORY USAGE <key> SAMPLES 0`（`SAMPLES 0` 表示精确统计所有嵌套字段，最精确但最慢）和 `OBJECT ENCODING`。
   - **排查"隐形大 key"**：有些 key 元素不多但 value 巨大（如 10 个字段 × 1MB），`--bigkeys` 找不到，**必须靠 `--memkeys`**。
   - **按前缀归类**：从 TOP key 的命名规律（如 `order:detail:*`）找出问题业务，直接改代码，而不是逐个删。
2. **确认阈值标准**（要和业务方对齐）：
   - 集合类：元素数 > 5000 或 `MEMORY USAGE` > 10MB。
   - String：> 10KB。
   - **以内存占用为准**（`MEMORY USAGE`），因为这是真正影响服务的。
3. **治理阶段（按类型分治）**：
   | key 类型 | 治理方案 |
   |---|---|
   | 订单详情类 Hash（字段少但 value 大） | **字段级拆分**：`order:{id}:field`；或改用 Hash 存小字段 + String 存大字段 |
   | 用户行为类 List/ZSet（元素极多） | **按时间分片**：`act:{uid}:{yyyymm}`，只查需要的月份；配合 `LTRIM`/`ZREMRANGEBYRANK` 清理老分片 |
   | 标签/去重类 Set（元素多） | **分桶**：`tag:{id}:{bucket}`，bucket = hash % 100 |
   | 大 String | **压缩**（gzip+base64）或**拆字段**；加**长度校验**在写入侧拦截 |
   | 排行榜 ZSet | **裁剪到固定长度**：`ZREMRANGEBYRANK key 0 -10001`（只留前 1 万） |
4. **删除存量（安全操作）**：
   ```bash
   # 优先 UNLINK
   redis-cli -h 127.0.0.1 -p 6380 UNLINK bigkey:xxx
   # 需要保留部分内容时用渐进式删除
   redis-cli -h 127.0.0.1 -p 6380 LTRIM biglist:xxx 1000 -1
   ```
5. **防止复发（最关键）**：
   - **写入侧加校验**：用 Lua 脚本在写入时检查元素数/长度，超限直接拒绝并告警。
   - **CI 阶段检查**：用 `redis-cli --memkeys` 接入测试环境扫描。
   - **监控告警**：`--memkeys` 的思路做成**定时巡检脚本**（分批 SCAN + MEMORY USAGE），超阈值 key 推送到告警群。
   - **规范约束**：key 设计评审时把"单 key 元素数上限"写进规范。
6. **收益量化**：治理后对比 `--memkeys` 的输出、`used_memory_human`、`evicted_keys`，说明节省了多少内存、淘汰减少了多少。

**追问**：为什么不直接在主库跑 `--memkeys`？——它会产生大量命令占用主线程，在已经紧张的生产环境上是**雪上加霜**；从库跑能保护主库（代价是从库多一份负载，选低峰期）。

### 题目 3（拔高）：手写一个 Redis 延迟监控采集脚本，说明采样与判断策略

**考察点**：监控体系的工程设计。

**解题思路**：
1. **采集项**（每 10 秒一轮）：
   ```bash
   INFO memory / stats / clients / replication / persistence / cpu
   SLOWLOG LEN
   LATENCY LATEST
   ```
2. **判断策略（阈值要基于基线，不能拍脑袋）**：
   ```python
   # 伪代码
   def check(info):
       alerts = []
       mem_ratio = info['used_memory'] / info['maxmemory']
       if mem_ratio > 0.85: alerts.append('MEMORY_HIGH')
       if info['mem_fragmentation_ratio'] > 1.5: alerts.append('FRAG_HIGH')
       if info['mem_fragmentation_ratio'] < 0.8: alerts.append('FRAG_LOW_OR_COW')
       if info['evicted_keys'] > last_evicted: alerts.append('EVICTION')
       if info['blocked_clients'] > 0: alerts.append('BLOCKED_CLIENTS')
       if info['rejected_connections'] > 0: alerts.append('REJECTED_CONN')
       if info['master_link_status'] == 'down': alerts.append('REPL_DOWN')
       if info['slave0_lag'] > 1000: alerts.append('REPL_LAG')
       if info['rdb_last_bgsave_status'] != 'ok': alerts.append('BGSAVE_FAIL')
       if info['latest_fork_usec'] > 100000: alerts.append('SLOW_FORK')
       if info['connected_clients'] > info['maxclients'] * 0.8: alerts.append('CLIENTS_HIGH')
       return alerts
   ```
3. **关键设计点**：
   - **基线自适应**：不要用固定阈值。用**历史 P99 的 2~3 倍**作为报警线（Redis 延迟的正常波动范围很宽，固定阈值会大量误报）。
   - **变化率报警**：`evicted_keys`、`expired_keys`、`rejected_connections` 要看**增量**而不是绝对值。
   - **组合告警**：`used_memory > 85%` 且 `evicted_keys` 在涨 → 高级别告警（说明已经在丢数据了）。
   - **慢日志采样上报**：SLOWLOG GET 10 只取最近的，**不要全量上报**（日志量大）。
   - **采集频率**：10 秒一次（与 Redis 的 `hz 10` 对齐）。太频繁会自己造成压力。
4. **存储与展示**：
   - 指标 → Prometheus（`redis_exporter` 已内置这些指标）+ Grafana 看板。
   - 事件 → 告警系统（钉钉/企微/PagerDuty）。
   - **慢日志样本 → 日志系统**（ELK/Loki），便于事后检索"某个 key 的慢命令历史"。
5. **关键指标体系（面试可讲的框架）**：
   ```
   可用性: ping, master_link_status, connected_slaves
   延迟:   instantaneous_ops_per_sec, latency_percentiles_usec, slowlog_len
   内存:   used_memory/maxmemory, rss, fragmentation_ratio, peak
   连接:   connected_clients, blocked_clients, rejected_connections
   数据:   evicted_keys, expired_keys, keyspace_hits/misses
   复制:   master_repl_offset, slave lag
   持久化: rdb_last_bgsave_status, aof_last_write_status, latest_fork_usec
   错误:   errorstat_*, rejected_calls, failed_calls
   CPU:    used_cpu_sys, used_cpu_user
   ```
6. **面试加分点**：讲清楚**"基线自适应"和"组合告警"**的思路——单指标阈值报警会产生大量噪音，**真正需要人介入的是"组合条件"**（如内存 90% + 淘汰在涨 + 命中率下降 = 缓存雪崩）。

**追问**：怎么区分"Redis 慢"和"网络慢"？——在客户端侧测量命令的**端到端耗时**并与 Redis 侧的 `usec`（服务端执行耗时）对比：服务端 `usec` 小但客户端耗时长 → **网络/客户端问题**；两端都大 → **Redis 内部问题**。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 慢日志单位 | "slowlog-log-slower-than 10000 表示 10 秒" | 单位是**微秒**，10000 = **10 毫秒** | |
| 慢日志覆盖 | "慢日志会永久保存" | 是**内存环形缓冲**（`slowlog-max-len`），满了**覆盖最旧的** | |
| 慢日志配置项 | "还有 `slowlog-entry-max-len` 可以配" | **7.4 只有 `slowlog-log-slower-than` + `slowlog-max-len`**；参数截断是**编译期常量** `SLOWLOG_ENTRY_MAX_ARGC=32` / `SLOWLOG_ENTRY_MAX_STRING=128`（`src/slowlog.h`） | |
| 慢日志阈值 | "设成 0 记录最慢的命令" | 0 表示**记录所有命令**（日志量巨大）；-1 才是**禁用** | |
| commandstats | "usec_per_call 能反映长尾" | **平均值掩盖长尾**，要看长尾必须用**慢日志** | |
| rejected_calls | "commandstats 只是看调用量" | `rejected_calls`/`failed_calls` **极重要**——前者是被拒（OOM/maxclients），后者是执行错误 | |
| --bigkeys vs --memkeys | "用 --bigkeys 找占内存最多的 key" | `--bigkeys` 按**元素个数**；找内存大户要用 **`--memkeys`**（`MEMORY USAGE`） | |
| --memkeys 代价 | "扫描很安全" | **遍历整个 keyspace + 每 key 一条命令**，大实例要跑几分钟，**应从库低峰 + `-i 0.1`** | |
| LATENCY DOCTOR | "它和慢日志是一回事" | 它监控**系统级事件类型**（fork/fsync/expire-cycle），用于**根因分类**；慢日志定位**具体命令** | |
| Pipeline | "Pipeline 能保证原子性" | **不能**，中间状态可见；需要原子性用 MULTI/EXEC 或 Lua | |
| MULTI/EXEC | "Redis 事务支持回滚" | **不回滚**！运行时出错只有那条命令返回错误，其余照常执行 | |
| MULTI/EXEC 隔离 | "Redis 事务有 RR 隔离级别" | 只有"执行期间不被打断"这一层，**没有隔离级别**概念 | |
| Lua 脚本 | "Lua 脚本执行很快，不用担心" | **会阻塞整个实例**（无超时保护）；脚本里遍历大 key 是灾难 | |
| SCAN COUNT | "COUNT=100 就是返回 100 个 key" | COUNT 是**扫描桶数的提示**，返回数可能大于或小于 COUNT | |
| SCAN + MATCH | "加了 MATCH 就只扫匹配的 key" | **照样遍历全部桶**，MATCH 只过滤结果，遍历量不变 | |
| SCAN 保证 | "SCAN 一定能扫到所有 key" | **keyspace 稳定时**保证完整；遍历期间有增删改会漏/重，去重责任在客户端 | |
| KEYS | "KEYS * 在生产上偶尔用一下没关系" | **禁止**，它**阻塞主线程**；百万 key 时卡几百毫秒到几秒 | |
| UNLINK | "UNLINK 后内存立刻降" | 逻辑上**立即删除**（`EXISTS`=0），但**物理释放是异步的**，内存稍后才降 | |
| 连接池 | "maxclients 配大点就行" | 受 **OS 文件描述符**限制（Redis 会自动下调），每连接占 Redis ~20KB | |
| output buffer | "客户端读得慢没关系" | 必须设 `client-output-buffer-limit`，否则慢客户端的缓冲会**撑爆 Redis 内存** | |
| pika | "pika 是 Redis 的集群方案" | 是**多线程代理**（哈希分片），**不支持多 key 命令/事务/脚本**，且**多一跳延迟** | |
| I/O 线程 | "Redis 7 的 io-threads 能并行执行命令" | **只能并行网络读写**，命令执行仍是单线程（Redis 8 才有多线程命令执行） | |
| MONITOR | "MONITOR 可以用来排查生产问题" | **严重拖慢 Redis**（降速几十个百分点）且会**打印所有客户端的命令（含密码）** | |
| lazyfree 默认值 | "Redis 7.x 默认就开了 lazyfree" | **7.x 内建默认五项全是 `no`**（本环境实测也是 `no`）→ 不显式 `CONFIG SET ... yes`，`DEL` 大 key 照样阻塞主线程；`UNLINK` 才是无条件异步 | |
| latency monitor 默认值 | "latency monitor 默认开着" | **7.4 内建默认 `latency-monitor-threshold 0` = 关闭**；本实验环境才设成 100。"LATENCY LATEST 为空"可能是**没开监控** | |
| `DEBUG OBJECT` | "直接 DEBUG OBJECT 看内存" | **默认被禁用**：要改配置文件 `enable-debug-command` + **重启**（该配置 **immutable**，`CONFIG SET` 报 `can't set immutable config`）；生产巡检用 `MEMORY USAGE` + `OBJECT ENCODING` | |
