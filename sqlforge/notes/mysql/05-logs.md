# 日志体系与崩溃恢复（Redo / Undo / Binlog）

> 一句话本质：redo log 是 InnoDB 的**物理**日志（保证崩溃后不丢已提交数据，靠 WAL），undo log 是**逻辑**日志（保证能回滚 + 提供 MVCC 版本链），binlog 是 Server 层的**逻辑**日志（保证复制和 PITR），三者用**两阶段提交**对齐口径，避免主库与从库数据分叉。

## 1. 是什么

### 1.1 三种日志的分工

| 日志 | 层级 | 内容 | 生命周期 | 核心作用 |
|---|---|---|---|---|
| **Redo Log** | InnoDB 引擎层 | **物理**日志：某数据页做了什么字节级修改 | 循环覆盖写 | 崩溃恢复（Durability） |
| **Undo Log** | InnoDB 引擎层 | **逻辑**日志：如何撤销这次修改 | 提交后进 history list，待 purge | 事务回滚（Atomicity）+ MVCC 版本链 |
| **Binlog** | MySQL Server 层 | **逻辑**日志：SQL 语句或行变更事件（Row Event） | 追加写，按文件滚动 | 复制（主从）、增量备份、PITR、订阅 CDC |

### 1.2 Redo Log 的结构：LSN 与 Checkpoint

**Redo Log 是一个物理上的环形文件**，写入是**追加（append-only）**，写满后从头覆盖。

**LSN（Log Sequence Number）**：
- 8 字节的日志序列号，**单调递增**，表示 redo log 中的逻辑位置（字节偏移）。
- 每个页头（Page Header）里都记录了**该页最后一次修改对应的 LSN**（`PAGE_LSN`）。
- 恢复时，InnoDB 对每个页比较"页 LSN"与"redo 记录的 LSN"：如果 redo 的 LSN 更新，就应用这条 redo；否则跳过（**幂等的关键**）。

**Redo Log 的物理组织**：
- Redo Log 文件被划分为 **512 字节的 log block**。
- 每个 block 有头部（记录 log block number、checkpoint number、该 block 的第一个 LSN、数据长度等）和尾部校验和。
- 写入以 **block 为单位**刷盘（一次 fsync 可以覆盖多个 block），这就是 redo 能"批量刷"从而产生组提交效果的原因。

**Checkpoint（检查点）**：
- Checkpoint 记录了"**LSN 之前的脏页都已经被刷盘**"这个水位线。
- Checkpoint 之后的数据页可能还在内存里（脏页）。
- **只有 redo 中 checkpoint 之前的部分可以被覆盖写**；checkpoint 之后的部分必须保留，因为恢复时要用。
- Checkpoint 推进得太慢 → redo log 空间不够 → 触发**刷脏页的强制等待**（用户线程被迫参与刷盘，这就是"刷脏页卡顿"的来源）。

**关键参数**：

| 参数 | 说明 |
|---|---|
| `innodb_redo_log_capacity` | MySQL 8.0.30+ 的新参数，用**容量**统一管理 redo log 文件；旧版本用 `innodb_log_file_size` + `innodb_log_files_in_group`。不同版本行为不同，以官方文档为准 |
| `innodb_flush_log_at_trx_commit` | 决定 redo 何时刷盘（0/1/2，见 `03-transaction-mvcc.md`） |
| `innodb_checkpoint_age` | checkpoint age 的软上限，超过则强制推进 checkpoint |
| `innodb_max_dirty_pages_pct` | Buffer Pool 中脏页比例上限，超过则后台刷盘线程加速 |
| `innodb_io_capacity` / `innodb_io_capacity_max` | 后台刷脏页的 IOPS 能力估计 |

**观察 redo 状态**：

```sql
SHOW ENGINE INNODB STATUS\G     -- 看 "Log sequence number" 与 "Last checkpoint at"
SHOW STATUS LIKE 'Innodb_log%'; -- Innodb_log_writes / Innodb_log_write_requests / Innodb_log_waits
SHOW STATUS LIKE 'Innodb_os_log%'; -- Innodb_os_log_fsyncs / Innodb_os_log_written（真正落盘的字节数）
SHOW VARIABLES LIKE 'innodb_redo_log_capacity';
```

> **版本差异（实测）**：9.2 的 `SHOW STATUS LIKE 'Innodb_log%'` 只有 `Innodb_log_waits` / `Innodb_log_write_requests` / `Innodb_log_writes` 三项，**没有 `Innodb_log_flushes`**（该计数在 8.0 里已被 `Innodb_os_log_fsyncs` 取代）。要看"日志真正落盘了多少"，用 `Innodb_os_log_fsyncs`（fsync 次数）和 `Innodb_os_log_written`（已写入字节数）。

**`Log sequence number` 与 `Last checkpoint at` 的差值**就是 checkpoint age，它反映"脏页落后 redo 多少"，是判断"刷脏页是否跟不上"的指标。

### 1.3 WAL（Write-Ahead Logging）

**WAL 规则**：**在把脏数据页刷到磁盘之前，对应的 redo log 必须先刷到磁盘。**

推论（非常重要的面试链条）：

```
WAL 成立 ⇒ 提交时只需保证 redo 落盘，不需要保证数据页落盘
         ⇒ 提交延迟与数据量无关，只与日志量有关
         ⇒ 单个大事务不会因为"刷数据页"而卡住提交
```

**WAL 为什么能保证不丢数据？** 崩溃后，数据页可能停留在旧版本（因为脏页没刷盘），但 redo 已经落盘了。恢复时重放 redo，把页更新到最新版本。

**WAL 的代价**：每次写数据都要写两份（日志 + 数据），写放大。但因为日志是**顺序追加写**而数据页是**随机写**，顺序写的吞吐远高于随机写，所以这个交换是划算的——这也是"数据库用日志换顺序写"这一思想的经典体现。

### 1.4 Binlog 的三种格式

| 格式 | 记录内容 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **STATEMENT** | SQL 语句原文 | 日志小（一条 UPDATE 一行） | **不幂等**：非确定性函数（`NOW()`、`UUID()`、`RAND()`）、`LIMIT` 无序、`INSERT ... SELECT`、自增 ID 冲突都会导致主从不一致 | 极少单独使用 |
| **ROW** | 每一行的**变更前后镜像**（before image + after image） | **幂等**，可精确重放；主从必然一致 | 日志大（一条 UPDATE 1000 行 = 1000 个 Row Event） | **生产标准**（本实验环境 `binlog-format=ROW`） |
| **MIXED** | 默认用 STATEMENT，遇到不安全语句自动切到 ROW | 兼顾 | 行为不完全直观，排查时需确认实际用了哪种 | 兼容老场景 |

**STATEMENT 为什么不幂等？** 举例：

```sql
-- 主库执行
UPDATE account SET balance = balance + RAND() WHERE id = 1;
-- 从库重放同样的语句，RAND() 结果不同 → 数据分叉
```

```sql
-- 主库执行
DELETE FROM orders LIMIT 10;
-- 从库重放时，行的物理顺序可能不同 → 删掉了不同的行
```

**ROW 格式的两种 row image**：

| 参数 | 记录内容 | 空间 | 用途 |
|---|---|---|---|
| `binlog_row_image=FULL`（默认） | before image + after image | 大 | 支持 `ROW` 复制、CDC、基于 binlog 的闪回 |
| `binlog_row_image=MINIMAL` | 只记录**被修改的列** + 主键（before）/ 全部列（after） | 小 | 节省空间；但 `UPDATE` 会丢失"改之前那列是什么值"的信息，影响某些下游（订阅、审计、`mysqlbinlog --flashback`） |

> `MINIMAL` 的细节：`UPDATE` 时 before image 只含主键和被改列，after image 含全部列；`DELETE` 时 before image 只含主键。这会让依赖 before image 的工具行为改变。

**查看 binlog 内容**：

```sql
SHOW BINARY LOGS;                       -- 列出 binlog 文件
SHOW BINLOG EVENTS IN 'mysql-bin.000002' LIMIT 20;   -- 查当前活跃的 binlog 文件
SELECT @@binlog_format, @@binlog_row_image, @@sync_binlog;
```

> **实测提示**：`mysql-bin.000001` 只有 3 个事件（`Format_desc` / `Previous_gtids` / `Stop`，共 181 字节），业务数据都在后续的 **`mysql-bin.000002`**（本环境约 49MB）。查 binlog 内容要先用 `SHOW BINARY LOGS` 找到**当前活跃**的那个文件，别默认查 `.000001`；要从文件尾往回看，用 `SHOW BINLOG EVENTS IN '<file>' FROM <位点>`（位点必须是事件边界）。

### 1.5 两阶段提交（2PC）

**问题**：redo log 由 InnoDB 写，binlog 由 Server 层写。两者是**两个独立的持久化动作**，如果不做协调，崩溃时会出现"一个写了、另一个没写"。

**InnoDB 与 Server 层的 2PC 流程**：

```
┌─ prepare 阶段（InnoDB 层）─────────────────────────────┐
│ 1. 写 redo log，标记事务状态为 PREPARED（写 XID）      │
│ 2. 刷 redo log 到磁盘（innodb_flush_log_at_trx_commit=1）│
│ 3. 释放行锁？—— 不释放，事务仍持有锁                    │
└──────────────────────────────────────────────────────────┘
                        ↓
┌─ commit 阶段（Server 层）──────────────────────────────┐
│ 4. 写 binlog（含同一个 XID），并刷盘（sync_binlog=1）    │
└──────────────────────────────────────────────────────────┘
                        ↓
┌─ 收尾（InnoDB 层）───────────────────────────────────┐
│ 5. 写 redo log 的 COMMIT 标记                           │
│ 6. 释放行锁、事务结束                                   │
└──────────────────────────────────────────────────────────┘
```

**关键点**：
- 第 1~2 步由 InnoDB 在 `COMMIT` 语句处理中调用（`ha_prepare`/`Xa_prepare` 语义）。
- 第 4 步由 Server 层的 `binlog` 写入器完成。
- **redo 的 COMMIT 标记一定写在 binlog 之后**——这保证了"redo 已提交 ⇒ binlog 一定已完整"。
- 事务在 prepare 之后仍持有行锁（binlog 与 redo 一致性需要）。

### 1.6 两个崩溃场景的推演

**场景 A：崩溃发生在 prepare 之后、binlog 写入之前**

```
时间线：
  T1: 写 redo（PREPARED）→ 刷盘
  T1: [崩溃] ← 还没写 binlog
```

**恢复时**：InnoDB 发现事务处于 PREPARED 状态 → 去 binlog 里查有没有对应的完整事务（有相同的 XID）→ **没有** → **回滚该事务**。

**结果**：主库数据回滚，binlog 里也没有这个事务 → 主从一致，无数据丢失（本来也没提交）。**这个场景正是两阶段提交要处理的第一个分支。**

**场景 B：崩溃发生在 binlog 写入之后、redo COMMIT 之前**

```
时间线：
  T1: 写 redo（PREPARED）→ 刷盘
  T1: 写 binlog → 刷盘（binlog 里已完整包含 T1）
  T1: [崩溃] ← 还没写 redo 的 COMMIT 标记
```

**恢复时**：InnoDB 发现事务处于 PREPARED 状态 → 查 binlog → **找到了完整的 T1（XID 匹配）** → 说明这个事务**已经通过 Server 层提交了**，从库也会执行它 → 所以必须 **提交**（COMMIT）该事务。

**结果**：主库提交，从库也会执行 binlog → 主从一致，**已提交的数据不丢**。

**如果没有两阶段提交会怎样？**
- 若先写 redo 再写 binlog：崩溃在两者之间 → 主库有数据、binlog 没有 → **从库缺数据**（主从不一致）。
- 若先写 binlog 再写 redo：崩溃在两者之间 → 主库回滚、binlog 已发出去 → **从库多数据**（主从不一致）。

两阶段提交通过"prepare 标记 + XID 关联 + 以 binlog 是否完整为准"的规则，把两种不一致都消除了。**本质上是用"日志之间的一致性协议"代替"分布式两阶段提交"。**

**为什么恢复时以 binlog 为准？** 因为 binlog 已经发出去了，从库可能已经执行了它。主库单方面回滚会导致主从不一致，所以只能跟着 binlog 走（提交）。**反之，binlog 没有，主从都没执行，主库回滚是安全的。**

### 1.7 崩溃恢复流程

```
MySQL 启动
  ↓
① 读取 redo log 的 checkpoint（Last checkpoint at）
  ↓
② 扫描 redo log 中 checkpoint 之后的部分
  ↓
③ 对每条 redo：比较 redo 的 LSN 与目标页的 PAGE_LSN
     redo LSN > 页 LSN → 应用这条 redo（修改页），并更新页 LSN
     否则          → 跳过（已经应用过，保证幂等）
  ↓
④ 扫描 undo log，找出所有未提交（PREPARED 但未 COMMIT）的事务
  ↓
⑤ 用 undo 逆操作回滚这些事务，生成对应的 redo（保证回滚本身也持久化）
  ↓
⑥ 启动，接收新连接
```

**两个要点**：
1. **redo 重放是幂等的**：靠页头 LSN 判断，所以 redo 重复应用不会出错。这也是为什么恢复可以"暴力重放所有 checkpoint 之后的 redo"。
2. **回滚也要写 redo**：undo 回滚的修改必须记入 redo，否则下次崩溃时无法恢复回滚操作。**redo 记录写在引擎私有的 redo log 文件里**——8.0.30+ 是一组由 `innodb_redo_log_capacity` 统一管理容量的 redo log 文件（循环覆盖写），8.0.20~8.0.29 放在 `innodb_redo_log` 表空间，更早版本是 `ib_logfile*` 文件；**undo 记录则写在独立的 undo 表空间**（`innodb_undo_tablespaces`）。**redo 与 undo 是两套完全独立的物理存储**：redo 说"怎么重做"，undo 说"怎么撤销"。

**恢复期间的可用性**：崩溃恢复时间取决于 redo 量和脏页量。大实例重启可能要几十秒到几分钟——这正是需要主从 HA 的原因。

### 1.8 Undo Log 与回滚

**Undo 的三个用途**：
1. **事务回滚**：按 undo 链逆序执行逆操作。
2. **MVCC 版本链**：提供历史版本供快照读。
3. **崩溃恢复**：回滚未提交事务（见 1.7 步骤 4~5）。

**Undo 的分类**：

| 类型 | 对应操作 | 回滚代价 | 空间回收 |
|---|---|---|---|
| **Insert Undo** | INSERT | 低（只删行） | 提交后立即可复用（不进 history list） |
| **Update Undo** | UPDATE | 中（只回改变化的列，局部回滚） | 提交后进 history list |
| **Delete Undo** | DELETE | 高（要恢复整行含隐藏列） | 提交后进 history list |

**Undo 的空间回收（purge）**：
- 事务提交后，undo 不会立刻删除——可能有活跃事务的 read view 还要读旧版本。
- **purge 线程**（本环境实测 `innodb_purge_threads=1`，即**内建默认**；5.7 的默认是 4，配置文件未覆盖）扫描 history list，把不再被任何活跃 read view 需要的 undo 清理掉。
- **长事务会阻塞 purge**，导致 undo 表空间膨胀。
- `innodb_max_undo_log_size`（默认 1024MB）超过时会触发内部 purge 强制执行；`innodb_purge_log_size_truncate`（8.0.30+）控制 undo 日志的截断。

**Undo 与 Redo 的本质区别（高频面试点）**：

| | Redo Log | Undo Log |
|---|---|---|
| 物理/逻辑 | **物理**日志：记录页的字节修改 | **逻辑**日志：记录如何撤销 |
| 幂等性 | **幂等**（靠 LSN 比较判断是否已应用） | **不幂等**（重复回滚会出错） |
| 用途 | 崩溃恢复 | 回滚 + MVCC |
| 写入方式 | 循环覆盖写 | 追加写，purge 后回收 |
| 大小 | 固定（环形） | 动态增长（history list） |

### 1.9 Binlog 与 Redo 的区别（完整对比表）

| 维度 | Binlog | Redo Log |
|---|---|---|
| 所属 | MySQL Server 层 | InnoDB 存储引擎层 |
| 内容 | **逻辑**日志（SQL / Row Event） | **物理**日志（页的字节修改） |
| 用途 | 复制、增量备份、PITR、CDC 订阅 | 崩溃恢复 |
| 是否幂等 | STATEMENT 格式**不幂等**，ROW 格式幂等 | 幂等 |
| 写入方式 | **追加写**，按文件大小滚动（`max_binlog_size`） | **循环写**，固定容量 |
| 刷盘控制 | `sync_binlog`（0/1/N） | `innodb_flush_log_at_trx_commit`（0/1/2） |
| 文件管理 | 保留 `binlog_expire_logs_seconds`（默认 2592000 秒 = 30 天）；`RESET MASTER` / `PURGE BINARY LOGS` | 循环覆盖，不需要清理 |
| 是否包含未提交事务 | **不包含**（只在提交时写入；prepare 阶段就已写入完整内容） | 包含（prepare 就写了，崩溃后靠 undo 回滚） |
| 能否单独恢复数据 | **不能**（只有增量，没有基线） | 能（基线 + redo） |
| 与存储引擎的关系 | 引擎无关，任何引擎都写 | 只属于 InnoDB |
| 复制依赖 | 是（从库靠 binlog） | 否 |

**一个常见误解澄清**："binlog 没写成功事务就丢了"——不是的。Binlog 在 **prepare 阶段之后、commit 之前**就已经写入完整内容了。也就是说：**binlog 里有这个事务，说明 Server 层已经认为它提交了**，InnoDB 恢复时必须跟着提交（场景 B）。这正是两阶段提交的对齐点。

### 1.10 复制元数据表

MySQL 8.0 把复制元数据从**文件**（`master.info`、`relay-log.info`）迁移到了**系统表**，让复制状态可以被事务性地修改、可以被 `mysql` 库备份、可以被监控查询。

**9.2 实测的表名（以本环境 `SHOW TABLES FROM mysql` 为准）**：

| 表名 | 作用 | 对应旧文件 |
|---|---|---|
| **`mysql.slave_master_info`** | 记录**源端（Source）**信息：server_id、server_uuid、binlog 文件名与位置、GTID 集合等 | `master.info` |
| **`mysql.slave_relay_log_info`** | 记录 **relay log 的应用状态**：已应用到哪个 relay log 文件的哪个位置、GTID 集合等 | `relay-log.info` |
| **`mysql.slave_worker_info`** | 记录**并行复制的 worker 线程**在各自通道上的应用状态 | 部分 `master.info` 内容 |

> **版本差异（实机核对）**：
> - **8.0** 用的是 `mysql.source_log_info` / `mysql.relay_log_info` / `mysql.replica_log_info` 这一套命名；
> - **9.2 实测**已经换成 `mysql.slave_master_info` / `mysql.slave_relay_log_info` / `mysql.slave_worker_info`——`mysql.source_log_info` 在 9.2 上直接报 `ERROR 1146: Table 'mysql.source_log_info' doesn't exist`；`mysql.replica_log_info` **没有任何对应物**。
> - 从库的 `SHOW REPLICA STATUS` 里 `Source_Info_File` 字段会直接告诉你当前用的是哪个表（本环境显示 `mysql.slave_master_info`）。

**存储方式固定为系统表**：

| 参数 | 状态 | 说明 |
|---|---|---|
| `master_info_repository` | **9.2 已不存在** | 实测 `SHOW VARIABLES LIKE 'master_info_repository'` 返回 0 行 |
| `relay_log_info_repository` | **9.2 已不存在** | 同上 |

> **8.4 起该机制已被移除**：复制元数据固定存系统表，不再提供"文件模式 / 表模式"的开关。8.0 及更早版本可以用 `master_info_repository=FILE` / `relay_log_info_repository=FILE` 切回文件存储——**这在 9.x 上已经做不到**。

> 注：8.0 中 `CHANGE MASTER TO` 语法被 `CHANGE REPLICATION SOURCE TO` 取代，`START MASTER` → `START REPLICA`，`SHOW MASTER STATUS` → `SHOW BINARY LOG STATUS`。**8.4 起 `SHOW MASTER STATUS` 被 `SHOW BINARY LOG STATUS` 取代，9.x 已移除旧写法**（实测 `SHOW MASTER STATUS;` → `ERROR 1064 ... near 'MASTER STATUS'`）。

**相关的 performance_schema 表**（用于排查复制延迟）：

| 表 | 用途 |
|---|---|
| `performance_schema.replication_applier_status_by_worker` | 各并行 worker 的应用状态（Last_applied_transaction、Applying_transaction） |
| `performance_schema.replication_applier_status_by_coordinator` | 协调线程状态 |
| `performance_schema.replication_connection_status` | IO 线程状态（Received_transaction_set、Last_heartbeat_timestamp） |

**查询示例**：

```sql
SELECT * FROM mysql.slave_master_info\G
SELECT * FROM mysql.slave_relay_log_info\G
SELECT * FROM mysql.slave_worker_info\G
```

### 1.11 组提交（Group Commit）

**问题**：每个事务提交都要 `fsync` redo + `fsync` binlog。fsync 是**昂贵的物理操作**（机械盘上几毫秒），N 个并发事务就是 N 次 fsync，吞吐被 fsync 串行化。

**组提交的核心思想**：**把多个事务的日志攒成一批，一次 fsync 写盘，然后让这批事务一起"生效"。**

**两处组提交**：

**(1) Redo Log 组提交**：
- 多个事务的 redo 写入同一个 redo log buffer。
- 第一个到达的线程成为 **leader**，负责把 redo 刷到磁盘并 fsync。
- 其它线程成为 **follower**，等待 leader 完成后一起返回。
- 每个线程通过比较自己的 LSN 与 leader 完成的 LSN 来判断"我需要的日志是否已落盘"。

**(2) Binlog 组提交**（Server 层，MySQL 5.7+ 明确实现）：
分为三个阶段：
```
Stage 1: flush —— 把 binlog 写入 binlog 文件的 OS page cache
Stage 2: sync  —— fsync binlog 文件到磁盘
Stage 3: commit —— 引擎层提交（写 redo COMMIT 标记），此时事务对其它会话可见
```
- leader 负责执行三个阶段，follower 等待。
- `binlog_group_commit_sync_delay`（默认 0）：leader 等待 follower 汇聚的最长时间，单位微秒。> 0 时 leader 会**故意多等一会儿**，让更多事务加入本批，从而提升每批的批量大小。
- `binlog_group_commit_sync_no_delay_count`（默认 0）：当本批累积的事务数达到该值时，不再等待延迟，立即 sync。

**组提交的效果**：N 个并发事务的 fsync 次数从 N 次降到约 1 次（每批一次），吞吐提升接近 N 倍。

**相关参数**：

| 参数 | 默认 | 说明 |
|---|---|---|
| `sync_binlog` | 1 | 0=写 OS cache 不 fsync（MySQL 崩溃不丢，OS 崩溃丢）；1=每次提交 fsync；N=每 N 个事务 fsync 一次 |
| `innodb_flush_log_at_trx_commit` | 1 | 见 03 篇 |
| `binlog_group_commit_sync_delay` | 0 | 组提交延迟（微秒） |
| `binlog_group_commit_sync_no_delay_count` | 0 | 触发立即 sync 的批内事务数阈值 |

**`sync_binlog=1` + `innodb_flush_log_at_trx_commit=1` 是最强持久性组合**：两个 fsync 串行化，单事务提交延迟最高，但零数据丢失（MySQL 崩溃）。这是金融级场景的默认选择；互联网场景常用 `sync_binlog=0/N` + `innodb_flush_log_at_trx_commit=2` 换吞吐。

**`binlog_order_commits=ON`（默认）**：保证 binlog 中的事务顺序与提交顺序一致。关闭它可以减少提交时的等待（每个事务独立提交），但 binlog 顺序可能与事务的实际可见顺序不一致，**主从数据一致性会更难保证**。这个参数在 8.0 中默认开启。

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么需要 redo log？** 如果不加 redo，就只有两种选择：① 提交时同步刷所有脏页（提交延迟与数据量成正比，大事务慢到不可接受）；② 提交时不管脏页（崩溃丢数据）。Redo + WAL 让"提交延迟只与日志量相关"，这是数据库能扛住高写入的根本原因。

**为什么 redo 是物理日志，binlog 是逻辑日志？** redo 的消费者只有 InnoDB 自己（恢复时需要精确到字节的修改才能重建页）；binlog 的消费者是"另一个 MySQL"或"下游系统"（需要可移植、可重放的语义）。物理日志高效但不可移植，逻辑日志通用但体积大。**两者服务不同受众，所以格式不同。**

**为什么 binlog 用 ROW 而不是 STATEMENT？** 因为 binlog 要在**另一个实例上重放**，重放必须产生**完全一致的结果**。ROW 格式记录的是行的最终状态，重放是"覆盖"语义，天然幂等；STATEMENT 格式重放的是"重新执行"，依赖执行时刻的环境（时间、随机数、其它表的当前数据），不幂等。**主从一致性 > 日志体积**，所以生产用 ROW。

**为什么要有两阶段提交？** 因为 redo 和 binlog 是两个独立子系统（引擎层 vs Server 层），没有分布式事务协调器。2PC 用"prepare 标记 + XID 关联 + 恢复时以 binlog 为准"这条规则，在单机内实现了跨子系统的原子性。**代价**：提交路径上多了一次 redo 刷盘前的状态记录 + 恢复时的 binlog 查询。

**为什么恢复时以 binlog 为准（场景 B 提交而不是回滚）？** 因为 binlog 已经发出去了，下游（从库、订阅方、备份系统）可能已经消费。主库单方面回滚会造成**下游与主库分叉**，而分叉在复制拓扑里是**无法自动修复**的（除非人工介入）。选择"跟着 binlog 走"是把不一致的概率降到最低。

**为什么 undo 要做 purge 而不是提交就删？** 因为活跃事务的 read view 可能还在读旧版本。立即删除会让快照读读到不存在的行。代价是 undo 表空间膨胀和版本链变长。

**为什么组提交要"故意延迟"？** leader 多等一会儿，可能多攒几个事务，一批 fsync 的吞吐更高。**这本质上是在"延迟"和"批量效率"之间做交换**——只要系统处于高并发稳态，这个交换是纯赚的；但在低并发时反而是净损失，所以 `binlog_group_commit_sync_delay` 默认是 0（不延迟）。

## 3. 怎么用 / 边界与退化场景

**边界**

- `innodb_redo_log_capacity`（8.0.30+）与旧的 `innodb_log_file_size`/`innodb_log_files_in_group` 不是同一套机制，**升级时必须用官方文档规定的迁移步骤**，不要直接改参数。
- redo log 容量太小 → checkpoint 频繁推进 → 刷脏页压力大 → 写入抖动。
- redo log 容量太大 → 崩溃恢复时间变长（要重放更多 redo）。
- `sync_binlog=0` 时，**MySQL 进程崩溃不丢 binlog，但操作系统崩溃/断电会丢**（binlog 在 OS page cache 里）。
- binlog 的 `ROW` 格式下，一个大事务会产生巨大的 binlog 文件，可能超过 `max_binlog_size`（**9.2 实测默认 1073741824 = 1GB**；8.0 的默认是 256MB）而被截断——这是 binlog 事务原子性保证的前提（一个事务的 binlog 不会跨文件断开）。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| redo 容量过小 | 写入抖动、`Log sequence number` 与 checkpoint 差距大 | checkpoint 频繁推进，脏页刷不出去 | 调大 `innodb_redo_log_capacity`；调大 `innodb_io_capacity` |
| 崩溃恢复慢 | 重启时间几分钟 | redo 量大 + 脏页多 | 增大 redo 容量反而更慢；要平衡；用主从 HA |
| 长事务导致 undo 膨胀 | undo 表空间持续增长 | purge 被长 read view 阻塞 | 消灭长事务 |
| binlog 暴涨 | 磁盘被 binlog 撑满 | 大事务 + ROW 格式 | 拆小事务；设 `binlog_expire_logs_seconds`；用 `binlog_expire_logs_auto_purge`（8.0 默认 ON） |
| 复制延迟 | 从库追不上 | 大事务 binlog 回放慢 | 拆小事务；开并行复制 |
| `sync_binlog=1` 提交慢 | 提交 TPS 上不去 | 每次提交都 fsync | 评估 `sync_binlog=N` + 硬件缓存 |
| binlog 与 redo 不一致 | 主从数据分叉 | 绕过 2PC 手动操作日志（如手工删 binlog） | **绝对禁止**手工改 binlog/redo 文件 |
| 磁盘满导致 MySQL 挂 | 整个实例不可用 | binlog/undo/临时表占满 | 磁盘水位告警 + 自动清理策略 |

## 4. 动手验证

### 组 1：观察 redo 的 LSN 与 checkpoint

> 本机是 Windows 环境，`mysql` 不在 PATH，且 PowerShell 没有 `grep`。下面用 **`mysql.exe` 全路径 + `Select-String`**（等价于 `grep -Ei`）。

```powershell
$my = 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe'

& $my --host=127.0.0.1 --port=3307 --user=root --password=root123456 --database=dblab -e "
SHOW VARIABLES LIKE 'innodb_redo_log_capacity';
SHOW VARIABLES LIKE 'innodb_log_file_size';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';

SHOW STATUS LIKE 'Innodb_log_writes';
SHOW STATUS LIKE 'Innodb_log_write_requests';
SHOW STATUS LIKE 'Innodb_os_log_fsyncs';
SHOW STATUS LIKE 'Innodb_os_log_written';

SHOW ENGINE INNODB STATUS\G
"

# 过滤错误日志里与 redo / checkpoint 相关的告警（PowerShell 用 Select-String，不用 grep）
Get-Content .runtime\mysql\error.log | Select-String -Pattern "log sequence|checkpoint|redo|innodb_log|innodb_os_log"
```

**预期观察**：`Log sequence number` 是一串不断增长的 64 位数字，`Last checkpoint at` 是一串更小的数字（**刚做完一次 checkpoint 时两者可以相等**，有写入压力时差值会拉大，这个差值就是 checkpoint age）；`Innodb_log_writes`（写次数）远小于 `Innodb_log_write_requests`（请求次数），差值就是**组提交合并掉的写入次数**；**9.2 没有 `Innodb_log_flushes` 这个变量**，刷盘情况要看 `Innodb_os_log_fsyncs`（真正 fsync 到磁盘的**次数**）与 `Innodb_os_log_written`（已落盘的**字节数**）——本环境实测 fsync 约 1000 次、写入约 228MB，**平均每次 fsync 覆盖上百 KB**，说明日志是批量落盘的。

**证明的结论**：LSN 单调递增；checkpoint 是"脏页已刷盘的水位线"；redo 存在组提交，日志写入请求被批量合并。

### 组 2：验证 WAL —— 日志先于数据页落盘

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SHOW VARIABLES LIKE 'innodb_log_buffer_size';
SHOW VARIABLES LIKE 'innodb_doublewrite';

SELECT name, count FROM information_schema.INNODB_METRICS
WHERE name IN ('buffer_pool_pages_total','buffer_pool_pages_dirty','buffer_pool_pages_free','buffer_pool_pages_data');
"
```

**预期观察**：`buffer_pool_pages_dirty` **远小于** `buffer_pool_pages_total`（本环境 `total`=32768、`data`=15983、`free`=16781）；**空闲时它很可能是 0**——这本身就是 WAL 的证据：脏页不必在提交时落盘，由后台线程慢慢刷，提交只保证 redo 落盘。

**证明的结论**：脏页先留在内存、redo 先落盘，正是 WAL 的体现——提交时不需要等脏页刷盘，提交延迟与数据量无关。

### 组 3：binlog 格式与内容

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT @@binlog_format, @@binlog_row_image, @@sync_binlog, @@binlog_order_commits;
SHOW BINARY LOGS;

-- 查当前活跃的 binlog 文件（先用 SHOW BINARY LOGS 确认名字）
SHOW BINLOG EVENTS IN 'mysql-bin.000002' LIMIT 15;
"
```

**预期观察**：`binlog_format=ROW`（与配置文件一致）、`binlog_row_image=FULL`、`sync_binlog=1`、`binlog_order_commits=ON`；`SHOW BINARY LOGS` 列出 binlog 文件（**`mysql-bin.000001` 只有 181 字节、3 个事件 `Format_desc`/`Previous_gtids`/`Stop`，业务数据全在 `mysql-bin.000002`，约 49MB**）；`SHOW BINLOG EVENTS` 开头看到的是 `Format_desc` / `Previous_gtids` / `Gtid` / `Query`（DDL）事件——**行事件（`Write_rows`）在这个大文件的中后段**（实测里面有 100 万条 `orders` 的 INSERT 行事件、20 万条 `users` 的），`LIMIT 15` 只够看文件开头，**想看行事件要按位点往后翻（见组 4）**。

**证明的结论**：ROW 格式下，行级变更以 Row Event 形式记录（含 before/after 镜像），这既是复制的载体，也是 CDC 的数据源。

### 组 4：两阶段提交的现场（prepare → binlog → commit）

```bash
# ① 先记下当前 binlog 位点（Position 列就是一个事件边界）
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' -e "SHOW BINARY LOG STATUS;"

# ② 观察一次事务在 binlog 中的事件序列
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
BEGIN;
INSERT INTO message_log (biz_id, payload) VALUES ('2pc-demo-1', 'demo');
COMMIT;
"

# ③ 从 ① 记下的位点开始看（位点必须是事件边界：
#    SHOW BINARY LOG STATUS 的 Position，或上一条 SHOW BINLOG EVENTS 输出里的 Pos 列）
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' -e "SHOW BINLOG EVENTS IN 'mysql-bin.000002' FROM <①里的 Position>;"
```

> **为什么不用 `LIMIT`**：`SHOW BINLOG EVENTS IN <file> LIMIT n` 是从**文件开头**数起 n 条，在 49MB 的活跃文件上永远只能看到建表阶段的事件，**看不到刚才那个事务**。必须用 `FROM <位点>` 从文件尾往回看。**位点必须是事件边界**——随便填一个偏移会报 `ERROR 1220: Failed decoding event: Event too big`；`SHOW BINARY LOG STATUS` 的 `Position` 和 `SHOW BINLOG EVENTS` 输出的 `Pos` 列都是合法边界。

**预期观察**：`Gtid` 事件、`Query(BEGIN)`、`Query(COMMIT)` 以及 `Write_rows` 事件**按事务顺序成组出现**。

**证明的结论**：binlog 里一个事务的完整内容（行事件 + COMMIT）是一个整体；binlog 在 prepare 之后写入，与 InnoDB 的两阶段提交配合。

### 组 5：undo 与 purge（长事务的影响）

```bash
# 会话 A：制造一个长事务并保持
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab
```
```sql
BEGIN;
UPDATE account SET balance = balance + 1 WHERE id = 1;
-- 保持这个会话不提交
```
```bash
# 会话 B：观察 undo 历史链表长度
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len';
SELECT trx_id, trx_state, trx_started, trx_rows_modified FROM information_schema.INNODB_TRX;
SELECT name, file_size, allocated_size FROM information_schema.INNODB_TABLESPACES WHERE NAME LIKE 'innodb_undo%';
"
```

**预期观察**：`trx_rseg_history_len` 比平时大；`INNODB_TRX` 中能看到那个未提交的事务；undo 表空间是 **`innodb_undo_001` / `innodb_undo_002`**（本环境约 32MB + 16MB）——**注意 9.2 里表空间名是 `innodb_undo_xxx`，用 `LIKE 'undo%'` 会一条都查不到，要写 `LIKE 'innodb_undo%'`**。

**证明的结论**：长事务让 undo 无法 purge，直接对应 undo 表空间膨胀与 purge 落后。

### 组 6：复制元数据表

```bash
mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' dblab -e "
SELECT @@server_id, @@log_bin, @@log_replica_updates;
SHOW REPLICA STATUS\G

-- 9.2 的复制元数据表（注意不是 source_log_info）
SELECT * FROM mysql.slave_master_info\G
SELECT * FROM mysql.slave_relay_log_info\G
SELECT * FROM mysql.slave_worker_info\G
"
```

**预期观察**：从库 `server_id=2`；`mysql.slave_master_info` 中有 source 的 server_id/server_uuid/binlog 位点/GTID 集合；`mysql.slave_relay_log_info` 中有 relay log 的应用位置；`mysql.slave_worker_info` 有与并行 worker 数量对应的行（本环境 4 行）。`SHOW REPLICA STATUS` 里的 `Source_Info_File` 字段会显示 `mysql.slave_master_info`。

> **注意**：在 9.2 上执行 `SELECT * FROM mysql.source_log_info` 会报 `ERROR 1146 (42S02): Table 'mysql.source_log_info' doesn't exist`——那是 8.0 的旧表名。

**证明的结论**：复制元数据在系统表中，可以事务性更新与被备份；复制语法是 `CHANGE REPLICATION SOURCE` / `SHOW REPLICA STATUS`。

## 5. 面试追问链

**Q: WAL 是什么？它解决了什么问题？**

Write-Ahead Logging：脏页刷盘前，对应的 redo 必须先落盘。它带来的核心收益是**提交延迟与数据量解耦**——提交只需刷日志（顺序写，吞吐高），不需要刷数据页（随机写，代价高）。没有 WAL，提交要么同步刷所有脏页（大事务提交要几十秒），要么崩溃丢数据。

**Q: redo log 为什么是循环写的？空间不够怎么办？**

因为 redo 只需保留"checkpoint 之后"的部分——更早的 redo 对应的脏页已经落盘，恢复时不需要重放。循环写把空间固定下来，靠 checkpoint 推进来"回收"空间。空间不够时，InnoDB 会**强制推进 checkpoint**（即强制刷脏页），用户线程被迫等待——表现为写入抖动。

**Q: checkpoint 是什么？它推进的条件是什么？**

Checkpoint 是"LSN 之前的脏页都已刷盘"的水位线。推进条件：Buffer Pool 中脏页比例超过 `innodb_max_dirty_pages_pct`，或 checkpoint age 超过 `innodb_checkpoint_age`，或 redo 空间紧张，或实例关闭/重启（做一次完整的 checkpoint）。

**Q: 为什么 binlog 用 ROW 而不是 STATEMENT？**

因为 binlog 要在另一实例上重放，必须**幂等**。STATEMENT 格式重放"重新执行"，遇到 `NOW()`、`RAND()`、`UUID()`、`DELETE ... LIMIT`（无序）、`INSERT ... SELECT`（并发写）时结果会与主库不同。ROW 格式记录行的前后镜像，重放是"覆盖"语义，天然幂等。代价是日志体积变大。

**Q: 两阶段提交具体解决什么问题？没有它会怎样？**

解决 redo（引擎层）与 binlog（Server 层）两个独立持久化点的**原子性**。没有它：先写 redo 后写 binlog，崩溃在中间 → 主库有数据、binlog 没有 → 从库缺数据；先写 binlog 后写 redo，崩溃在中间 → 主库回滚、binlog 已发出 → 从库多数据。两种都是主从分叉，且分叉后**无法自动修复**。

**Q: 崩溃在 prepare 之后、binlog 写入之前，会怎样？**

InnoDB 恢复时发现事务处于 PREPARED，查询 binlog 发现**没有**对应事务 → **回滚**。主库回滚、binlog 没有、从库也没执行 → 三方一致。

**Q: 崩溃在 binlog 写入之后、redo COMMIT 之前，会怎样？**

InnoDB 恢复时发现事务处于 PREPARED，查询 binlog 发现**有完整的对应事务**（XID 匹配）→ 说明 Server 层已经提交了它，从库也会执行 → 必须 **提交**。保证已提交数据不丢，且主从一致。**这就是 2PC 的核心价值：恢复时的决策依据是"binlog 是否完整"。**

**Q: 为什么恢复时以 binlog 为准？**

因为 binlog 已经流出去了，下游（从库/订阅方/备份）可能已消费。主库单方面回滚会造成分叉，而分叉无法自动修复。跟随 binlog 是把不一致概率降到最低的策略。

**Q: redo 和 undo 都是"日志"，区别在哪？**

Redo 是**物理**日志（页的字节修改），**幂等**（靠 LSN 判断），用于崩溃恢复，循环写；Undo 是**逻辑**日志（逆操作），**不幂等**，用于回滚 + MVCC 版本链，追加写并由 purge 回收。一个事务提交时，redo 记录"做了什么"，undo 记录"怎么撤销"。

**Q: 什么是组提交？为什么它能提升吞吐？**

把多个事务的日志攒成一批，一次 fsync 写盘，让这批事务一起生效。fsync 是昂贵的物理操作，串行化后吞吐上限就是 1/fsync 时间。组提交把 N 次 fsync 合并成约 1 次，吞吐提升接近 N 倍。Redo 侧靠 leader/follower + LSN 比较实现；binlog 侧靠 flush/sync/commit 三阶段 + `binlog_group_commit_sync_delay` 实现。

**Q: `innodb_flush_log_at_trx_commit` 和 `sync_binlog` 怎么配？**

两个参数分别控制 redo 和 binlog 的刷盘强度。`1/1` = 最强持久性（MySQL 崩溃零丢失），代价是两次 fsync 串行；`1/N` = redo 每次 fsync、binlog 每 N 次 fsync；`2/N` = 都不严格 fsync，依赖 OS，MySQL 进程崩溃不丢、OS 崩溃可能丢 1 秒。**生产默认 1/1**；要提性能且能接受风险时用 `2/N` 并配合硬件电池缓存（BIOPS 卡）。

**Q: MySQL 8.0 的复制元数据为什么改成表？**

旧的 `master.info`/`relay-log.info` 是普通文件，更新不是事务性的（进程崩溃可能写坏），也不便于监控和备份。8.0 改成系统表后：更新是事务性的（元数据表的写入走 InnoDB 事务）、可以被 `mysql` 库的备份覆盖、可以被 `performance_schema`/监控查询。**8.4 起该开关机制（`master_info_repository` / `relay_log_info_repository`）已被移除，复制元数据固定存系统表**；表名在 9.2 上是 `mysql.slave_master_info` / `slave_relay_log_info` / `slave_worker_info`（8.0 是 `source_log_info` / `relay_log_info` / `replica_log_info`）。

**Q: binlog 里有未提交的事务吗？**

没有"未提交"的事务，但 binlog 的写入时点在 **prepare 之后、commit 之前**。所以从"binlog 内容"看，一个事务的 Row Event 和 COMMIT Query 事件是一起写完的。真正的问题是"redo 的 COMMIT 标记还没写就崩溃了"——此时 binlog 里已有完整事务，恢复时按 2PC 规则提交它。

**Q: 崩溃恢复期间数据库可用吗？redo 重放要多久？**

恢复期间实例不可用（对外服务要等恢复结束）。恢复时间 ≈ 重放 redo 的时间 + 回滚未提交事务的时间，取决于 redo 量和脏页量。**redo 容量调大能减少 checkpoint 频率，但会拉长恢复时间**——这是一个必须显式权衡的取舍。生产上用主从 HA 来把"恢复期不可用"缩短到秒级。

## 6. 推导 / 手写题

### 题 1：两阶段提交的完整状态机推演

**题目**：设事务 T 的提交过程为 P1（写 redo PREPARED）→ P2（刷 redo）→ P3（写 binlog）→ P4（刷 binlog）→ P5（写 redo COMMIT）→ P6（释放锁）。请枚举在每一步之后崩溃时的恢复结果，以及主库 / binlog / 从库三方的状态。

> **解题思路**
>
> | 崩溃点 | redo 状态 | binlog 状态 | 恢复决策 | 主库数据 | binlog 内容 | 从库 | 三方一致？ |
> |---|---|---|---|---|---|---|---|
> | P1 后 | 未落盘（无 PREPARED 标记） | 无 | 直接回滚（redo 里根本没这条） | 无变化 | 无 | 无变化 | ✅ |
> | P2 后 | PREPARED 已落盘 | 无 | 查 binlog → 无 → **回滚** | 无变化 | 无 | 无变化 | ✅ |
> | P3 后（写 binlog 未刷盘） | PREPARED | OS page cache 有，**未持久化** | binlog 未持久化 → 无 → **回滚** | 无变化 | 无（崩溃丢了） | 无 | ✅ |
> | P4 后 | PREPARED | **已持久化且完整** | 查 binlog → **有完整 T** → **提交** | 有 T 的数据 | 有 T | 从库拉取后执行 T | ✅ |
> | P5 后 | COMMIT | 已持久化且完整 | 已是提交态，**正常启动** | 有 T | 有 T | 有 T | ✅ |
> | P6 后 | COMMIT | 已持久化 | 正常 | 有 T | 有 T | 有 T | ✅ |
>
> **关键观察**：
> 1. **P3 与 P4 之间崩溃**：binlog 内容在 OS page cache 里，MySQL 进程崩溃时 page cache 仍在（数据还在，**只是没 fsync**）；如果是操作系统崩溃，page cache 丢失 → binlog 没有 → 恢复时回滚。**这就是 `sync_binlog=0` 的风险点**：MySQL 崩溃不丢，OS 崩溃丢。
> 2. **回滚决策的唯一依据是"binlog 里有没有完整且 XID 匹配的 T"**。
> 3. **没有任何一种崩溃点会导致"主库有、从库没有"或"主库没有、从库有"**——这就是 2PC 达成的目标。
> 4. 反推：如果去掉 2PC（改成先写 redo COMMIT 再写 binlog），在 P5 后、P3 前崩溃 → 主库有数据、binlog 没有 → **从库缺数据**（分叉）。这正是不做 2PC 的灾难场景。

### 题 2：计算组提交对吞吐的提升

**题目**：某实例 `innodb_flush_log_at_trx_commit=1`、`sync_binlog=1`，实测单事务提交的 fsync 耗时为 1ms（redo fsync 0.5ms + binlog fsync 0.5ms），并发连接数分别为 1、10、100。请估算：
1. 无组提交时的提交 TPS。
2. 有组提交时的提交 TPS（假设 leader 每等待 1ms 攒一批，每批 10 个事务）。
3. 要达到 2000 TPS，需要多少并发连接？

> **解题思路**
>
> 1. **无组提交**：每个事务独立经历 2 次 fsync = 1ms，且 fsync 在全局串行（磁盘是共享资源）→ **TPS ≈ 1000**（1 秒 / 1ms）。并发连接数再多也没用，因为瓶颈是 fsync 的串行时间。
> 2. **有组提交（理想）**：一批 10 个事务只需 1 组 fsync（仍是 1ms，但覆盖 10 个事务）→ **TPS ≈ 10 × 1000 = 10000**。此时瓶颈转移到了别处（redo log 写入、binlog 写入、锁竞争）。
> 3. **要 2000 TPS**：
>    - 无组提交：需要 2000 × 1ms = 2 秒的并行 fsync —— 不可能，因为 fsync 是串行的。**所以必须靠组提交**。
>    - 有组提交：每批 10 个 → 每批 1ms → 每秒 1000 批 → 10000 TPS > 2000。满足。
>    - **反过来算**：如果只有 1 个并发连接（吞吐 1 TPS），要 2000 TPS 必须靠**单连接多事务的批处理**（即应用侧批量提交），而不是靠并发连接。**结论：组提交的批量大小由并发度决定，没有并发就没有组提交。**
> 4. **现实修正**：
>    - 上面的假设忽略了组提交自身也要消耗 leader 的排队时间（leader 要等所有 follower 到达）。真实公式是 `TPS = 批大小 / (1ms + 组提交延迟)`。
>    - `binlog_group_commit_sync_delay` 的作用正是：把"等 follower"的时间调优。延迟太大会降低单批的实时性，太小则批太小。**最优值要靠压测找**。
>    - 磁盘的 fsync 能力是硬上限（`Innodb_os_log_fsyncs` 可观测实际 fsync 速率），SSD/HDD 差异巨大。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| redo 与 binlog | "redo log 是 binlog 的一部分" | 两者**完全独立**：redo 属于 InnoDB 引擎层（物理日志），binlog 属于 Server 层（逻辑日志） | |
| redo 作用 | "redo log 是回滚日志" | redo 用于**崩溃恢复**（重做已提交操作）；undo 用于**事务回滚**（撤销未提交操作） | |
| WAL | "WAL 是指先写数据页再写日志" | WAL 是**先写日志再写数据页**，顺序是"日志先" | |
| 提交时刷盘 | "提交时会把所有脏页刷盘" | 只需保证 **redo 落盘**，脏页由后台异步刷（WAL 的直接收益） | |
| 2PC 目的 | "两阶段提交是为了保证 redo 和 binlog 顺序一致" | 是为了保证两者**要么都有、要么都没有**（原子性），防止主从分叉 | |
| 恢复决策 | "崩溃后一律回滚未提交事务" | PREPARED 状态的事务要看 **binlog 是否完整**：有 → 提交，没有 → 回滚 | |
| 以谁为准 | "恢复时以 redo 为准" | **以 binlog 为准**（binlog 已流出，下游可能已消费） | |
| redo 幂等 | "redo 重放会重复应用导致数据错乱" | redo 重放**幂等**：比较 redo 的 LSN 与页头的 PAGE_LSN，已应用则跳过 | |
| undo 幂等 | "undo 也是幂等的" | undo **不幂等**，重复回滚会出错，所以回滚过程本身要写 redo | |
| checkpoint | "checkpoint 是一个要写盘的检查点文件" | checkpoint 是一个 **LSN 水位线**，表示"此前的脏页都已刷盘"；checkpoint age 决定 redo 可回收空间 | |
| redo 空间 | "redo log 写满了会自动扩容" | redo 是**循环写**，空间固定；写满时通过**推进 checkpoint**（即刷脏页）来回收空间，表现为写入抖动 | |
| binlog 格式 | "STATEMENT 格式更省空间所以更好" | STATEMENT **不幂等**，主从可能分叉；生产用 ROW | |
| binlog 落盘 | "MySQL 崩溃时 binlog 可能丢" | MySQL 进程崩溃不丢（OS page cache 还在）；**操作系统崩溃/断电才丢** | |
| 组提交 | "组提交是应用层的批量提交" | 是**数据库层把多个事务的日志合并一次 fsync**，与应用批量无关 | |
| sync_binlog | "sync_binlog=0 也会丢 MySQL 崩溃的数据" | `sync_binlog=0` 时 **MySQL 崩溃不丢**（binlog 在 OS cache），**OS 崩溃才丢**；但 `innodb_flush_log_at_trx_commit=0` 时 MySQL 崩溃就丢 redo | |
| 复制元数据 | "8.0 的复制状态在 master.info 文件里" | 8.0 起改存**系统表**；**9.2 实测表名是 `mysql.slave_master_info` / `slave_relay_log_info` / `slave_worker_info`**（8.0 是 `source_log_info` / `relay_log_info` / `replica_log_info`） | |
| 复制元数据存储位置 | "8.0 可以用 `master_info_repository=FILE` 切回文件" | **8.4 起该变量已移除**，9.2 实测查不到；复制元数据固定存系统表 | |
| 复制状态命令 | "用 `SHOW MASTER STATUS` 看 binlog 位点" | **8.4 起被 `SHOW BINARY LOG STATUS` 取代，9.x 已移除旧写法**（实测 `SHOW MASTER STATUS` 报 1064） | |
| 8.0 语法 | "用 `CHANGE MASTER TO` 配置复制" | 8.0 用 `CHANGE REPLICATION SOURCE TO`；`START REPLICA`、`SHOW REPLICA STATUS` | |
| redo 容量 | "redo 调大恢复更快" | redo 调大 → checkpoint 频率低 → 写入更稳，但**崩溃恢复要重放更多 redo → 恢复更慢** | |
| binlog 有未提交事务 | "binlog 里有未提交事务的数据" | binlog 里只有**已提交事务**的完整内容（写入时点在 prepare 之后）；"未提交"的是 redo 的 COMMIT 标记 | |
| 组提交延迟 | "延迟越大吞吐越高" | 延迟让批更大，但会增加单事务延迟；低并发时是净损失，所以默认 0 | |
| 回滚日志回收 | "事务提交后 undo 立即删除" | 进入 history list，等 purge 确认没有活跃 read view 需要它才回收 | |
