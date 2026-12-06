# 主从复制与高可用（Replication / HA）

> 一句话本质：复制就是把主库的 binlog 搬运到从库重放，本质是"**异步搬运日志**"，所有高可用难题（丢数据、延迟、切换）都源于"异步"这三个字。

## 1. 是什么

### 1.1 复制的完整链路

```
┌──────────── 主库 (3307) ────────────┐         ┌──────── 从库 (3308) ────────┐
│                                      │         │                             │
│  客户端写入 ──► InnoDB ──► redo/binlog│         │                             │
│                       │              │         │                             │
│              Binlog Dump Thread ────┼────────►│  Receiver (IO Thread)       │
│              读取 binlog 文件        │  TCP    │      │ 写 relay log             │
│              按位点推送              │         │      ▼                      │
│                      │               │         │  Relay Log (relay-bin)      │
│                      │               │         │      │                      │
│                      │               │         │      ▼                      │
│                      │               │         │  Applier (Coordinator +    │
│                      │               │         │   Worker Threads)           │
│                      │               │         │      │ 重放 Row Event           │
│                      │               │         │      ▼                      │
│                      │               │         │  从库数据文件 (ibd)         │
└──────────────────────────────────────┘         └─────────────────────────────┘
```

**三个关键角色**：

| 角色 | 线程 | 职责 | 出问题时的表现 |
|---|---|---|---|
| **Dump** | 主库 `Binlog Dump Thread`（每个从库一个） | 读 binlog 并按位点推送给从库 | 主库 binlog 被 purge → 从库报 "找不到 binlog" 而中断 |
| **Receiver / IO Thread** | 从库 `Receiver` | 从主库拉 binlog，**原封不动写入 relay log** | 网络断 → IO 线程重连，从库继续应用已缓存的 relay log |
| **Applier / SQL Thread** | 从库 `Coordinator` + `Worker` | 读 relay log，重放 Row Event 到从库数据文件 | relay log 应用完但 IO 线程断了 → "假死"（IO=Connecting，SQL=Yes） |

**关键理解：relay log 是"从库的 binlog"**。从库先完整接收，再重放，这样即使重放很慢，IO 线程也能继续接收，**保证 binlog 不丢**。

**两个线程状态的组合（排查复制断连的标准套路）**：

| `Replica_IO_Running` | `Replica_SQL_Running` | 含义 |
|---|---|---|
| Yes | Yes | 正常 |
| No | Yes | IO 断了（网络/主库 binlog 被清理）→ 从库停在原地，数据不更新 |
| Yes | No | SQL 线程出错（重放失败，如主从数据不一致）→ **危险**，需要手工介入 |
| Connecting | Yes | 重连中 |
| No | No | 完全中断 |

### 1.2 三种复制模式

| 模式 | 主库提交是否等从库 | 数据丢失风险 | 延迟 | 典型场景 |
|---|---|---|---|---|
| **异步复制 (Async)** | 不等（写完 binlog 就返回客户端） | **有**（主库宕机时从库可能缺最后几个事务） | 低 | 读写分离、备份从库 |
| **半同步复制 (Semi-Sync)** | 至少等 N 个从库**收到并落盘**（ACK） | 极小（最多丢"已 ACK 但主库未落盘"的部分，取决于 ack 时机） | 略高 | 对一致性敏感的金融场景 |
| **组复制 (Group Replication)** | 多数派确认 | 需仲裁，脑裂风险 | 较高 | 官方 MGR / InnoDB Cluster |

**半同步的细节（重要）**：

- 半同步保证的是"**binlog 已传到从库并写入 relay log**"，**不等于从库已重放**。所以半同步**并不能消除复制延迟**，它解决的是"主库挂了会不会丢数据"。
- 半同步插件有超时（`rpl_semi_sync_source_timeout`，默认 10 秒）。超时后**自动降级为异步复制**（这非常关键——它意味着半同步在超时后不再提供保护）。
- 8.0.26 起半同步参数改名为 `rpl_semi_sync_source_*` / `rpl_semi_sync_replica_*`（旧的 `rpl_semi_sync_master_*` 已废弃）；不同版本行为可能不同，以官方文档为准。
- 半同步下如果**没有任何从库连接**（`rpl_semi_sync_source_wait_no_slave=ON`，默认），主库会认为"没有从库可等"，直接降级为异步提交以避免业务被拖死。

**半同步下的"假同步"问题**：如果从库收到 binlog 但**IO 线程卡住**（网络慢/磁盘慢），主库仍然会等超时。这时需要监控 `Rpl_semi_sync_source_yes_tx`（成功等待的次数）与 `Rpl_semi_sync_source_no_tx`（降级次数）——**`no_tx` 持续增长就说明半同步已经降级**，保护失效。

### 1.3 GTID

**GTID (Global Transaction Identifier)** = `server_uuid:transaction_id`，全局唯一标识一个事务。

本环境已开启（`--gtid-mode=ON --enforce-gtid_consistency=ON`）。

| 维度 | 基于位点（File/Position） | 基于 GTID |
|---|---|---|
| 主库切换后定位 | 人工计算新位点，容易错 | **自动定位**（`SOURCE_AUTO_POSITION=1`） |
| 故障切换 | 需要人工干预 | 从库可以直接指向新主 |
| 跳过已执行事务 | 需要手工跳过 | GTID 集合自动去重 |
| 事务依赖 | 无法表达 | 可表达事务间依赖（并行复制用） |
| 兼容性 | 通用 | 需要 5.6+ |

**`enforce_gtid_consistency` 的约束**（会导致语句被拒绝）：
- 不能在事务中混用事务表和非事务表（如 InnoDB + MyISAM）；
- 不能使用 `CREATE TABLE ... SELECT`；
- 不能在事务中修改非事务表。

**GTID 集合（Executed_Gtid_Set）**：每个实例记录自己已执行的所有 GTID。从库向主库请求 binlog 时，主库根据从库的 GTID 集合决定从哪里开始发。

**相关状态变量**：

```sql
SHOW VARIABLES LIKE 'gtid_mode';
SHOW VARIABLES LIKE 'enforce_gtid_consistency';
SELECT @@global.gtid_executed;         -- 本实例已执行的 GTID 集合
SELECT @@global.gtid_purged;           -- 已从 binlog 中清理掉的 GTID
```

### 1.4 并行复制

**问题**：从库的 Applier 如果是单线程，回放速度远低于主库的写入速度，延迟必然累积。

**并行复制的三个层次**：

1. **并行 Worker 数量**：`replica_parallel_workers`（8.0 默认 4）。Coordinator 负责分配事务，Worker 并行回放。
2. **并行类型 `replica_parallel_type`**：决定哪些事务可以并行。

| 类型 | 含义 | 特点 |
|---|---|---|
| **LOGICAL_CLOCK** | 按事务的"逻辑时钟"（提交时间戳）分组，同组内可并行 | 兼容性最好，但需要事务之间"没有依赖" |
| **WRITESET** / **WRITE_SET** | 按**行冲突**检测：两个事务写同一行则不能并行 | 并行度更高。MySQL 8.0.26 引入 `WRITESET`，8.0.27 改名 `WRITE_SET`；**8.0.27+ 支持这个类型，但 9.2 实例实测默认仍是 `LOGICAL_CLOCK`**——**以本实例 `@@replica_parallel_type` 为准**，不要假设默认就是 WRITE_SET |
| **DEPENDENCY** | 按 binlog 的依赖关系（commit_order / writeset）并行 | 8.0.27+ 的内部实现 |

**并行复制的前提条件**（非常容易被忽略）：

- **表必须有主键或唯一索引**：没有主键的表，从库无法确定"改的是哪一行"，只能逐行匹配比对，**并行度直接归零**且极慢。
- 主库上使用 ROW 格式（ STATEMENT 格式无法并行重放）。
- 事务之间不能有显式依赖（如 `LOCK TABLES`）。

**相关参数**：

| 参数 | 默认 | 说明 |
|---|---|---|
| `replica_parallel_workers` | 4（实测） | 并行 worker 数，设为 0 = 关闭并行复制 |
| `replica_parallel_type` | `LOGICAL_CLOCK`（9.2 实测） | 并行类型；`WRITE_SET` 需要 8.0.27+，**但 9.2 内建默认仍是 `LOGICAL_CLOCK`** |
| `replica_preserve_commit_order` | ON（8.0.27+） | 保证从库上的事务**提交顺序**与主库一致。关闭它能提高并行度，但会破坏"从库上先后提交的事务，主库上也是先后提交的"这一保证——**对依赖事务顺序的业务（如先写主表再写日志表）会有影响** |
| `binlog_transaction_dependency_tracking` | **9.2 已移除** | 8.0.26+ 用于记录事务间依赖信息（8.0.27 起被 `replica_parallel_type` 取代并标记废弃）；**9.2 实测 `SHOW VARIABLES LIKE 'binlog_transaction_dependency_tracking'` 返回 0 行** |
| `replica_net_timeout` | 60 | IO 线程网络超时 |

### 1.5 主从延迟的成因

| 成因 | 机制 | 特征 |
|---|---|---|
| **大事务** | 主库一个事务改百万行 → binlog 巨大 → 从库单次回放要几十秒 | 延迟突然尖刺后恢复 |
| **无主键表** | ROW 格式下，从库靠"逐行匹配"定位变更的行，**没有主键就是全表扫描** | 某张表的复制极慢，`Rows_examined` 巨大 |
| **从库硬件差** | 从库磁盘慢、CPU 少 | 持续性延迟 |
| **从库上有长事务/大事务** | 从库自己在跑批量任务，占用 IO | 从库 `SHOW PROCESSLIST` 有长查询 |
| **从库单线程回放** | `replica_parallel_workers=0` 或并行度不足 | 稳态延迟持续增长 |
| **DDL** | DDL 在主从上都要执行，且 DDL 会阻塞后续复制 | 延迟尖刺 + 长时间不恢复 |
| **主库 binlog 太大** | ROW 格式 + 大事务 | 回放慢 |
| **网络/relay log 落盘慢** | relay log 写到磁盘慢，IO 线程跟不上 | `Replica_IO_Running=Yes` 但延迟大 |
| **从库表结构与主库不一致** | 回放报 1032/1054 错误，SQL 线程停止 | **延迟一直增长且不恢复** |
| **主库有热点锁等待** | 主库上大事务持锁，binlog 迟迟不提交 | 主库先卡，从库后卡 |

### 1.6 延迟排查命令

**第一步：`SHOW REPLICA STATUS`（最全面）**

```sql
SHOW REPLICA STATUS\G
```

关键字段：

| 字段 | 含义 | 怎么用 |
|---|---|---|
| `Replica_IO_Running` | IO 线程状态 | `No` → 网络/主库 binlog 问题 |
| `Replica_SQL_Running` | SQL 线程状态 | `No` → 回放报错，看 `Last_SQL_Error` |
| `Seconds_Behind_Source` | 延迟秒数 | **只是估算**，不是精确值。主库无活跃事务时它可能显示 0 但实际有延迟 |
| `Replica_SQL_Running_State` | SQL 线程当前状态描述 | 出现 `Coordinator` / `Applying transaction` 说明在回放；停在某个 `Waiting for ...` 说明被阻塞 |
| `Last_IO_Error` / `Last_SQL_Error` | 最近的错误 | 复制中断的根因 |
| `Executed_Gtid_Set` | 已执行的 GTID | 排查重复/遗漏 |
| `Seconds_Behind_Source` = 0 但数据不一致 | — | 说明 IO 线程已拉完，只是 SQL 线程没应用完 |

**第二步：并行复制的 worker 状态（8.0）**

```sql
SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_NUMBER, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_coordinator;

SELECT CHANNEL_NAME, WORKER_ID, THREAD_ID, SERVICE_STATE, LAST_APPLIED_TRANSACTION,
       LAST_APPLIED_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP
FROM performance_schema.replication_applier_status_by_worker;

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_NUMBER, LAST_ERROR_MESSAGE, LAST_QUEUED_TRANSACTION
FROM performance_schema.replication_connection_status;
```

**第三步：看从库在干什么**

```sql
SHOW FULL PROCESSLIST;   -- 从库上如果有长查询，会阻塞复制回放
```

**第四步：全局状态变量**

```sql
SHOW GLOBAL STATUS WHERE Variable_name IN (
  'Seconds_Behind_Master','Seconds_Behind_Source',
  'Slave_IO_State','Replica_IO_State',
  'Rsa_SSL_...'
);
SHOW GLOBAL STATUS LIKE 'Replica%';
```

**第五步：主库侧排查（大事务）**

```sql
-- 主库上找大事务
SELECT trx_id, trx_started, TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS secs,
       trx_rows_modified, trx_rows_locked, LEFT(trx_query, 100)
FROM information_schema.INNODB_TRX
ORDER BY trx_started;

-- 找出没有主键的表（复制并行度的隐形杀手）
SELECT table_schema, table_name
FROM information_schema.TABLES t
WHERE table_schema='dblab'
  AND table_type='BASE TABLE'
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS s
    WHERE s.table_schema=t.table_schema AND s.table_name=t.table_name
      AND s.seq_in_index=1 AND s.non_unique=0
  );
```

### 1.7 延迟治理方案对比表

| 方案 | 作用 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **补主键（消除无主键表）** | 根治 ROW 回放的逐行匹配 | 成本最低、收益最大；并行度直接提升 | 需要改表（但本环境 `users`/`orders` 都已有主键） | **首选** |
| **拆小事务** | 减少单个 binlog event 体积 | 同时缓解主库锁、主从延迟、undo 膨胀 | 需要改应用逻辑 | 通用 |
| **提高并行度** | `replica_parallel_workers` 调大 | 无需改代码 | 受从库 CPU/IO 限制；事务间有依赖时无效 | 从库资源富余时 |
| **WRITE_SET 并行** | 更细粒度的冲突检测 | 并行度显著高于 LOGICAL_CLOCK | 需要 8.0.27+ 并**显式设置** `replica_parallel_type='WRITE_SET'`（9.2 实例实测默认仍是 `LOGICAL_CLOCK`）；主库需记录 writeset（有一定开销） | 需要更高并行度时可显式切换 |
| **升级从库硬件** | 提升回放吞吐 | 简单直接 | 成本高 | 从库明显瓶颈时 |
| **半同步复制** | 保证不丢数据（**不解决延迟**） | 切换时数据完整 | 提交延迟上升；超时降级 | 对一致性敏感 |
| **中间件延迟读（ProxySQL / ShardingSphere）** | 延迟路由：延迟超阈值就不往该从库发读请求 | 业务无感，可动态调整 | 需要中间件；只解决"读到旧数据"的业务影响，不解决延迟本身 | 读写分离场景 |
| **业务层读主库** | 关键读直接打主库 | 最简单 | 主库压力大 | 强一致读 |
| **延迟复制 (`SOURCE_DELAY`)** | 让从库故意滞后 | 误删数据时可秒级恢复 | 不是治理手段，是恢复手段 | 备份容灾 |
| **避免 DDL 在高峰** | 减少尖刺 | 无成本 | 需要变更管理 | 通用 |

### 1.8 读写分离与中间件

| 中间件 | 定位 | 核心能力 | 适用 |
|---|---|---|---|
| **MHA** | 主从切换 | 监控主库、选主、VIP 切换、故障转移 | 老牌方案，Perl 实现，近年维护活跃度下降，新项目谨慎选择 |
| **Orchestrator** | 主从拓扑管理 | 自动拓扑发现、故障检测、优雅切换 | GitHub 项目，MySQL 生态常用 |
| **ProxySQL** | SQL 代理 | 连接池、读写分离、按 hostgroup 路由、查询规则改写、屏蔽故障节点 | 最常见的 MySQL 读写分离代理 |
| **ShardingSphere-Proxy** | 数据库中间件 | 读写分离 + 分库分表 + 分布式事务 | 需要分片能力时用它 |
| **ShardingSphere-JDBC** | JDBC 驱动形态 | 同上，应用内嵌 | 不希望多一跳网络时 |
| **MyCat** | 分库分表中间件 | 分片、分布式事务 | 存量项目较多 |

**ProxySQL 读写分离的核心配置思路**（概念说明）：

```
mysql_replication_hostgroups:
  (hostgroup_id=0, hostgroup_type='OFFLINE'/'READONLY', comment='主库组')
  (hostgroup_id=1, hostgroup_type='OFFLINE'/'READONLY', comment='从库组')

mysql_replication_lag:   -- 心跳检查到从库的延迟（秒）
  (hostgroup_id=1, max_replication_lag=30)     -- 延迟超过 30s 的从库被摘除

mysql_servers:   -- 把从库注册进来，hostgroup_id=1
mysql_query_rules:  -- 把 SELECT 路由到 hostgroup_id=1
```

**ShardingSphere 读写分离的思路**：`transactionalReadQueryStrategy`（允许主库读）、`loadBalancerAlgorithm`（ROUND_ROBIN / RANDOM / WEIGHTED）、以及"延迟阈值"——延迟超阈值的从库被摘除。

**MHA 的切换流程**（见 1.9）。

### 1.9 主库故障切换流程

**标准切换步骤**（MHA / Orchestrator 的通用模型）：

```
① 检测主库失联
   ├─ 连续 N 次 ping 失败 / 心跳超时
   └─ 排除网络抖动（从其它节点探测）

② 从候选从库中选新主（打分）
   ├─ 复制位点最靠前（binlog 位点 / GTID 集合最大）
   ├─ 数据最完整（无复制错误）
   ├─ 延迟最小
   └─ 避开有大事务 / 正在被 kill 的节点

③ 补齐差异（关键步骤，容易被忽略）
   ├─ 新主上停止其它从库的复制线程
   ├─ 等待新主把 relay log 应用完（保证不丢已接收的事务）
   ├─ 处理旧主上"已接收但未应用"的 relay log（若有）
   └─ 比较新主与旧主的 GTID 集合，确认新主不落后

④ 提升新主
   ├─ STOP REPLICA; RESET REPLICA ALL;
   ├─ SET GLOBAL read_only=OFF; SET GLOBAL super_read_only=OFF;
   ├─ 清理旧的中继日志信息
   └─ 如果开了 `rpl_semi_sync_source_enabled`，要在新主上开启半同步插件

⑤ 重配其它从库
   ├─ CHANGE REPLICATION SOURCE TO SOURCE_HOST='新主' ... SOURCE_AUTO_POSITION=1;
   ├─ START REPLICA;
   └─ 校验新拓扑的复制状态

⑥ 应用层切换
   ├─ VIP 漂移 / DNS 切换 / 中间件更新路由
   └─ 确认业务连接恢复

⑦ 修复旧主
   ├─ 旧主恢复后，以新主的从库身份重建复制
   ├─ 需要人工确认旧主上是否有未同步的事务
   └─ 数据冲突时以新主为准（业务层面核对）
```

**切换中最大的风险点**：
1. **选错新主**（选了一个位点落后的从库 → 丢数据）。缓解：用 GTID 集合严格比较。
2. **忘记关闭 `super_read_only`** → 新主还是只读，业务写入全失败。本环境的从库正是 `super_read_only=ON`。
3. **旧主脑裂**（旧主没死透，还在接受写入）→ 产生分叉。必须先确保旧主彻底不可写（防火墙/网络隔离）再提升新主。
4. **中间件缓存了旧拓扑** → 切换后连接仍打到旧主。需要中间件支持拓扑刷新或使用 VIP。

### 1.10 备份与恢复

| 备份方式 | 类型 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **mysqldump** | 逻辑备份 | 跨版本、可选表/行、结果可读可改 | 大库慢（单线程）、恢复慢 | 小库、schema 迁移、跨版本迁移 |
| **mysqlpump / mydumper** | 逻辑备份（并行） | 比 mysqldump 快 | 工具链小众 | 中等规模 |
| **xtrabackup (Percona)** | 物理热备 | 大库快、可在线备份、恢复快 | 只能同版本/大版本兼容、备份文件大 | 生产标准物理备份 |
| **文件系统快照** | 物理备份 | 极快 | 需要 XFS/EXT4 支持 snapshot、有脑裂风险 | 云环境 |
| **binlog (PITR)** | 增量 | 可恢复到任意时间点 | 依赖 binlog 完整保留 | 配合物理备份做时间点恢复 |

**mysqldump 关键选项**：

```bash
# 全量逻辑备份（InnoDB 一致性快照，不锁表）
mysqldump -h 127.0.0.1 -P 3307 -u root '''-proot123456''' \
  --single-transaction --quick --routines --triggers --events \
  --set-gtid-purged=OFF --default-character-set=utf8mb4 \
  dblab > dblab_dump.sql

# 恢复
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab < dblab_dump.sql
```

- `--single-transaction`：**InnoDB 下不锁表的一致性快照**（靠 MVCC），是生产备份的标配。
- `--quick`：逐行读取，避免大结果集撑爆内存。
- `--set-gtid-purged=OFF`：避免把本机的 GTID 写进备份文件（恢复到别的实例时会冲突）。
- `--master-data=2` / `--source-data=2`（8.0+）：把 binlog 位点/GTID 写进备份文件，**PITR 的关键**。

**物理备份 + PITR 的标准恢复流程**：

```
① 恢复最近的全量备份（xtrabackup）
        ↓
② 找到备份时的 binlog 位点（--source-data 记录）
        ↓
③ 重放该位点之后的 binlog，重放到误操作发生的时间点
        mysqlbinlog --start-position=... --stop-position=... mysql-bin.00000X | mysql ...
   或按时间：
        mysqlbinlog --start-datetime="2026-12-06 10:00:00" --stop-datetime="2026-12-06 10:30:00" mysql-bin.000001 | mysql ...
        ↓
④ 校验数据，切换业务流量
```

**误删数据的"秒级恢复"方案：延迟复制（Delayed Replication）**

8.0.26+ 支持在 `CHANGE REPLICATION SOURCE TO` 中指定 `SOURCE_DELAY=<秒>`，让从库**故意滞后** N 秒再应用事务。

```sql
-- 在从库上
STOP REPLICA;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='mysql', SOURCE_PORT=3306,
  SOURCE_USER='repl', SOURCE_PASSWORD='repl123456',
  SOURCE_AUTO_POSITION=1,
  SOURCE_DELAY=3600;              -- 滞后 1 小时
START REPLICA;
```

**用法**：误删数据发生在 10:00，从库滞后 1 小时意味着从库上还是 09:00 的数据。发现问题后立即：
```sql
STOP REPLICA;
SET GLOBAL SQL_SLAVE_SKIP_COUNTER = <跳过的 GTID 数>;  -- 8.0.26+ 改用 SOURCE_SKIP
START REPLICA;
```
跳到误操作之前的位置，把误操作前的数据导出来。

> `SOURCE_SKIP` / `SOURCE_SKIP_POS` 在 8.0.26+ 取代了旧的 `SQL_SLAVE_SKIP_COUNTER`。不同版本语法可能不同，以官方文档为准。

**关键前提**：延迟复制只对"误操作发生在延迟窗口内"有效；一旦从库应用到了误操作，延迟也救不了。所以延迟复制是**兜底手段**，主防线是 binlog 定期备份 + 审计。

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么复制是"传 binlog"而不是"传数据行"？** 传数据行需要应用层协议支持、无法表达"事务边界"、无法保证顺序、无法高效做增量。传 binlog（逻辑日志）是通用的：它天然包含事务边界和顺序，且与存储引擎解耦。代价是 ROW 格式的 binlog 体积大，且要求主从使用兼容的引擎。

**为什么要有 relay log，而不是从库直接应用主库推来的流？** 因为**接收速率**和**应用速率**不匹配。如果主库直连应用，主库推送速度会被最慢的从库拖住，影响主库写入。分离之后：主库推完就完（IO 线程独立），从库的应用慢只影响从库自己的延迟。**这是典型的"解耦 + 缓冲"设计**。

**为什么异步复制会有丢数据风险？** 因为主库返回"提交成功"给客户端时，只保证了"binlog 写到了本地磁盘"，**不保证任何从库收到**。如果主库此刻磁盘损坏、机房断电，这批事务就永久丢失了。

**为什么半同步能降低风险但不能消除？** 半同步等的是"从库收到并写入 relay log"。这比纯异步强得多（从库至少落盘了），但如果半同步插件超时降级（`Rpl_semi_sync_source_no_tx` 增长），保护就失效了。**半同步是一道"概率性"的防线，必须配合监控。**

**为什么并行复制需要主键？** 因为 ROW 格式的 Row Event 里存的是"改动的行的旧值（before image）"。从库应用时需要**定位到那一行**。有主键时可以直接用主键值定位（等值查找）；没有主键时，从库只能把整行数据与表里的每一行做比对（逐行匹配），这是 **O(表大小) 的操作**，且无法安全并行（不知道哪一行对应哪个事件）。**所以"每张表都要有主键"在复制场景下的价值远大于在单库场景下的价值。**

**为什么要用 GTID 而不是位点？** 因为位点是"物理位置"（哪个 binlog 文件的哪个偏移），主库切换后这个位置在新主上完全无意义，必须人工推算。GTID 是"逻辑标识"，主从之间比较"我有哪些、你 有哪些"就能自动找到差异点。**位点是"我在文件的哪个位置"，GTID 是"我做过哪些事"——后者才能跨故障切换。**

**为什么切换时必须先"补齐差异"？** 因为每个从库接收到的 binlog 可能不一样多（有的收到了 relay log 但没应用，有的连 relay log 都没收全）。选出的新主必须是**所有从库里数据最全的**，否则从它切过去就丢数据。等待 relay log 应用完就是在做这件事。

**为什么 `super_read_only` 要在切换时关闭？** `read_only=OFF` 只禁止普通用户写入，但 `super_read_only=ON` 连 `SUPER` 权限的用户也禁。本环境的从库正是 `super_read_only=ON`——**切换时忘记关闭它，新主会立刻变成只读，业务全量报错。**

## 3. 怎么用 / 边界与退化场景

**边界**

- MySQL 8.0 的复制语法：`CHANGE REPLICATION SOURCE TO` / `START REPLICA` / `STOP REPLICA` / `RESET REPLICA ALL` / `SHOW REPLICA STATUS`。旧的 `CHANGE MASTER TO` / `START SLAVE` 在 8.0 中已废弃。
- 从库 `super_read_only=ON` 时连 `root` 也写不进去（本环境即如此），做复制实验时要在**从库上**先 `SET GLOBAL super_read_only=OFF` 才能手工建复制。
- 半同步需要主从**都安装** `rpl_semi_sync` 插件（8.0 内置，8.4 起被移除并拆分，具体以官方文档为准）。
- `SOURCE_DELAY` 需要 8.0.26+。
- 复制是**单向**的；MySQL 不支持"多主环状复制"（MGR 是另一套东西）。
- 主库上 `binlog_expire_logs_seconds` 太短 → 从库还没拉完，binlog 被清理 → 复制断裂。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| 复制断裂 | `Replica_IO_Running=No`，报 "Could not find first log file name in binary log index file" | 主库 binlog 被 purge | 重新全量同步；调大 `binlog_expire_logs_seconds` |
| SQL 线程停止 | `Replica_SQL_Running=No`，报 1032/1054 | 主从数据不一致 | 跳过错误事务（`SOURCE_SKIP`）或重建从库；**不要盲目跳过** |
| 延迟持续增长 | `Seconds_Behind_Source` 一直涨 | 单线程回放 / 无主键表 / 大事务 | 查 `replication_applier_status_by_worker`；补主键；拆事务；加并行 |
| `Seconds_Behind_Source=0` 但数据旧 | 误导 | 该值是估算，主库空闲时会归零但 relay log 还没应用完 | 看 `Replica_SQL_Running_State` 和 worker 状态 |
| 切换后新主只读 | 写入全部报错 | `super_read_only` 没关 | `SET GLOBAL super_read_only=OFF` |
| 半同步降级 | `Rpl_semi_sync_source_no_tx` 持续增长 | 超时或无从库连接 | 查从库网络/磁盘；调大 `rpl_semi_sync_source_timeout`（但增大=保护变弱） |
| 中间件读到旧数据 | 用户反馈"数据没更新" | 从库延迟但仍在路由池里 | 配置延迟阈值，自动摘除 |
| 从库磁盘满 | 复制中断 | relay log 撑满磁盘 | 监控 relay log 目录；清理旧的 relay log |
| 脑裂 | 切换后数据分叉 | 旧主仍在接受写入 | 切换前先做网络隔离 |
| GTID 冲突 | 报错 "GTID_PURGED" | 备份/恢复带入了 GTID | 恢复时 `--set-gtid-purged=OFF`，或正确设置 `gtid_purged` |

## 4. 动手验证

### 组 1：搭建并检查复制拓扑

```bash
# 主库
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' -e "
SELECT @@server_id, @@gtid_mode, @@enforce_gtid_consistency, @@binlog_format;
SHOW BINARY LOG STATUS;
SELECT @@global.gtid_executed;
"
# 从库
mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' -e "
SELECT @@server_id, @@read_only, @@super_read_only;
SHOW REPLICA STATUS\G
"
```

> **版本差异（实测）**：`SHOW MASTER STATUS` 在 **8.4 起被 `SHOW BINARY LOG STATUS` 取代，9.x 已移除旧写法**——本环境 9.2 执行 `SHOW MASTER STATUS;` 直接报 `ERROR 1064 (42000) ... near 'MASTER STATUS'`。8.0 里旧写法仍可用但已 deprecated。

**预期观察**：主库 `server_id=1`、`gtid_mode=ON`、`binlog_format=ROW`；`SHOW BINARY LOG STATUS` 返回 `File` / `Position` / `Executed_Gtid_Set` 三列（当前是 `mysql-bin.000002`）；从库 `server_id=2`、`super_read_only=1`。`SHOW REPLICA STATUS` 中 `Replica_IO_Running=Yes`、`Replica_SQL_Running=Yes`（若已按 `scripts/setup-mysql-replica.sh` 搭好）。`Replica_IO_Running=No` 时看 `Last_IO_Error`。

**证明的结论**：复制拓扑的关键状态都能通过系统变量 + `SHOW REPLICA STATUS` 观测；GTID 已开启，可用 `SOURCE_AUTO_POSITION` 自动定位。

### 组 2：端到端验证同步

```bash
# 主库写入
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
INSERT INTO users (name, email, age, city) VALUES ('repl_probe','repl_probe@sqlforge.io',25,'北京');
SELECT id, name FROM users WHERE email='repl_probe@sqlforge.io';
"
sleep 2
# 从库读取
mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' dblab -e "
SELECT id, name FROM users WHERE email='repl_probe@sqlforge.io';
"
# 清理
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
DELETE FROM users WHERE email='repl_probe@sqlforge.io';
"
```

**预期观察**：主库返回新行的 id；从库在几秒内查到同样的 id。

**证明的结论**：复制链路（dump → relay log → applier）端到端可用；这是所有延迟/HA实验的基础。

### 组 3：制造并观测复制延迟

```bash
# 主库：制造一个大事务
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
BEGIN;
UPDATE orders SET amount = amount + 1 WHERE id <= 200000;
COMMIT;
"
# 立刻观察从库延迟
mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' -e "
SHOW REPLICA STATUS\G
"
```

**预期观察**：从库 `Seconds_Behind_Source` 出现明显数值（几秒到几十秒），`Replica_SQL_Running_State` 显示正在 `Applying transaction` 或类似描述；几秒后延迟回到 0。

**证明的结论**：大事务是延迟的主要成因之一；`Seconds_Behind_Source` 能反映正在回放的大事务。

### 组 4：并行复制的 worker 状态

```bash
mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' -e "
SHOW VARIABLES LIKE 'replica_parallel_workers';
SHOW VARIABLES LIKE 'replica_parallel_type';
SHOW VARIABLES LIKE 'replica_preserve_commit_order';

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_NUMBER, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_coordinator;

SELECT CHANNEL_NAME, WORKER_ID, THREAD_ID, SERVICE_STATE, LAST_APPLIED_TRANSACTION
FROM performance_schema.replication_applier_status_by_worker;
"
```

**预期观察**：`replica_parallel_workers` 为 4（8.0 默认）；**`replica_parallel_type` 为 `LOGICAL_CLOCK`（9.2 实例实测值，尽管 8.0.27+ 已支持 `WRITE_SET`，默认并不是它）**；`applier_status_by_worker` 中能看到 **4 个 worker（`WORKER_ID` 1~4）的 `SERVICE_STATE` 都是 `ON`**——`SERVICE_STATE` 只有 `ON`/`OFF`/`ERROR` 三种，它表示 worker 是否在正常工作，**不是**"正在等什么"。

> **别把两个"状态"混为一谈**：worker 当前在干什么（`Waiting for ...` / `Applying transaction`）要看 **`SHOW REPLICA STATUS` 的 `Replica_SQL_Running_State`**（或 `performance_schema.threads` 里 worker 线程的 `PROCESSLIST_STATE`），本环境实测是 `Replica has read all relay log; waiting for more updates`；`performance_schema.threads` 里 `NAME LIKE '%worker%'` 正好 4 行，与 `replica_parallel_workers=4` 对得上。

**证明的结论**：并行复制的 worker 并发状态可观测；如果 worker 数被设为 0，则退化为单线程回放。

### 组 5：无主键表的复制灾难（识别隐患）

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT t.table_name, t.table_rows
FROM information_schema.TABLES t
WHERE t.table_schema='dblab' AND t.table_type='BASE TABLE'
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS s
    WHERE s.table_schema=t.table_schema AND s.table_name=t.table_name
      AND s.seq_in_index=1 AND s.non_unique=0
  );
"
```

**预期观察**：本实验环境的 `users`/`orders`/`products` 等都有主键，查询**返回空集**。

**证明的结论**：所有表都有主键 → ROW 格式复制可以从库侧高效定位行 → 并行复制可用。如果这里返回了非空结果，那些表就是复制延迟的定时炸弹。

### 组 6：备份与 PITR

```bash
# 逻辑备份（mysqldump 客户端不在 PATH 时用完整路径）
"E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqldump.exe" -h 127.0.0.1 -P 3307 -u root '''-proot123456''' \
  --single-transaction --quick --source-data=2 --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 dblab > dblab_backup.sql

# 检查备份文件中的位点信息
Select-String -Path .\dblab_backup.sql -Pattern "CHANGE REPLICATION SOURCE|MASTER_LOG_FILE|MASTER_LOG_POS" -Context 0,2
```

**预期观察**：备份文件生成成功；能从中找到 `-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE=..., SOURCE_LOG_POS=...` 或对应的注释行。

**证明的结论**：`--source-data=2` 把 binlog 位点写进备份文件，是"全量备份 + binlog 重放"做 PITR 的必要前提；`--set-gtid-purged=OFF` 避免恢复时 GTID 冲突。

## 5. 面试追问链

**Q: 主从复制的三个线程是什么？各自负责什么？**

主库的 **Binlog Dump Thread**（每个从库一个连接一个）负责读取 binlog 并推送；从库的 **Receiver (IO Thread)** 负责接收并写入 **relay log**；从库的 **Applier (SQL Thread / Coordinator + Workers)** 负责读 relay log 并重放。分离 IO 与 SQL 的意义是：**接收速率与重放速率解耦**——重放慢只会造成延迟，不会造成 binlog 丢失（relay log 已经落盘了）。

**Q: 主库宕机会丢数据吗？**

异步复制**会**。主库提交成功只意味着 binlog 写入了主库本地磁盘，不保证从库收到。主库磁盘损坏或机房断电，未同步的事务就丢了。半同步把风险降到极低（等至少一个从库 ACK 并写入 relay log），但仍有超时降级的问题，且**半同步不解决延迟**。

**Q: 半同步保证了什么？没保证什么？**

**保证了**：至少 N 个从库收到了 binlog 并写入 relay log，主库才返回客户端提交成功 → 主库物理故障时数据基本不会丢。
**没保证**：① 从库已**重放**（延迟依然存在）；② 无从库连接时会自动降级为异步；③ 超时后会降级；④ 主库返回成功后主库自身宕机，数据仍可能只存在于从库（此时要把从库提升为主库）。**所以半同步要配合 `Rpl_semi_sync_source_no_tx` 监控降级次数。**

**Q: GTID 解决了什么问题？**

解决了**故障切换时的位点定位**问题。基于位点时，从库指向新主需要人工推算 binlog 文件名 + 偏移量，极其易错；GTID 通过"我执行过哪些事务"的集合来自动求差。附带好处是自动跳过已执行事务、复制拓扑重构更灵活。代价是每个事务要生成 GTID 并记录集合，且 `enforce_gtid_consistency` 限制了部分 SQL。

**Q: 为什么并行复制要求表必须有主键？**

因为 ROW 格式的 Row Event 记录的是**行的旧值（before image）**，从库必须定位到"那一行"。有主键时可以直接用主键等值定位；没有主键时只能把事件里的每一列和表里的每一行逐列比对（MySQL 5.6 之前的 ` slave_rows_search_algorithms` 行为），复杂度 O(表行数)，并且无法安全地并行（无法确定对应关系）。**所以主键缺失会让复制从"秒级"变成"小时级"。**

**Q: `Seconds_Behind_Source` 准确吗？**

**不准确**，只是一个估算。它基于"从库 IO 线程已接收到的位点"与"SQL 线程已应用到的位点"的差值推算。主库没有活跃事务时它可能显示 0，但 relay log 里还堆着未应用的事件（此时实际有延迟）；反过来大事务回放时它也可能显示得很不准。**判断延迟要结合 `Replica_SQL_Running_State` 和 `replication_applier_status_by_worker`。**

**Q: 主库切换时怎么选新主？**

按优先级打分：① 复制位点/GTID 集合最靠前（数据最全）；② 没有复制错误；③ 延迟最小；④ 资源充足。**选定后必须等它把 relay log 应用完，再与其他从库比较 GTID 集合确认不落后**，然后才能提升。选错新主 = 丢数据，这是切换中最高危的失误。

**Q: 为什么切换新主前要停止其它从库的复制？**

因为新主提升后，其它从库要指向它。如果它们还在从旧主拉数据，会把旧主的 binlog 应用到一个已经切换的拓扑里，造成混乱。**正确顺序是：停止所有从库复制 → 提升新主 → 重配从库指向新主 → 启动复制。**

**Q: `super_read_only` 和 `read_only` 的区别？为什么切换时容易踩坑？**

`read_only=ON` 禁止普通用户写入，但拥有 `CONNECTION_ADMIN`/`SUPER` 权限的用户仍可写；`super_read_only=ON` 连这些用户也一并禁止（它是 `read_only` 的加强版：一旦 `super_read_only=ON`，`read_only` 会被强制置为 ON，所以关的时候**两个都要显式关掉**）。**本环境的从库正是 `super_read_only=ON`**（实测 `@@read_only=1`、`@@super_read_only=1`）——切换时如果只关 `read_only` 而忘了 `super_read_only`，新主仍然只读，表现为"切换完成但业务全部写入失败"。

> **别把 `offline_mode` 和 `super_read_only` 混为一谈**：`offline_mode` 是 9.2 里另一个独立的系统变量（实测存在，默认 `OFF`，用于把实例置为离线模式），**`super_read_only` 从来没有被"改名"成它**。8.0.26 在复制侧真正新增的是 `SOURCE_DELAY`（延迟复制）与 `SOURCE_SKIP`（跳过指定 GTID），与只读开关无关。

**Q: 怎么解决复制延迟？按优先级说。**

① **补主键**（无主键表是头号杀手，成本最低）；② **拆小事务**（大事务是第二大杀手）；③ **提高并行度**（`replica_parallel_workers`、WRITE_SET 类型）；④ **升级从库硬件**；⑤ **中间件延迟路由**（延迟超阈值的从库自动摘除，避免业务读到旧数据）；⑥ **关键读走主库**。半同步解决的是丢数据，不是延迟，不要混淆。

**Q: 读写分离有什么坑？**

① **读到旧数据**（从库延迟）——用延迟阈值 + 强制走主库解决；② **写完立刻读不到**（同一请求的读落到从库）——**写后读一致性**：同一连接的读走主库，或按用户/会话路由，或写后带 token 强制读主；③ **主从切换瞬间的连接风暴**——中间件要支持故障摘除 + 快速重连；④ **事务跨主从**——事务必须整体路由到同一节点；⑤ **延迟从库被当成健康节点**——心跳检查要包含复制延迟。

**Q: `mysqldump --single-transaction` 是什么原理？会锁表吗？**

InnoDB 下通过一个一致性读（MVCC 快照）在**一个事务内**读完所有数据，**不加任何锁**，不阻塞写入。所以它对 MyISAM 表无效（会锁表），且不能保证非事务表的一致性。代价是：这个事务会一直持有 read view，可能阻塞 purge，导致备份期间 undo 膨胀。

**Q: 什么是 PITR？怎么实现？**

Point-In-Time Recovery，恢复到任意时间点。实现 = **全量备份 + binlog 连续归档**：先用物理备份（或 mysqldump）恢复到备份时刻，再用 `mysqlbinlog` 按 `--start-datetime/--stop-datetime` 或 `--start-position/--stop-position` 重放备份之后的 binlog 到目标时刻。前提是 binlog 完整保留、`ROW` 格式（能精确重放），且 `mysqlbinlog` 的时区与服务器一致。

**Q: 误删了数据，从库上能救回来吗？**

**能，但只有开启延迟复制才有戏**：8.0.26+ 的 `SOURCE_DELAY=3600` 让从库滞后 1 小时，误操作后从库上还是 1 小时前的数据，可以用 `SOURCE_SKIP` 跳过误操作对应的 GTID 后把数据导出来。**前提是误操作发生在延迟窗口内**；如果没有延迟复制，只能靠备份 + binlog 重放（分钟级到小时级）。

## 6. 推导 / 手写题

### 题 1：主从延迟的定量分析

**题目**：从库使用 `replica_parallel_workers=4`，`replica_parallel_type=LOGICAL_CLOCK`。主库有一个事务更新 100 万行（耗时 30 秒），主库平时写入 5000 TPS。问：
1. 这个大事务会让从库延迟多少？
2. 如果表 `orders` 没有主键，会怎样？
3. 如果把并行度调到 16，能解决吗？

> **解题思路**
>
> 1. **延迟估算**：大事务的 binlog 是一个巨大的 Row Event 集合。**关键点：一个大事务内部不能被并行拆分**（并行复制的粒度是"事务"，不是"行"）。所以 4 个 worker 也只能有 1 个在回放这个大事务，其余 3 个空闲（因为后续事务依赖它）。
>    - 若从库回放速度约为 2 万行/秒（保守估计），100 万行需要 **50 秒**。
>    - 延迟 ≈ 50 - 30（主库已经花了 30 秒生成） ≈ **20 秒以上**，期间该大事务之后的所有事务都被阻塞在 relay log 队列里。
>    - **结论：大事务导致的延迟靠调并行度解决不了，只能靠拆事务。**
> 2. **没有主键**：ROW 格式下从库无法定位行，只能逐行匹配。100 万行的表，每个 Row Event 都要扫描 100 万行做比对 → 复杂度从 O(n) 变成 **O(n²)**，实际执行时间可能是数小时。这是最经典的"从库卡死"故障。
> 3. **并行度调到 16**：**解决不了**。原因同 1——大事务是单个事务，无法拆分；而且无主键时**根本无法并行**（连哪一行对应哪个事件都不知道）。并行度只在"多个互相独立的小事务"场景下有效。
> 4. **正确的治理动作**：
>    - 立刻：把大事务拆成 20 个 5 万行的小事务（每 5 万行一个事务），这样从库可以并行回放，延迟降到原来的 1/N。
>    - 根因：给表补主键（`ALTER TABLE orders ADD PRIMARY KEY (id)` 或建带主键的新表迁移）。
>    - 监控：把"大事务"（`trx_rows_modified` 超过阈值）列为复制延迟的告警项。

### 题 2：设计一次完整的主库故障切换（含回滚）

**题目**：MySQL 一主两从（主 A，从 B、C），中间件 ProxySQL 负责读写分离。某天 A 的磁盘损坏，主库不可用。设计切换方案，要求：数据不丢、能回滚、切换时间 < 30 秒。

> **解题思路**
>
> **T+0s 检测**
> - ProxySQL 的 monitor 心跳检测到 A 不可用（连续 3 次心跳失败），**先把 A 从 hostgroup 中摘除（标记为 SHUNNED）**，停止向 A 发送新查询——**这一步防脑裂**。
> - 同时通过 MySQL 协议对 A 做 `SELECT 1` 探测（区分"网络故障"和"MySQL 挂了"）。
>
> **T+5s 选新主**
> - 对 B、C 执行 `SHOW REPLICA STATUS`，比较三个指标：
>   - `Executed_Gtid_Set` 的集合大小/包含关系（**最关键**：选 GTID 集合最大的那个）。
>   - `Replica_SQL_Running=Yes`。
>   - `Seconds_Behind_Source`。
> - **若 B 的 GTID 集合 ⊇ C 的 GTID 集合**，选 B；反之选 C。
> - **若两者 GTID 集合相同**，选延迟更小、磁盘更健康的那个。
>
> **T+8s 补齐差异**
> - 在选出的新主 B 上执行 `STOP REPLICA;`（停止其它从库方向的复制接收）。
> - 确认 B 已把 relay log 应用完：`SHOW REPLICA STATUS` 中 `Replica_SQL_Running_State` 不是停在某个 Applying，且 `Executed_Gtid_Set` 已包含从 A 收到的全部。
> - **风险点**：A 挂掉前可能有 binlog 已经发出但 B 还没收到 → 这部分数据永久丢失。**这就是异步复制的固有风险，只能靠半同步降低。**
>
> **T+10s 提升 B 为主**
> ```sql
> -- 在 B 上执行
> STOP REPLICA;
> RESET REPLICA ALL;
> SET GLOBAL super_read_only = OFF;
> SET GLOBAL read_only = OFF;
> -- 若使用半同步，启用半同步插件（8.0.26+ 名称 rpl_semi_sync_source_*）
> ```
> - **务必检查 `super_read_only`**：本环境从库默认是 ON。
>
> **T+15s 重配 C**
> ```sql
-- 在 C 上执行
STOP REPLICA;
RESET REPLICA ALL;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='B的地址', SOURCE_PORT=3306,
  SOURCE_USER='repl', SOURCE_PASSWORD='repl123456',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
```

**T+20s 应用层切换**
- ProxySQL 更新 hostgroup：把 B 从从库组移到主库组，把 A 和 C 标记为 SHUNNED。
- 验证：ProxySQL 的 `SELECT * FROM monitor.hosts` 中 B 的 status 应为 `ONLINE` 且 hostgroup 是主库组。
- 应用侧做一次健康检查写读。

**T+25s 回滚方案**
- **保留 A 的磁盘快照/云盘快照**（这是回滚的关键）。如果切换后发现数据有问题（选错了新主、或业务发现缺失数据）：
  - 停止业务写入 → 把 A 从快照恢复 → 校验 A 的 `Executed_Gtid_Set` → 重新做一次切换（这次选 A）。
  - 或者：从新主 B 上反向重建 A（`CHANGE REPLICATION SOURCE TO SOURCE_HOST='B'`），但 **A 上有未同步的数据会冲突**，需要人工比对。
- **因此切换的正确姿势是"先做快照，再切换"**。没有快照就没有回滚能力——这是运维方案里最容易被忽略、但代价最大的一步。

**方案评审要点**（面试时讲这几点）：
1. 摘除旧主（防脑裂）**先于**提升新主。
2. 选新主用 GTID 集合，不用位点、不用"延迟小"。
3. 提升后立刻关 `super_read_only`。
4. 切换前必须有旧主的快照/备份，否则不可回滚。
5. 异步复制下"最后几个事务丢失"是无法完全避免的，只能用半同步降低概率。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 主从延迟与半同步 | "开了半同步就没有延迟了" | 半同步解决的是**丢数据**（等从库 ACK 落盘），**不解决延迟**；从库仍可能滞后很久 | |
| `Seconds_Behind_Source` | "这个值准确反映延迟" | 是**估算值**；主库空闲时可能显示 0 但 relay log 还没应用完 | |
| 主键 | "主键只是为了查询快" | 主键在**复制**场景下决定从库能否高效定位行、能否并行回放；无主键可导致复制从秒级退化到小时级 | |
| 并行复制 | "并行度调大就能追上" | 并行粒度是**事务**；大事务无法拆分，加大并行度无效 | |
| GTID | "GTID 是取代 binlog 文件名的" | GTID 与位点是**互补**的：位点定位"在哪个文件哪一行"，GTID 定位"做过哪些事务"，跨故障切换靠 GTID | |
| relay log | "relay log 就是从库的 binlog" | 概念上相似，但 relay log 是**从库本地**的暂存，格式与 binlog 一致但用途是缓冲 | |
| 切换选主 | "选延迟最小的从库" | 选 **GTID 集合最全**的从库；延迟小但缺数据的从库不能选 | |
| 切换顺序 | "先把从库指向新主，再提升新主" | 必须**先提升新主，再重配从库**；顺序反了会造成复制混乱 | |
| `super_read_only` | "关掉 `read_only` 就行" | 从库默认 `super_read_only=ON`，必须**两个都关**（本环境即此配置） | |
| 脑裂 | "主库挂了直接切从库就行" | 切换前必须**确保旧主不可写**（摘除 + 网络隔离），否则旧主继续接受写入造成分叉 | |
| 异步复制 | "异步复制不会丢数据" | 主库提交成功不代表从库收到；主库磁盘损坏会丢最后几个事务 | |
| 半同步降级 | "半同步一定不会丢" | 有超时降级（`rpl_semi_sync_source_timeout`）和无从库降级；必须监控 `Rpl_semi_sync_source_no_tx` | |
| 读写分离 | "读写分离只是为了扩展读" | 读写分离引入**读旧数据、写后读不到、主从切换连接风暴、跨节点事务**四大新问题 | |
| mysqldump | "mysqldump 会锁表" | InnoDB 下 `--single-transaction` **不锁表**（靠 MVCC）；对 MyISAM 才会锁表 | |
| PITR | "有 binlog 就能恢复到任意时间点" | 需要**全量备份 + binlog 连续归档 + mysqlbinlog 重放**，三者缺一不可 | |
| 延迟复制 | "开了延迟复制就万无一失" | 只对**延迟窗口内**的误操作有效；超过窗口就救不回 | |
| 8.0 语法 | "8.0 用 `CHANGE MASTER TO`" | 8.0 用 `CHANGE REPLICATION SOURCE TO` / `START REPLICA` / `SHOW REPLICA STATUS` | |
| 复制元数据 | "复制状态在 master.info 文件" | 8.0 起改存**系统表**；**9.2 实测表名是 `mysql.slave_master_info` / `slave_relay_log_info` / `slave_worker_info`**（8.0 是 `source_log_info` / `relay_log_info` / `replica_log_info`），可事务性更新 | |
| 复制状态命令 | "用 `SHOW MASTER STATUS` 看 binlog 位点" | **8.4 起被 `SHOW BINARY LOG STATUS` 取代，9.x 已移除旧写法**（实测 `SHOW MASTER STATUS` 报 1064） | |
| binlog 清理 | "binlog 保留 7 天是默认值" | 8.0 默认 `binlog_expire_logs_seconds` = 2592000（30 天）；不同版本不同，以当前实例为准 | |
| 复制方向 | "MySQL 支持多主复制" | 传统复制是**单向**的；MySQL 官方多主方案是 **Group Replication (MGR)**，机制完全不同 | |
| 复制指标 | "复制正常就是 `Seconds_Behind_Source=0`" | 还要看 `Replica_IO_Running` / `Replica_SQL_Running` / `Replica_SQL_Running_State` 三项 | |
