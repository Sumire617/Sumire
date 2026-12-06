# Redis 持久化与主从复制

> 一句话本质：持久化是"用数据换时间"的主从分工（RDB 全量快照 + AOF 增量日志），复制是"把主库的写入流复制给多个副本"，两者共同解决单点故障与数据可恢复性，但都不解决"强一致"——Redis 的答案永远是"接受最终一致，用切换速度换一致性"。

## 1. 是什么

Redis 提供三种互相独立、可叠加的机制：

| 机制 | 作用 | 产物 |
|---|---|---|
| **RDB**（Redis Database） | 周期性内存快照 | 二进制 `dump.rdb` |
| **AOF**（Append Only File） | 记录每条写命令 | `appendonlydir/appendonly.aof.*` |
| **复制（Replication）** | 主从数据同步 | 主库的 replication backlog + 从库的 RDB 副本 |

三者的关系：**RDB/AOF 解决"重启后数据还在吗"，复制解决"单挂了还有谁顶上"**。Sentinel/Cluster 则建立在复制之上，解决"挂了谁来切换"。

Redis 7.4 的 AOF 是 **multi-part AOF**（Redis 7.0 引入），文件放在 `appenddirname` 指定的子目录里，文件名前缀由 `appendfilename` 决定：

```
appendonlydir/                       ← appenddirname（默认 appendonlydir，相对 dir）
├── appendonly.aof.manifest          ← appendfilename + ".manifest"
├── appendonly.aof.1.base.rdb        ← appendfilename + ".<seq>.base.rdb"
└── appendonly.aof.1.incr.aof        ← appendfilename + ".<seq>.incr.aof"
```

- **`appendfilename` 是"文件名前缀"而不是完整文件名**：`appendonly.aof` 只是前缀，Redis 自己再拼 `.<seq>.base.rdb` / `.<seq>.incr.aof` / `.manifest`。
- **`appenddirname` 是"存放目录名"**（相对 `dir` 配置项）：Redis 7.0 起 AOF 文件统一收进这个子目录，不再和 `dump.rdb` 混在 `dir` 根目录。

**本实验环境实测**（`.runtime/redis/appendonlydir/`），manifest 内容是：

```
file appendonly.aof.1.base.rdb seq 1 type b     ← type b = base 文件
file appendonly.aof.1.incr.aof seq 1 type i     ← type i = incremental 文件
```

`appendonly.aof.1.base.rdb` 的文件头是 `REDIS0012` + RDB opcode → 证实 `aof-use-rdb-preamble yes` 时 **base 就是 RDB 格式**；`appendonly.aof.1.incr.aof` 是 RESP 格式的命令流。

旧版本（7.0 之前）只有单个 `appendonly.aof`，重写时需要生成临时文件再 rename；7.0 后把 base 和 incr 拆开，**重写只替换 base、incr 继续追加**，并用 manifest 记录"按什么顺序加载哪几段"。

## 2. 为什么这么设计（不这样会出什么问题）

### 2.1 RDB：全量快照的取舍

**原理**：BGSAVE 时 fork 子进程，子进程遍历内存数据集，把 key-value 序列化成一个**紧凑的二进制格式**写入 `dump.rdb`；主进程继续服务，通过管道把增量写入传给子进程（COW，Copy-On-Write）。

**为什么是二进制而不是命令文本**：
- 命令文本（AOF）可读、可 `redis-check-aof` 修复，但体积大（`SET a 1` 也要十几字节）。
- RDB 二进制只存**最终值**，不存过程。1 万次 `INCR counter` 在 AOF 里是 10 条命令，RDB 里只有 1 个整数。

**优缺点对比**：

| 维度 | RDB | AOF |
|---|---|---|
| 数据完整性 | 可能丢失最后一次快照后的数据（默认 `save 3600 1` → 最坏丢 1 小时） | `everysec` 最坏丢 1 秒；`always` 不丢 |
| 文件体积 | 小（压缩后的最终状态） | 大（命令流） |
| 恢复速度 | **快**（直接加载二进制，百万级 key 几秒） | 慢（逐条重放命令，可能几十分钟） |
| 写入代价 | 写时复制，**fork 期间内存翻倍**（大实例可能直接 OOM） | 追加写，延迟极低（但有 fsync 抖动） |
| 可读性/可修复性 | 二进制，损坏难修 | 文本，可用 `redis-check-aof --fix` 修复 |
| 适用场景 | 全量备份、迁移、作为 AOF preamble 的 base | 故障恢复、数据不丢 |

**fork 的隐患**：BGSAVE 需要 fork 子进程，Linux 下 fork 瞬间会**复制整个页表**，大内存实例上 fork 可能耗时几百毫秒到数秒，期间主进程**写时复制（COW）**——每写一个被修改的内存页就多复制一份。写入越频繁，COW 额外内存越大。`rdb_last_cow_size` 指标就是观察这个的。

**save 策略**：`save <秒> <变更次数>`，多个条件是**或**关系，满足任一即触发。默认：
```
save 3600 1      # 3600 秒内至少 1 次变更
save 300 100     # 300 秒内至少 100 次变更
save 60 10000    # 60 秒内至少 10000 次变更
```
这些是**兜底**，不是精确保证。真实触发点还受 `rdb_changes_since_last_save` 和 serverCron（默认 10Hz）影响，所以最坏可能延迟到 ~1.1 个周期。生产上更推荐**用 cron 或 systemd timer 定期执行 BGSAVE**，而不是依赖 save 配置——因为 `save` 的行为不可控，且 fork 时机无法避开业务高峰。

### 2.2 AOF：三种 fsync

**原理**：AOF 把每条**写命令**以 RESP 协议追加到文件末尾。命令而不是结果是关键——AOF 是**重放式**的，重启时读 AOF 并逐条执行，天然具备幂等性和可读性。

**三种 fsync 策略**：

| 策略 | 配置 | 每次写入 fsync 次数 | 最坏丢数据 | 性能 |
|---|---|---|---|---|
| always | `appendfsync always` | 每条 | **0** | 最差，fsync 延迟直接叠加到每次写 |
| everysec | `appendfsync everysec` | **每秒 1 次**（后台线程 fsync） | **1 秒** | 推荐默认 |
| no | `appendfsync no` | 交给 OS | 最多 30 秒（内核 dirty page 刷盘周期） | 最好 |

**everysec 的实现细节**：Redis 不会在主线程里 fsync。流程是：主线程把命令写入 AOF 缓冲区 → `serverCron`（或 AOF 写事件）检测到"距上次 fsync 超过 1 秒" → **由后台线程 fsync**，fsync 期间主线程继续写缓冲区。所以 everysec 的延迟抖动在**后台**，不在请求路径上。

**no 的真实风险**：很多人以为 no 就是"不 fsync"，实际上是指**不由 Redis 调 fsync**，而是让内核在 dirty page 达到阈值或 30 秒定时器时刷盘。所以丢失窗口取决于 OS，通常是 0~30 秒，不可控。

**aof-use-rdb-preamble（混合持久化）**：Redis 4.0 引入，默认 `yes`（7.4 内建默认仍是 `yes`）。
- 开启：BGREWRITEAOF 时，先把数据集写成 **RDB 格式的 base 文件**，再把重写期间的新命令以 AOF 格式追加到 incr 文件。
- 关闭：全部用命令文本格式。
- **收益**：重写后的文件体积接近 RDB（远小于纯 AOF），而恢复速度仍然快（先加载 base 的 RDB，再重放 incr 的少量命令）。
- **前提（7.x 已改）**：**Redis 7.x 的 multi-part AOF 在启动时就会建好 base 文件**（内容是当时数据集的快照），之后的新写入进 incr 文件；`BGREWRITEAOF` 只是"用新快照替换 base + 开更大的 incr 序列"。**所以"开了 AOF 但没重写过 ⇒ AOF 是纯命令文本"在 7.x 不成立**（这条规律属于 ≤6.x 的单文件 AOF）。
  > 本实验环境实测：`aof_rewrites:0`、`aof_last_rewrite_time_sec:-1`（本次运行从未触发过重写），但 `aof_base_size:88`，磁盘上确实存在 `appendonly.aof.1.base.rdb`（88 字节，文件头 `REDIS0012`）。**判断"是不是混合格式"要看 base 文件是不是 RDB 格式，而不是看有没有重写过。**

### 2.3 AOF 重写：为什么要重写

AOF 是**只追加**的：执行 1 万次 `INCR counter` 会在文件里写 1 万条命令；即使最终数据只有一个整数，AOF 也可能几十 MB。**AOF 文件会无限增长**，且恢复时逐条重放极慢。

**AOF 重写（BGREWRITEAOF）**：不是"压缩命令"，而是**用当前数据集重新生成一份能重建现状的最小命令集**。实现上不是逻辑分析命令，而是像 BGSAVE 一样 fork 子进程，遍历内存数据集，**直接以 AOF 格式写出每个 key 的当前值**（如 `SET key value`），并**重置 AOF 缓冲区**让新命令进新的 incr 文件。

**关键点**：
- 重写是**后台**的（BGREWRITEAOF），fork 同样有 COW 风险。
- 重写期间的新写入进 incr 文件，不会丢。
- 触发方式：命令行手动 `BGREWRITEAOF`，或 `auto-aof-rewrite-percentage`（默认 100）+ `auto-aof-rewrite-min-size`（默认 64MB）自动触发。

### 2.4 重启后的数据恢复流程

Redis 启动时的加载顺序（`loadDataFromDisk`）：

```
1. 若 aof_enabled 且 AOF 文件存在 → 加载 AOF（先 base RDB，再重放 incr 命令）
   └─ 失败：用 redis-check-aof --fix 修复；无法修复则退出
2. 否则若 RDB 文件存在 → 加载 dump.rdb
   └─ 失败：退出（rdbchecksum yes 时校验 checksum）
3. 都不存在 → 以空数据集启动
```

**7.x 的加载是"读 manifest → 按清单顺序逐段加载"**：
- 先读 `appendonly.aof.manifest`，取出 `type b` 的 base 段和 `type i` 的 incr 段；
- base 段按 RDB（或 AOF 文本）加载，再按 `seq` 顺序重放 incr 段；
- 校验以 manifest 里的文件名为准 → **手工删掉某个 incr 段会导致加载失败**（manifest 指向的文件不存在），不要手动动 `appendonlydir/` 里的文件。

**`redis-check-aof` 的用法**（Redis 7.4 本机实测 `--help` 输出）：

```
Usage: redis-check-aof [--fix|--truncate-to-timestamp $timestamp] <file.manifest|file.aof>
```

即**直接把 manifest 文件传给它**，它会逐段校验 base + incr。`--fix` 用于修被截断的 incr 段（RESP 命令流）；base 段是 RDB 格式快照，校验要用 `redis-check-rdb`，损坏只能重建。

**关键结论**：**AOF 存在时优先加载 AOF，RDB 被忽略**。所以：
- 想要"用哪个恢复"必须**关掉另一个**（`CONFIG SET appendonly no` 后重启才会真正生效）。
- 只删 `dump.rdb` 不影响 AOF 恢复；只删 AOF 目录会**降级**到 RDB 恢复（数据可能少一个快照周期的量）。
- 加载 AOF 时是**单线程**顺序重放，期间 Redis **不响应任何请求**（`loading:1`）。大实例要预留足够的启动时间。

### 2.5 复制：全量与增量

**核心概念**：
- **复制 ID（replication ID）**：每个主库有 40 字节的 `master_replid`，标记"我是哪一代主库"。
- **复制偏移量（offset）**：字节流位置。主库记 `master_repl_offset`，从库记 `slave_repl_offset`。
- **replication backlog**：主库维护的**环形缓冲区**，保存最近 N 字节的复制流，默认 1MB（`repl-backlog-size`）。

**增量同步（部分重同步，PSYNC）**：从库断线重连时，带上自己的 `replid` 和 `offset` 请求续传。如果主库的 backlog 里**仍然包含该 offset 之后的数据**且 `replid` 匹配，主库就只发增量（`+CONTINUE`）。

**全量同步（部分重同步失败）**：条件是——① backlog 已被覆盖（offset 太老）；② replid 不匹配（主库重启过或做过故障转移）；③ 从库第一次连接。此时主库 fork 子进程生成 RDB 并发送（`+FULLRESYNC`），从库清空旧数据后加载。

**无盘复制（repl-diskless-sync）**：默认 `yes`。主库**不把 RDB 写到磁盘**，而是直接通过 socket 流式发给从库。
- 优点：省磁盘 IO、避免 RDB 文件占满磁盘、主库重启后不必等 fork 完成。
- 缺点：主库要**同时服务多个从库的 fork+流式发送**，网络带宽成为瓶颈；中途断连需重来。
- `repl-diskless-sync-delay 0` 表示一旦有从库连入立即执行。

**为什么要有 backlog**：它把"断线重连"从 O(全量数据) 降为 O(增量数据)。没有 backlog 的代价是主库必须把全量数据保留到所有从库都连上——而 Redis 的复制是**异步**的，主库不会为单个从库保存历史，所以 backlog 是异步复制能快速恢复的必要设施。

**主从数据一致性风险（重点）**：

| 风险 | 说明 | 缓解 |
|---|---|---|
| **异步复制丢数据** | 主库写完并 ACK 客户端后才写 backlog，从库可能还没拿到就宕机 → 这批数据丢失 | `min-replicas-to-write` + `min-replicas-max-lag` |
| **主库宕机丢最后几毫秒** | 主库内存数据未同步到从库 | 同上，或接受 RPO>0 |
| **写操作读到旧数据** | 读从库时，主库已更新而从库未同步 | **读写分离必须容忍读旧**，或用 `WAIT` 强制等待 |
| **主从切换丢数据** | 故障转移后新主库数据可能少于旧主库 | 配合 Sentinel 的 quorum 选择最"新"的从库 |
| **级联复制延迟放大** | A→B→C，C 的延迟是 A+B 之和 | 控制级联层数，或用多从直连主库 |

**WAIT 命令**：`WAIT numreplicas timeout` 阻塞等待 N 个从库确认已同步到当前写偏移量。它**不保证数据被持久化**（从库可能还没 fsync 就 ACK），只是确认"已经在复制流里"。这是"读己之写"场景的最简单解法。

### 2.6 Sentinel：职责与故障转移

Sentinel 是**独立进程**（不是 Redis 集群模式），职责四个：

1. **监控**：周期性 PING 主从，判定主观下线（`down-after-milliseconds`，默认 30s）和客观下线（`sentinel down-after-milliseconds quorum` 个 Sentinel 同意）。
2. **通知**：主库下线时通过 Pub/Sub 通知客户端新的主库地址。
3. **自动故障转移**：选新主 → 让新主执行 `SLAVEOF NO ONE` → 让其他从库改指向新主 → 客户端重连。
4. **配置提供**：客户端订阅 Sentinel 获取当前主库地址（服务发现）。

**故障转移流程**：
```
Sentinel 发现主库主观下线 (SDOWN)
  ↓ 询问其他 Sentinel，达到 quorum → 客观下线 (ODOWN)
  ↓ 从从库中挑选新主（过滤掉断连的，优先副本数据新的、id 小的）
  ↓ 向新主发 SLAVEOF NO ONE（等待一个 epoch 防止竞争）
  ↓ 让其余从库 REPLICAOF 新主
  ↓ 更新配置，重写主库自己的配置（rewriteConfig）
  ↓ 通知客户端 + 广播切换事件
```

**Sentinel 不能保证数据不丢**：故障转移选新主时，旧主还没来得及同步的数据会丢失。Sentinel 保证的是**可用性**（自动恢复），不是**一致性**。

**为什么需要 quorum**：多个 Sentinel 独立判定，quorum 防止网络分区时"多数派"和"少数派"同时提升新主造成脑裂（split-brain）。Sentinel 数量一般取 3 或 5（奇数）。

### 2.7 Cluster：槽位分配与 MOVED/ASK

**槽位（slot）机制**：Redis Cluster 把 keyspace 固定分成 **16384 个槽**（`CLUSTER SLOTS`/`CLUSTER COUNTKEYSINSLOT`）。每个主节点负责一部分槽。

**key → slot 的计算**：`CRC16(key) % 16384`。如果 key 包含 `{}`（hash tag），**只对 `{}` 内的部分计算**：`user:{1001}:profile` 和 `user:{1001}:orders` 会落到同一个槽——这是让多 key 操作能在一个节点上原子执行的关键机制。

**两种重定向**：

| 错误 | 含义 | 客户端行为 |
|---|---|---|
| **MOVED** | 这个槽**永久**归属另一个节点 | 更新本地槽位缓存，**永久**重定向到新节点 |
| **ASK** | 这个槽正在**迁移**中，本次请求临时到另一节点 | 只重定向这一次，**不更新**缓存；且必须带 `ASKING` 命令 |

**MOVED vs ASK 的区别是高频考点**：
- MOVED = "你的路由表过期了，以后都去新家"（永久）。
- ASK = "这个槽正在搬家，这次先凑合去那边拿"（临时，一次性）。
- 客户端处理 ASK 时必须先发 `ASKING` 命令再发原命令，否则新节点会拒绝（因为它认为该槽不属于自己）。

**槽迁移期间的一致性保证**：迁移用 `MIGRATE` 命令逐个 key 搬运，源节点在 key 被搬走前会标记为 `ASKING`/删除；客户端在迁移窗口内可能拿到 ASK 重定向，从而**读到旧值或新值都可能**——这是设计上的取舍，Cluster 保证的是**每个 key 的原子性**（不会出现半个 value），而非**跨 key 的线性一致性**。

## 3. 怎么用 / 边界与退化场景

### 3.1 配置速查

```bash
# RDB
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET save
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET dbfilename
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET rdbcompression
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET rdbchecksum

# AOF
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendonly
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendfsync
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET aof-use-rdb-preamble
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET auto-aof-rewrite-percentage
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET auto-aof-rewrite-min-size

# 复制
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET repl-backlog-size
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET repl-diskless-sync
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET min-replicas-to-write
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET min-replicas-max-lag
```

### 3.2 关键配置取舍表

| 配置 | Redis 7.4 内建默认 | 本实验环境实测 | 生产建议 | 不这么配的后果 |
|---|---|---|---|---|
| `appendfsync` | everysec | everysec | 金融/订单类用 `always`；一般业务用 `everysec` | `no` 可能丢 30 秒数据 |
| `appendonly` | **no** | **yes** | 纯缓存场景可 `no` | 纯缓存开 AOF 是纯浪费 |
| `aof-use-rdb-preamble` | yes | yes | 保持 yes | 关掉后 AOF 体积暴涨、恢复变慢 |
| `appendfilename` / `appenddirname` | `appendonly.aof` / `appendonlydir` | 同 | 一般不改 | 改了 Redis 就找不到已有 AOF 目录 |
| `auto-aof-rewrite-min-size` | 64mb | 64mb | 按实例大小调 | 太小 → 频繁重写 → 频繁 fork |
| `auto-aof-rewrite-percentage` | 100 | 100 | 按实例大小调 | 太小 → 频繁重写 → 频繁 fork |
| `save` | `3600 1` / `300 100` / `60 10000` | 同 | 生产建议改用外部定时 BGSAVE | `save` 触发时机不可控，会撞高峰 |
| `repl-backlog-size` | 1mb | 1mb | 主从网络抖动多则调大到 64mb~1gb | backlog 太小 → 从库重连频繁走全量同步 |
| `repl-diskless-sync` | yes | yes | 保持 yes | 磁盘 IO 压力大时用 no 更稳 |
| `repl-diskless-sync-delay` | **5**（秒） | **0**（副本连入即同步） | 副本多时可调大，让副本先聚齐再一次性全量 | 保持 0 则每个副本连入都单独触发一次全量同步 |
| `min-replicas-to-write` | 0 | 0 | 设为 1（配合 `min-replicas-max-lag` 10） | 不设则主库孤零零写，故障时丢数据无人察觉 |
| `min-replicas-max-lag` | 0 | 0 | 10 | 不设则从库长时间断连主库仍在写 |

### 3.3 退化场景

- **AOF 重写风暴**：`auto-aof-rewrite-percentage 100` 意味着 AOF 每翻倍一次就触发重写。若业务持续高频写，重写跟不上 → `aof_rewrites_consecutive_failures` 递增、AOF 持续增长。解法：调大 `auto-aof-rewrite-min-size`。
- **fork 失败**：内存接近机器上限时 fork 会失败（`Can't allocate memory`），BGSAVE/BGREWRITEAOF 失败。解法：给 Redis 留出至少 **50% 的内存余量**（因为 COW 会翻倍）。
- **全量同步风暴**：多个从库同时断连重连 → 主库要 fork 多次 + 发多次全量数据 → 主库 CPU/网络/内存三重压力。解法：增大 backlog、调大 `repl-timeout`、限制同时全量同步的副本数（`repl-diskless-sync-delay`）。
- **AOF 恢复极慢**：几千万条命令的 AOF 恢复可能几十分钟，期间服务不可用。解法：保持 `aof-use-rdb-preamble yes`。
- **主从延迟（lag）**：从库读不到最新数据。排查：`INFO replication` 的 `slave0:lag`，或 `INFO commandstats` 看从库的 `usec_per_call`。

## 4. 动手验证

> **环境提示**：本实验环境走**本机方式**（`pwsh -File scripts/start-local.ps1` 启停），`docker compose` 仅作备用（国内直连 Docker Hub 常超时）。
> **需要重启实例的实验**（验证"重启后从 AOF / RDB 恢复"）：改 `scripts/local/redis-master.conf` 后用 `pwsh -File scripts/start-local.ps1` 重新拉起，别手敲 `redis-server`。
> **路径坑**：本机是 **msys2 构建**的 Redis，命令行上的 Windows 绝对路径会被翻译成 `/cygdrive/...`（实测 `INFO server` 里 `config_file:/cygdrive/g/Sumire/sqlforge/scripts/local/redis-master.conf`），所以配置里写路径要用正斜杠（`G:/Sumire/sqlforge/.runtime/redis`），别写 `C:\...`。

### 4.1 对比 RDB 与 AOF 的体积与恢复依据

```bash
redis-cli -h 127.0.0.1 -p 6380 FLUSHALL
redis-cli -h 127.0.0.1 -p 6380 SET k1 v1
redis-cli -h 127.0.0.1 -p 6380 BGSAVE
sleep 1
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'rdb_last_bgsave_status|rdb_last_save_time|rdb_changes_since_last_save'
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendfsync
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_enabled|aof_base_size|aof_current_size|aof_last_write_status'
```
> ⚠️ `FLUSHALL` 会清空整个实例（含别的练习残留）。本实验环境是共享实例，**收尾请用 `DEL` 精确删除自己的 key**；确实需要清库时先确认没有别的实验在跑。

**预期观察**：`rdb_last_bgsave_status:ok`，`aof_enabled:1`，`aof_current_size` 随写入增长。
**证明结论**：RDB 与 AOF 是**两套独立机制**，都开启时 AOF 负责恢复、RDB 负责快照备份——`rdb_changes_since_last_save` 归零说明快照已落盘。
> **别用 `aof_base_size` 判断"有没有重写过"**：Redis 7.x 的 multi-part AOF 在**启动时就建好了 base 文件**，所以 `aof_base_size` 从一开始就是非 0（本环境实测 `aof_base_size:88`、`aof_rewrites:0`）。判断"是不是混合格式"要看 base 文件是不是 RDB 格式（文件头 `REDIS00xx`），而不是看重写计数。

### 4.2 观察 AOF 重写如何把命令流压成"最小状态"

```bash
# 造 200000 条写命令，体会 AOF 的膨胀
redis-cli -h 127.0.0.1 -p 6380 DEL counter
redis-cli -h 127.0.0.1 -p 6380 EVAL "for i=1,200000 do redis.call('SET','counter',i) end return 1" 0
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep aof_current_size
redis-cli -h 127.0.0.1 -p 6380 BGREWRITEAOF
sleep 2
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_current_size|aof_base_size|aof_rewrites|aof_last_bgrewrite_status'
```

**预期观察**：重写前 `aof_current_size` 很大（几十 MB 量级），重写后 `aof_base_size` 和 `aof_current_size` 变成**几百字节**量级，`aof_rewrites:1`，`aof_last_bgrewrite_status:ok`；磁盘上多出一个 `appendonly.aof.2.base.rdb`（新的 base 段），旧的 base 段被 manifest 摘掉。
**证明结论**：AOF 重写**不是压缩命令**，而是"按当前内存状态重新生成一份最小重建集"；20 万次写最后只剩 1 条 `SET counter 200000`。**重写后 base 段是 RDB 二进制**（`aof-use-rdb-preamble yes`），只有 incr 段是 RESP 文本。

### 4.3 验证副本的实时同步与 offset 推进

```bash
redis-cli -h 127.0.0.1 -p 6380 SET sync_test hello
redis-cli -h 127.0.0.1 -p 6381 GET sync_test
redis-cli -h 127.0.0.1 -p 6380 INFO replication | grep -E 'role|connected_slaves|slave0|master_repl_offset|repl_backlog_histlen'
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E 'role|master_link_status|slave_repl_offset'
```

**预期观察**：从库 `GET sync_test` 返回 "hello"；主库 `slave0:...state=online,offset=...`，从库 `slave_repl_offset` 紧跟主库 `master_repl_offset`。
**证明结论**：复制是**异步**的但默认秒级内同步；`offset` 是判断"是否需要全量同步"的唯一依据。

### 4.4 验证"断线重连走增量"与"replid 变化触发全量"

```bash
# 断开复制，积压增量，再重连
redis-cli -h 127.0.0.1 -p 6381 REPLICAOF NO ONE
redis-cli -h 127.0.0.1 -p 6380 SET d1 v1
redis-cli -h 127.0.0.1 -p 6380 SET d2 v2
redis-cli -h 127.0.0.1 -p 6381 REPLICAOF 127.0.0.1 6380
sleep 2
redis-cli -h 127.0.0.1 -p 6381 GET d1
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E 'master_link_status|slave_repl_offset'
```

**预期观察**：重连后从库**拿到了 d1、d2**，`master_link_status:up`。
**证明结论**：backlog 里还有数据 → 走**部分重同步**（增量），从库不清空数据。若把 backlog 调小（`CONFIG SET repl-backlog-size 1024`）并制造大量写入后再重连，就会触发**全量同步**（从库数据被清空重建）。

### 4.5 观察主从角色切换（故障转移的雏形）

```bash
redis-cli -h 127.0.0.1 -p 6381 REPLICAOF NO ONE
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep '^role'      # role:master
redis-cli -h 127.0.0.1 -p 6381 REPLICAOF 127.0.0.1 6380
sleep 2
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E '^role|master_link_status'
```

**预期观察**：临时提升后 `role:master`（可写），再 `REPLICAOF` 回去后 `role:slave`、`master_link_status:up`。
**证明结论**：`REPLICAOF NO ONE` 就是 Sentinel 故障转移中"提升新主"的那一步；同时 `slave_read_only:1`（7.x 从库默认只读）说明从库不能写。

### 4.6 用 WAIT 观察"至少 N 个副本已同步"

```bash
redis-cli -h 127.0.0.1 -p 6380 SET w1 v1
redis-cli -h 127.0.0.1 -p 6380 WAIT 1 1000
```

**预期观察**：返回 `1`（表示 1 个副本已确认同步）。
**证明结论**：`WAIT` 把"异步复制"变成"可等待的同步点"，是实现读写一致性的最简手段；返回 0 说明超时内没等到。

### 4.7 集群命令在本实验环境的可用性（预期报错，非故障）

```bash
redis-cli -h 127.0.0.1 -p 6380 CLUSTER INFO
redis-cli -h 127.0.0.1 -p 6380 CLUSTER SLOTS
redis-cli -h 127.0.0.1 -p 6380 CLUSTER KEYSLOT user:1001
```

**预期观察**：三条命令全部返回 `ERR This instance has cluster support disabled`。
**证明结论**：本实验环境是**单机主从部署**（`redis_mode:standalone`），**没有开启 cluster 模式**（需要在 redis.conf 里加 `cluster-enabled yes`，并用 `redis-cli --cluster create` 建集群）。所以 `MOVED`/`ASK` 重定向**无法在 6380/6381 上直接复现**——要动手验证 Cluster，需要另外起 3~6 个实例。**这属于环境预期，不是配置错误。**

> 判断当前实例是否支持集群：`INFO server` 里的 `redis_mode` 字段，`standalone` = 单机（无集群），`cluster` = 集群模式。

### 4.8 清理

```bash
redis-cli -h 127.0.0.1 -p 6380 FLUSHALL
redis-cli -h 127.0.0.1 -p 6381 FLUSHALL
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET repl-backlog-size 1048576
```

## 5. 面试追问链

**Q: RDB 和 AOF 到底选哪个？能不能两个都开？**
A: 两者解决的维度不同，**可以同时开且生产上应该同时开**。RDB 是"时间点快照"，负责**冷备/迁移/灾难恢复**（恢复到某个历史时刻）；AOF 是"操作日志"，负责**精细的故障恢复**（最多丢 1 秒）。同时开的成本是磁盘占用翻倍 + 两次 fork。纯缓存场景可以两个都关（`save ""` + `appendonly no`），这是最省资源的做法。

**Q: appendfsync always/everysec/no 到底怎么选？**
A: 看**能接受多少数据丢失**和**能接受多少写延迟**。`always` 每写一次都 fsync，p99 延迟直接被磁盘 IO 决定（NVMe 上约 0.5~2ms，机械盘上可能几十 ms），高 QPS 下会成为瓶颈。`everysec` 把 fsync 挪到后台线程，主线程只管写内存，延迟稳定，每秒最多丢 1 秒。`no` 由内核刷盘，窗口不可控（0~30s）。**绝大多数业务选 everysec**。

**Q: aof-use-rdb-preamble 到底解决了什么问题？**
A: 解决"AOF 文件太大"和"恢复太慢"的矛盾。纯 AOF 是命令流，1 万次 INCR 会写 1 万条命令；纯 RDB 是二进制但**无法增量追加**（每次快照要全量写盘）。混合持久化用 RDB 格式存 base、RESP 格式存 incr：base 文件小（只存最终值）、incr 文件小（只有重写后的新命令），且恢复时先秒级加载 base 再重放少量 incr，兼顾了体积和速度。**注意前提是开了 AOF 且触发过重写**，否则没有 base。

**Q: 为什么 AOF 要重写？重写和 RDB 快照有什么区别？**
A: AOF 只追加不删除，会无限增长；重写产出的是"当前数据集的最小重建集"。两者**都是 fork 子进程遍历内存**，所以都有 COW 风险；重写期间的新写入进 incr 文件，不丢。区别在**产物格式与加载方式**：
- `BGSAVE` → `dump.rdb`，**纯 RDB 二进制**，重启时整体加载；
- `BGREWRITEAOF` → **Redis 7.x 是 multi-part**：base 段在 `aof-use-rdb-preamble yes`（默认）时**也是 RDB 二进制**（`appendonly.aof.N.base.rdb`），incr 段才是 RESP 命令文本（每条命令代表一个 key 的最终值，不是历史操作）；≤6.x 的单文件 AOF 才是"整体一份 RESP 文本"。
- **结论**：在 7.x 里，"RDB 快照"与"AOF 重写"的差别主要是"**落在哪、怎么被加载**"，而不是"一个是二进制、一个是文本"——混合持久化正是让 AOF 同时拿到 RDB 的小体积和文本流的可恢复性。

**Q: 重启时如果 RDB 和 AOF 都在，加载哪个？**
A: **优先 AOF**。`loadDataFromDisk` 里先判断 `server.aof_state != AOF_OFF && aofFileExists()`，有 AOF 就加载 AOF，RDB 直接被忽略。所以想验证"从 RDB 恢复"必须先 `CONFIG SET appendonly no` 并重启（或把 AOF 目录移走），否则你测到的永远是 AOF 的结果——这是很多人实验做不出预期效果的原因。

**Q: 主从复制是同步还是异步？为什么 Redis 选异步？**
A: **异步**。主库写完就返回客户端，不等从库。选异步是因为同步复制会让延迟 = 最慢从库的延迟，且从库故障会阻塞主库写入，可用性太差。代价是**主库宕机会丢最后一段数据**。Redis 用 `min-replicas-to-write` + `min-replicas-max-lag` 来兜底：没有"足够健康"的从库时直接拒绝写入（`NOREPLICAS` 错误），把"静默丢数据"变成"显式写失败"。

**Q: replication backlog 是干什么的？为什么不能靠主库保留历史数据？**
A: backlog 是主库上的**环形缓冲区**，保存最近 N 字节的复制流。从库重连时带着自己的 offset 请求 `PSYNC`，若 offset 还在 backlog 内，主库发 `+CONTINUE` 只补差额；否则发 `+FULLRESYNC` 全量传。不能靠"主库为每个从库保留历史"是因为从库数量动态、主库内存有限、且 Redis 复制本来就是流式的。backlog 大小决定了**从库能断多久还走增量**：`repl-backlog-size` / 写入速率 = 容忍的最长断连时间。

**Q: 无盘复制（diskless）是什么？有什么风险？**
A: 主库 fork 后**不写 RDB 文件**，直接把内存数据集通过 socket 流式发给从库。好处是省磁盘 IO、避免磁盘写满、主库重启时不用等快照完成。风险是：**主库要同时 fork 并维持多个流**，CPU 和网络带宽吃紧；从库网络抖动导致流中断就要重来；主库在流式发送期间内存翻倍（COW）。

**Q: 主从切换（Sentinel）能保证数据不丢吗？**
A: **不能**。Sentinel 保证的是**可用性**：自动发现故障、自动选新主、自动改配置、通知客户端。它不保证一致性——旧主在故障前最后几毫秒的写入，可能还没进复制流，新主上就没有。Sentinel 只保证**至少一个 Sentinel 确认旧主不可达**（quorum）后才会切换，所以旧主其实可能还活着（网络分区），此时旧主继续接受写入会造成**双写脑裂**。缓解手段是给旧主加 `min-replicas-to-write`（它自己发现没副本了就拒绝写）。

**Q: MOVED 和 ASK 有什么区别？为什么需要两种？**
A: MOVED 是**永久**的槽位归属变更（槽已经搬完了，属于新节点），客户端应更新本地路由表，之后所有该槽的请求都直接去新节点。ASK 是**临时**的：槽正在从 A 迁到 B，这个 key 还在 A 上，客户端应该去 A 拿，并带 `ASKING` 命令声明"我知道这个槽在迁移中"。ASK 只对当次请求有效，客户端**不能**因此改路由表。设计上分开是为了让客户端能区分"永久搬家"和"临时借住"，避免频繁刷新路由表导致抖动。

**Q: hash tag 是干什么的？有什么限制？**
A: `user:{1001}:name` 和 `user:{1002}:name` 会被路由到**不同**节点，因为 CRC16 算的是整个 key。写成 `user:{1001}:name` 和 `user:{1001}:age`，`{}` 内的 `1001` 参与 CRC16，两者落**同一槽**，于是可以在单节点上用 `MGET`/`MSET` 原子地读写。限制是：hash tag 会导致**数据倾斜**（同一个 tag 的所有 key 挤在一个节点），用 tag 前必须评估分布；且 key 里的 `{}` 内容不能为空。

## 6. 推导 / 手写题

### 题目 1：给定主库写入 QPS 为 5000，平均每条命令 100 字节，从库因网络抖动最长相连多久后重连仍能走增量同步？

**考察点**：replication backlog 的容量计算。

**解题思路**：
1. **算复制流速率**：5000 × 100 B/s = **500 KB/s**。
2. **backlog 容量**：`repl-backlog-size` 默认 1MB = 1048576 B。
3. **容忍断连时长** = backlog / 速率 = 1048576 / 500000 ≈ **2.1 秒**。
4. **结论**：默认配置下，从库断连超过约 2 秒就要走**全量同步**（百万级数据会很痛）。
5. **优化**：把 backlog 调到 64MB → 容忍 134 秒；调到 1GB → 容忍约 35 分钟。
   - 注意：`repl-backlog-size` 越大，主库内存占用固定占用这么大（backlog 是预分配的环形缓冲区），要和其他内存开销一起算进 maxmemory。
6. **补充**：全量同步的实际代价 = fork + RDB 传输 + 从库加载，一般是**秒级到分钟级**。从库每 2 秒抖一次就会不断全量同步，形成"同步风暴"，把主库 CPU 打死。

**追问**：为什么 backlog 是环形而不是普通数组？——因为只需保留最近的窗口，环形结构可以原地复用空间，避免频繁扩容和内存搬迁。

### 题目 2：设计一个"订单库"的持久化与高可用方案，并说明取舍。

**考察点**：RDB/AOF/Sentinel 的组合决策。

**解题思路**：
1. **持久化层**：
   - `appendonly yes` + `appendfsync everysec` + `aof-use-rdb-preamble yes`。理由：订单数据最坏丢 1 秒可接受（业务可接受"秒级"）；preamble 保证 AOF 不膨胀、恢复快。
   - **不依赖 `save` 配置**做备份，改用外部定时器（如 K8s CronJob）每天 `BGSAVE` 并把 RDB 推到对象存储。因为 `save` 的 fork 时机不可控，会撞业务高峰导致 COW 内存翻倍。
   - `auto-aof-rewrite-min-size` 提到 256mb（订单库写入量大，64mb 会导致频繁重写 → 频繁 fork）。
2. **复制层**：
   - 1 主 2 从（或 1 主 2 从 + 1 哨兵），`min-replicas-to-write 1`、`min-replicas-max-lag 10`。理由：无健康副本时拒绝写入，避免故障时静默丢订单。
   - `repl-backlog-size` 调到 256mb，应对网络抖动。
3. **高可用层**：
   - 3 个 Sentinel（奇数），quorum 2。理由：防止网络分区时双侧同时提升新主。
   - 应用层通过 Sentinel 获取主库地址，而不是写死 IP。
4. **读一致性**：
   - 订单**状态查询**走从库（可容忍读旧）；**下单后立即查询**走主库，或用 `WAIT 1 1000` 后再读从库。
5. **明确取舍**：这套方案是**最终一致 + 高可用**，不是强一致。如果业务要求"下单后必须立刻能在从库读到"，只能牺牲写可用性（同步复制）或把读走主库。

**追问**：如果要求 RPO = 0（绝不丢单）怎么办？——只能上 `appendfsync always`（每条写都 fsync）**且**同步复制（Redis 原生不支持真正的同步复制，只能靠 `WAIT` 近似）。代价是延迟和可用性双降。所以面试时要敢于说"这不现实，通常要接受 RPO>0"。

### 题目 3（拔高）：为什么 Redis Cluster 用 16384 个槽而不是更多（比如 65536）？槽太少会怎样？

**考察点**：哈希槽设计的权衡。

**解题思路**：
1. **上限来源**：Cluster 用 **CRC16** 算槽位，CRC16 的结果空间是 65536（16 位）。如果槽数用满 65536，槽位到节点的重定向信息就要用 16 位表示；而用 16384（14 位）可以留出 2 位做**心跳包中的位图**。
2. **心跳包设计**：Cluster 的 `PING` 消息头部带一个 2048 字节（16384 位）的位图，标记"哪些槽归我"。每个节点**每次心跳**都通告自己负责的槽。16384 位 ÷ 8 = 2048 字节，正好塞进一个包。槽数太多则心跳包变大，集群规模稍大就成带宽负担。
3. **槽太少的后果**：**数据倾斜**。16384 个槽分给 N 个节点，平均每个节点管 16384/N 个槽。节点数很少时（比如 3 个节点），一个 key 的热点可能导致某个槽的负载远超其他槽——因为 hash 的均匀性只是统计意义上的，**无法控制单个槽的倾斜**。
4. **迁移动作的粒度**：槽是数据迁移的**最小单位**。槽太少 → 迁移动作粒度太粗（挪一个槽就是挪 1/16384 的数据），槽太多 → 元数据（位图、心跳、路由表）膨胀。
5. **结论**：16384 是"**元数据开销**"与"**数据倾斜风险**"与"**迁移粒度**"三者的折中。同类的 Kafka 也是 16384 个分区（不同的原因，但数量巧合一致）。

**追问**：某个 key 数量特别多导致单个槽成为热点怎么办？——用 hash tag 把大 key 拆到不同节点不行（tag 是为了聚合）。正确做法是**改 key 设计把热点打散**（比如把 `user:1001:orders` 改成 `user:1001:orders:{bucket}`，bucket 由时间/哈希分片），即**业务层分片**而不是硬扛哈希倾斜。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| RDB/AOF 关系 | "AOF 和 RDB 二选一" | 可以**同时开**，维度不同：RDB=时间点快照(冷备/迁移)，AOF=操作日志(精细恢复) | |
| 重启加载顺序 | "重启后先加载 RDB" | **AOF 存在时优先加载 AOF**，RDB 被忽略；想测 RDB 恢复必须先关 AOF 并重启 | |
| AOF 重写含义 | "AOF 重写是把命令压缩" | 是按**当前数据集重新生成最小重建集**（像 RDB 一样遍历内存），不是压缩历史命令 | |
| everysec 丢数据 | "everysec 丢 1 秒" | 对，上限 **1 秒**；但 `no` 丢多少取决于 OS（可达 **30 秒**），`always` 丢 0 | |
| everysec 实现 | "everysec 每条命令都 fsync" | fsync 由**后台线程**每秒做一次，主线程只写缓冲区，不阻塞请求 | |
| preamble 前提 | "开了 aof-use-rdb-preamble 就有 base 文件" | **7.x 启动时就建好 base**（不必等重写）；≤6.x 才需要重写过才有 base。`aof_base_size` 非 0 **不能**证明重写过 | |
| AOF 目录结构 | "Redis 7.x 还是一个 appendonly.aof" | **7.x 是 multi-part**：`appendonlydir/` 下 `appendonly.aof.manifest` + `appendonly.aof.N.base.rdb` + `appendonly.aof.N.incr.aof`；`appendfilename` 是前缀、`appenddirname` 是目录名 | |
| appendfsync 取舍 | "always 最安全" | 三档取舍是"**丢多少数据 ↔ 写延迟**"：`always` 丢 0 但每写一次都 fsync；`everysec`（推荐）最坏丢 1 秒；`no` 交给内核，窗口 0~30 秒不可控 | |
| 复制同步性 | "Redis 主从是同步复制" | **异步复制**；主库不等从库，用 `min-replicas-to-write` + `WAIT` 变通 | |
| WAIT 语义 | "WAIT 保证数据已持久化" | 只保证数据**已进入复制流**，从库**未必已 fsync 到磁盘** | |
| 全量/增量触发 | "从库重连就是全量" | 重连先尝试**部分重同步**（backlog 命中 + replid 匹配），失败才全量 | |
| backlog 作用 | "backlog 是历史数据备份" | 是主库上的**环形复制缓冲**，用于断线后补增量，容量决定容忍断连时长 | |
| 无盘复制 | "diskless 是新版本实验特性" | 7.x **默认就是 yes**，主流部署都是无盘 | |
| Sentinel 能力 | "Sentinel 保证数据不丢" | 只保证**可用性**（自动切换），故障转移**会丢旧主最后几毫秒的数据** | |
| Sentinel 数量 | "Sentinel 部署 2 个就够了" | 通常 **3 或 5 个（奇数）**，配合 quorum 防脑裂 | |
| MOVED/ASK | "ASK 之后要更新路由表" | MOVED=永久→**更新**路由表；ASK=临时→**不更新**，且需带 `ASKING` | |
| hash tag | "hash tag 能让所有 key 均衡" | hash tag 让**同 tag 的 key 落同一节点**（为了多 key 原子操作），反而**加剧倾斜** | |
| fork 风险 | "BGSAVE 不影响主线程" | fork 本身阻塞主线程（页表复制），且 COW 让**内存翻倍**，大实例要留足余量 | |
| Cluster 槽位 | "Redis Cluster 有 65536 个槽" | 是 **16384** 个槽；CRC16 结果空间才是 65536，留 2 位给心跳位图 | |
