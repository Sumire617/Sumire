# 09 · 版本口径对照表（MySQL 5.7 / 8.0 / 9.2 × Redis 6.0 / 6.2 / 7.0 / 7.4）

> 目标：被追问"8.0 和 5.7 有什么区别""你用的什么版本"时，能答出**差异背后的设计原因**，而不是背版本号。
>
> 来源标记：
> - `【实测】` = 本机 MySQL 9.2.0（127.0.0.1:3307）/ Redis 7.4.2（127.0.0.1:6380）真实跑出来的输出，原文贴在第四节。
> - `【官方】` = 官方 release notes / 参考手册 / release blog，可点击溯源。
> - `【推断】` = 由前两者推导，未单独验证。
>
> 实验环境只读：本文件所有 MySQL 侧操作为 `SELECT` / `SHOW` / `EXPLAIN` / `performance_schema` 查询 + 临时表（`CREATE TEMPORARY TABLE` + `DROP TEMPORARY TABLE`）；锁实验用 `SELECT ... FOR UPDATE` + `ROLLBACK`，只加锁不写数据。Redis 侧只创建 `vmx:probe:*` 一次性探针键，用完 `DEL` 并确认 `DBSIZE` 回到 0。

---

## 一、怎么用这张表

这张表不回答"哪个版本更好"，只回答**同一句话在不同版本里还成不成立**。三种用法：

1. **查结论是否成立**——面经里看到"间隙锁必然冲突""索引一定失效""AOF 就是一个文件"这类说法，先在这里对版本、对口径；
2. **答版本追问**——被问"你用的什么版本"时，直接引用表中"面试怎么答"列，把版本号换成自己真实用过的；
3. **主动亮差异**——讲完结论补一句"这个在 5.7 是 XX，8.0 之后改成 YY，我实测过"，这是区分"背过"和"动手过"的最短路径。

> 用法边界：表里 9.2 / 7.4 两列是**本机实测**，5.7 / 8.0 / 6.x 三列是**官方文档口径**（本机没有这些实例）。面试时要说清楚哪部分是跑出来的、哪部分是查文档的，别把文档口径说成"我实测过"。

---

## 二、MySQL 版本对照主表

| 主题 | 5.7 | 8.0 | 9.2（本机实测） | 面试怎么答 |
|---|---|---|---|---|
| 默认认证插件 | `mysql_native_password` | `caching_sha2_password`（8.0.4 起为默认；8.0.34 起 native 标记弃用） | `information_schema.PLUGINS` 中只剩 `sha256_password`、`caching_sha2_password`；`mysql_native_password` **已不存在** | 认证方式换代后老驱动会报 `Authentication plugin 'mysql_native_password' cannot be loaded`；说"驱动和服务端版本要一起对齐"，不要只说"换个版本" |
| 认证插件配置变量 | `default_authentication_plugin` | 保留 + 8.0.27 起新增 `authentication_policy` | `@@default_authentication_plugin` 报 **1193 Unknown system variable**；只剩 `authentication_policy = *,,` | 变量名也换过，问 `@@default_authentication_plugin` 直接 1193，比 `SHOW MASTER STATUS` 的 1064 更隐蔽 |
| 默认字符集 / 排序规则 | `latin1` / `latin1_swedish_ci` | `utf8mb4` / `utf8mb4_0900_ai_ci` | 实测 `character_set_server=utf8mb4`、`collation_server=utf8mb4_0900_ai_ci`，库 `dblab` 同值 | 5.7 的 `utf8` 是"假 utf8"（最多 3 字节）；8.0 的 `utf8mb4_0900_ai_ci` 换成 UCA 9.0，比较规则结果可能和 5.7 不一致——排序规则变了等于索引顺序变了 |
| `utf8` / `utf8mb3` 别名 | `utf8`（= utf8mb3）可用 | 8.0.28 起 `utf8mb3` 标记弃用 | `information_schema.CHARACTER_SETS` 中**已无 `'utf8'` 行**，只有 `utf8mb3` / `utf8mb4`；建 `utf8mb3` 临时表 `SHOW WARNINGS` 为空 | 答"9.x 里 `utf8` 已是废弃别名，一律写 `utf8mb4`"；注意本机 9.2 建 `utf8mb3` 表**不再报弃用警告**（老笔记说会告警，是 8.0.x 的行为） |
| InnoDB redo log 容量 | `innodb_log_file_size` × `innodb_log_files_in_group`(32) | 8.0.30 起由 `innodb_redo_log_capacity` 统一管理 | 实测 `innodb_redo_log_capacity=67108864`（64MB），磁盘 `.runtime/mysql/data/#innodb_redo/` 下 **32 个 `#ib_redo*` 文件 × 2MB = 64MB**；`innodb_log_file_size=50331648`(48MB) 仍在但不决定文件大小，`innodb_log_files_in_group=2` 已名存实亡 | 8.0.30 的变化本质是"两个旋钮（文件大小 × 个数）合成一个旋钮（总容量）"，避免配错；调优只改 `innodb_redo_log_capacity` |
| 原子 DDL | 无 | 8.0 引入（`atomic-ddl.html`） | 【官方】本机只读约束下未做 DDL 验证 | 8.0 前 DDL 失败会留下半成品（表在、数据不在）；8.0 后 DDL 与数据字典同事务，要么全成功要么全回滚 |
| 窗口函数 / CTE | 无 | 8.0.2 引入 | 实测可用：`WITH ranked AS (SELECT id, age, ROW_NUMBER() OVER (PARTITION BY age ORDER BY id) rn FROM users ...) SELECT ...` 正常返回 | 5.7 做"分组内排名"只能自连接或存储过程模拟，8.0 后这类需求不用手写反连 |
| `EXPLAIN ANALYZE` | 无 | 8.0.18 引入 | 实测输出真实行数与耗时：`Filter: (users.age = 30) (cost=20969 rows=19911) (actual time=0.384..79.5 rows=4651 loops=1)` | 它是"真跑一遍"，`EXPLAIN` 只是估算；标准答法：先 `EXPLAIN` 看有没有走上索引，再用 `EXPLAIN ANALYZE` 看真实耗时和真实行数 |
| `EXPLAIN FORMAT=JSON` / `FORMAT=TREE` | 5.7 后期支持 `EXPLAIN FORMAT=JSON`，输出里**已有** `cost_info`（`query_cost` / `read_cost` / `eval_cost`） | 8.0.16 起新增 `EXPLAIN FORMAT=TREE`（官方口径）；`cost_info` 增补 `prefix_cost`、`data_read_per_join`、`used_columns` | 实测 JSON 含 `query_cost=5076.76`、`read_cost=3085.66`、`eval_cost=1991.10`、`prefix_cost=5076.76`、`data_read_per_join=17M`、`used_columns`、`using_index_for_skip_scan=true`；`EXPLAIN FORMAT=TREE` 输出 `Covering index skip scan on users using idx_city_age over age = 30` | 5.7 不是"看不到成本"，而是成本模型与输出维度更少；9.2 又加 `explain_json_format_version=2`（JSON 结构二次变化），做 SQL 解析工具必须锁版本，否则同一份代码 8.0/9.x 都要改 |
| 直方图统计 | 无 | 8.0 引入（`ANALYZE TABLE ... UPDATE HISTOGRAM`） | `information_schema.COLUMN_STATISTICS` 存在（列：`HISTOGRAM` / `SCHEMA_NAME` / `TABLE_NAME`） | 数据倾斜时用直方图代替全量统计；分布变了必须重新 ANALYZE，否则优化器拿着旧直方图算错基数 |
| 不可见索引 / `use_invisible_indexes` | 无 | 8.0 引入 | 实测 `@@optimizer_switch` 含 `use_invisible_indexes=off`；`information_schema.STATISTICS.IS_VISIBLE` 存在 | "灰度删索引"的安全网：先设 invisible 观察一段时间无慢查询，再真删 |
| 函数索引 | 无 | 8.0.13 引入 | 实测 `SHOW INDEX FROM users` 输出里有 `Expression` 列 | 直接对表达式建索引，比"生成列 + 普通索引"更直接 |
| 降序索引 | 无（建 `DESC` 直接语法错） | 8.0.2 引入 | 实测：临时表 `KEY idx_desc (a ASC, b DESC)`，`SHOW INDEX` 的 `Collation` 列出现 `D` | 8.0 前只能靠反向扫描索引硬扛；有了降序索引，`ORDER BY a, b DESC` 才能真正走索引 |
| `NOWAIT` / `SKIP LOCKED` | 无 | 8.0.1 引入 | 实测 `SELECT id FROM users WHERE id IN (1,2) FOR UPDATE NOWAIT;` 与 `... SKIP LOCKED;` 均正常返回 | 队列消费场景：`SKIP LOCKED` 做"抢单不排队"，`NOWAIT` 做"拿不到锁立刻返回" |
| `innodb_autoinc_lock_mode` | 默认 **1**（traditional） | 默认 **2**（interleaved） | 实测 **2**；`performance_schema.variables_info` 显示 `VARIABLE_SOURCE=COMPILED`（静态、运行时不可改）、取值 0–2 | mode 2 不再为每次 INSERT 取一次表级 AUTO-INC 锁，并发插入吞吐明显更高；代价是自增 id 按块分配、不再连续（有 binlog_row_image / GTID 时可接受） |
| `innodb_rollback_on_timeout` | 无此变量 | 8.0 新增，默认 OFF | 实测 **OFF**；`variables_info` 显示 `VARIABLE_SOURCE=COMPILED`（只能改配置启动） | OFF 时 1205 **只回滚那条语句**，事务还活着；ON 才回滚整个事务。改它要重启，这是"默认值会坑人"的典型 |
| 复制元数据存储 | `master.info` / `relay-log.info` 文件（`master_info_repository=FILE`） | 8.0.20+ 默认写表；8.3 移除 `master_info_repository` / `relay_log_info_repository` 选项 | 表名是 `mysql.slave_master_info` / `slave_relay_log_info` / `slave_worker_info`，且这 3 张表**在从库上**（主库 `slave_master_info` 行数实测为 0） | 名字带 `slave` 但数据在从库；很多人在主库上查 `mysql.slave_master_info` 查不到就以为没复制 |
| 复制状态命令 | `SHOW SLAVE STATUS` | 8.0.22 引入 `SHOW REPLICA STATUS`（旧名弃用）；字段同步改名：`Master_Host`→`Source_Host`、`Slave_IO_Running`→`Replica_IO_Running`、`Slave_SQL_Running`→`Replica_SQL_Running` | 实测 `SHOW SLAVE STATUS` 报 **1064**；`SHOW REPLICA STATUS` 在从库正常输出 `Replica_IO_State: Waiting for source to send event` | 只换命令名不够，**输出字段名也换了**；解析 `SHOW REPLICA STATUS` 输出的脚本必须同步改字段名 |
| binlog 位置命令 | `SHOW MASTER STATUS` | 8.2 新增 `SHOW BINARY LOG STATUS`（同时新增 `Com_show_binary_log_status` 计数变量），8.4 **移除** MASTER 系列语句 | 实测 `SHOW MASTER STATUS` 报 **1064**；用 `SHOW BINARY LOG STATUS` 返回 `mysql-bin.000009 / 17921 / Executed_Gtid_Set` | 版本漂移最典型的坑：老运维脚本、CDC 连接器在 8.4+ 直接语法错（`mysqldump --source-data=2` 也踩过同一个坑） |
| `query_cache` | 有（`query_cache_type` / `query_cache_size` / `query_cache_limit`） | 8.0 **移除** | 实测 `SHOW VARIABLES LIKE 'query_cache%'` 返回空 | 不是"默认关闭"而是"已删除"：query cache 是全局单锁，命中率低还拖慢写入，8.0 直接删掉 |
| 隔离级别变量名 | `tx_isolation` | 8.0.3 起新增 `transaction_isolation`，`tx_isolation` 弃用 | 实测只有 `transaction_isolation=REPEATABLE-READ`，`tx_isolation` 查询为空 | 5.7 的脚本 `SET tx_isolation='READ-COMMITTED'` 搬到 8.0+ 会报未知变量 |
| binlog 过期变量 | `expire_logs_days`（单位：天） | 8.0 改为 `binlog_expire_logs_seconds`（单位：秒） | 实测只有 `binlog_expire_logs_seconds=2592000`（30 天） | 单位从"天"变"秒"，写错一个数量级就是 1000 倍，binlog 可能被提前清空导致主从断链 |
| `optimizer_switch` 开关集 | ICP / MRR / BKA 等 | 逐步加入 `skip_scan`、`condition_fanout_filter`、`use_index_extensions`、`prefer_ordering_index`、`derived_condition_pushdown`（8.0.22 起，官方口径） | 实测 9.2 共 28 个开关：`skip_scan=on`、`use_invisible_indexes=off`、`batched_key_access=off`、`mrr=on`、`index_condition_pushdown=on`、`hash_join=on`、`hash_set_operations=on`、`hypergraph_optimizer=off`、`prefer_ordering_index=on` 等 | `skip_scan` 是 **optimizer_switch 里的开关，不是系统变量**；问 `@@skip_scan` 直接 1193。`hypergraph_optimizer` 在 9.x 仍是默认 off，别把实验特性说成默认行为 |
| 版本节奏与定位 | 5.7 GA 2015-10-21；2023-10-25 随 5.7.44 停止开发 | 8.0 GA 2018-04-19；**8.0.34 起转为只修 bug 和安全问题的 bugfix-only** | 9.2 是 **Innovation**（2025-01-21 发布）；8.4 是第一个 **LTS**（2024-04-30 发布） | 生产选 LTS（8.4），Innovation 只上预发/开发环境；Innovation 的价值是"新特性先落地、再进 LTS"，不是"生产能用最新版" |

---

## 三、Redis 版本对照主表

| 主题 | 6.0 | 6.2 | 7.0 | 7.4（本机实测） | 面试怎么答 |
|---|---|---|---|---|---|
| 脚本能力 | Lua `EVAL` / `EVALSHA` | 同 | 新增 **Redis Functions**（`FUNCTION LOAD` / `FCALL` / `FUNCTION DELETE` / `FUNCTION LIST`） | 实测 `FUNCTION LOAD` 载入库后 `FCALL myadd 0` 返回 `42`；`EVAL "return 42" 0` 同样返回 `42` | Functions 可预注册、可复用、可删除，适合常驻逻辑；`EVAL` 仍保留，区别是"每次传脚本体" vs "先注册再调用" |
| 字符串原子操作 | 无 | 新增 `GETDEL` / `GETEX` | 沿用 | 实测 `GETDEL` 返回旧值并删键（后续 `GET` 为空）；`GETEX k EX 100` 返回旧值并写入 TTL | `GETDEL` 用一条命令替代 `GET`+`DEL` 两次往返；注意 `GET`+`DEL` 本身不是原子的 |
| zset 集合运算 | 只有 `ZUNIONSTORE` / `ZINTERSTORE` | 新增 `ZDIFF` / `ZINTER` / `ZUNION` / `ZRANGESTORE` | 沿用 | 实测 `ZDIFF 2 z1 z2 WITHSCORES`→`a 1`；`ZINTER`→`b 4`；`ZUNION`→`a 1 c 3 b 4`；`ZRANGESTORE dst src 0 -1` 写入成功 | 6.2 把"运算"和"写入"拆开：运算命令只返回结果，写入仍用 `ZUNIONSTORE`；`ZRANGESTORE` 是"带目的地的区间查询"，**不是**集合运算（当 numkeys 用会报 `value is not an integer or out of range`） |
| `EXPIRE` 条件选项 | 无 | 无 | 新增 `NX` / `XX` / `GT` / `LT` | 实测：无 TTL 时 `NX`/`XX`/`GT` 均返回 0；有 TTL 时 `XX`→1、`GT`(200→300)→1、`GT`(300→100)→0、`LT`(300→100)→1 | 语义要说准：**GT/LT 比的是"新值 vs 当前值"**（新 TTL 必须更大才用 GT、更小才用 LT）；`NX`=只在无 TTL 时设置，`XX`=只在有 TTL 时设置。选项写在时间后面：`EXPIRE key 100 NX` |
| 访问频率计数器 | — | — | 新增 `OBJECT FREQ` | 实测 `OBJECT FREQUENCY` → `ERR unknown subcommand 'FREQUENCY'. Try OBJECT HELP.`；`OBJECT FREQ` 在 `allkeys-lru` 下 → `ERR An LFU maxmemory policy is not selected, access frequency not tracked...` | 正确写法是 `OBJECT FREQ`（**没有 `FREQUENCY` 这个词**）；而且只有 LFU 策略才维护频率计数器，LRU 策略下读不到 |
| hash 编码 | `ziplist` → `hashtable` | 同 | `listpack` → `hashtable`（ziplist 被 listpack 取代） | 实测小 hash `OBJECT ENCODING` = `listpack`；本机 `hash-max-listpack-entries`=128（**实验配置显式改的**），7.x 内建默认 **512** | 配置项也跟着改名：`hash-max-ziplist-entries` → `hash-max-listpack-entries`；**6.2 的配置文件直接拿到 7.x 上会因为未知参数启动失败**——这是真实升级事故点 |
| zset 编码 | `ziplist` → `skiplist` | 同 | `listpack` → `skiplist` | 实测小 zset = `listpack`；7.x 内建默认 `zset-max-listpack-entries`=128、`zset-max-listpack-value`=64 | 同上，6.x 的 `zset-max-ziplist-entries` 在 7.x 已改名 |
| list 编码 | `quicklist`（节点是 ziplist） | 同 | `quicklist`（节点是 listpack）；小 list 直接编码为 `listpack` | 实测：3 元素 list = `listpack`；**200 元素 list = `quicklist`**（超过 `list-max-listpack-size`=128） | 7.x 里 list 的编码标签会变，"list 一定是 quicklist"是 6.x 的口径 |
| set 编码 | `intset` / `hashtable` | 同 | 7.2 起新增 `set-max-listpack-entries`=128、`set-max-listpack-value`=64 | 本机配置存在（`set-max-listpack-entries 128`）；`set-max-intset-entries`=512 | 7.2 才有 listpack 版 set，6.x 没有这两个参数 |
| AOF 文件结构 | 单文件 `appendonly.aof` | 单文件 | 7.0 起改为 **manifest + base.rdb + incr.aof 多段式** | 实测 `.runtime/redis/appendonlydir/` 下 3 个文件：`appendonly.aof.manifest`(88B)、`appendonly.aof.1.base.rdb`(88B)、`appendonly.aof.1.incr.aof`(24593B)；`INFO persistence` 显示 `aof_enabled:1` / `aof_base_size:88` / `aof_current_size:24681` | 7.0 多段式是为了"rewrite 时不阻塞主流程"：base 是 RDB 快照、incr 追增量、manifest 记清单；"AOF 就是一个个 appendonly.aof 文件"在 7.x 不成立 |
| 惰性释放 | `lazyfree-lazy-expire` / `lazyfree-lazy-user-del` / `lazyfree-lazy-user-flush` / `lazyfree-lazy-server-del` | 同 | 同 | 实测四个开关全为 `no`（默认值，需显式打开） | `lazyfree-lazy-user-flush=no` 时 `FLUSHALL` 同步释放大 key 会阻塞主线程；这是"删大 key 要不要用 UNLINK"的同一个开关族 |
| IO 线程 | 6.0 引入 `io-threads`（仅写路径） | 同 | 7.x 支持读线程（`io-threads-do-reads`） | 实测 `io-threads=1`（默认不启用）、`io-threads-do-reads=no` | `io-threads` 只在网络 IO 占比高时才有收益，默认 1 等于没开 |
| 无盘复制 | `repl-diskless-sync` / `repl-diskless-sync-delay` | 同 | 同 | 实测 `repl-diskless-sync=yes`、`repl-diskless-sync-delay=0` | 无盘复制让从库直接从主库内存拉快照，磁盘慢的从库受益明显 |
| 淘汰算法 | LRU / LFU | 同 | 同（`OBJECT FREQ` 让 LFU 计数器可见） | 实测 `maxmemory-policy=allkeys-lru`、`maxmemory=134217728`(128MB) | LFU 才有"访问频率"计数，`OBJECT FREQ` 读的就是它；策略不是 LFU 时这条命令直接报错而不是返回 0 |
| 许可证 | BSD-3-Clause | BSD-3-Clause | **7.4 起改为 RSALv2 / SSPLv1**（7.2.x 及以前仍是 BSD-3） | 本机 7.4.2 属于 RSALv2/SSPLv1 序列 | "Redis 开源 ≠ BSD"：7.4 起要过法务；8.0 起再增加 AGPLv3 作为第三选项（`Redis Source Available License 2.0` / `SSPLv1` / `AGPLv3` 三选一） |
| 产品形态 / Redis Stack | 模块需单独安装 | 同 | 同 | 8.0 起 Redis Query Engine、JSON、Time Series、Bloom/Cuckoo/Count-min/TopK/TDigest 全部内置，**Redis Stack 停止发补丁**（2025-09-15 起 6.2/7.2/7.4 停更） | "7.x 要不要装 Stack"是版本问题：8.0 起不需要，7.x 要按版本选对应 Stack |
| 命令规模 | — | — | — | 实测 `COMMAND COUNT` = **250**（7.4.2）；`GETDEL`/`GETEX`/`ZDIFF`/`ZINTER`/`ZUNION`/`ZRANGESTORE`/`LPOS`/`SMISMEMBER`/`ZRANDMEMBER`/`SINTERCARD`/`FUNCTION` 全部存在 | 命令数量能粗略反映版本；面试被问"Redis 有多少命令"时先反问对方版本 |

---

## 四、面经陷阱清单

> 每条都是"❌ 面经常见说法 → ✅ 实际情况 → 怎么验证"。所有输出均为本机真实执行结果（MySQL 9.2.0 / Redis 7.4.2），未做任何删改。

### MySQL

#### 1. ❌ "`SHOW MASTER STATUS` 到处在用"

✅ **9.2 已移除**（8.4 LTS 移除整个 MASTER 系列语句），必须用 `SHOW BINARY LOG STATUS`。

```bash
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW MASTER STATUS;"
```

```text
ERROR 1064 (42000) at line 1: You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'MASTER STATUS' at line 1
```

```bash
... -e "SHOW BINARY LOG STATUS;"
```

```text
File	Position	Binlog_Do_DB	Binlog_Ignore_DB	Executed_Gtid_Set
mysql-bin.000009	17921			a9f37afc-f111-11f1-a06e-00e04c68358a:1-249
```

**设计原因**：8.0.22 起 MySQL 把 master/slave 术语整体换成 source/replica，8.2 先加新语句 `SHOW BINARY LOG STATUS`，8.4 一次性删掉旧的。8.4 同时新增 `Com_show_binary_log_status` 状态变量替代 `Com_show_master_status`，监控指标也要跟着换。

---

#### 2. ❌ "`SHOW SLAVE STATUS` 是复制状态的标准写法"

✅ **9.2 报 1064**，用 `SHOW REPLICA STATUS`；而且**输出字段名也换了**。

```bash
... -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "SHOW REPLICA STATUS\G"
```

```text
             Replica_IO_State: Waiting for source to send event
                  Source_Host: 127.0.0.1
                  Source_User: repl
                  Source_Port: 3307
                Connect_Retry: 60
              Source_Log_File: mysql-bin.000009
          Read_Source_Log_Pos: 17921
               Relay_Log_File: relay-bin.000002
          Exec_Source_Log_Pos: 17921
           Replica_IO_Running: Yes
          Replica_SQL_Running: Yes
```

```bash
... -e "SHOW SLAVE STATUS;"
```

```text
ERROR 1064 (42000) at line 1: You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'SLAVE STATUS' at line 1
```

**设计原因**：同 #1。旧脚本只替换命令名不改字段名，会静默拿到 `NULL`——这是比报错更危险的情况。

---

#### 3. ❌ "复制元数据在 `mysql.source_log_info` / `mysql.master_info` 里"

✅ **9.2 的表叫 `slave_master_info` / `slave_relay_log_info` / `slave_worker_info`，而且这 3 张表在从库上**，主库上 `slave_master_info` 是空的。

```bash
... -e "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='mysql' AND (TABLE_NAME LIKE '%info%' OR TABLE_NAME LIKE '%repl%' OR TABLE_NAME LIKE '%slave%' OR TABLE_NAME LIKE '%master%') ORDER BY TABLE_NAME;"
```

```text
TABLE_NAME
replication_asynchronous_connection_failover
replication_asynchronous_connection_failover_managed
replication_group_configuration_version
replication_group_member_actions
slave_master_info
slave_relay_log_info
slave_worker_info
```

```bash
# 在从库 3308 上
... -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "SELECT * FROM mysql.slave_master_info\G"
```

```text
                Number_of_lines: 33
                Master_log_name: mysql-bin.000009
                 Master_log_pos: 198
                           Host: 127.0.0.1
                      User_name: repl
                  User_password: repl123456
                           Port: 3307
                  Connect_retry: 60
```

```bash
# 在主库 3307 上
... -e "SELECT COUNT(*) AS rows_on_master FROM mysql.slave_master_info;"
```

```text
rows_on_master
0
```

**设计原因**：8.0.20 起复制元数据默认从文件（`master.info` / `relay-log.info`）改为表，8.3 直接删掉 `master_info_repository` / `relay_log_info_repository` 两个开关（表成为唯一实现）。表内容仍然用 `Master_*` 字段名，是历史包袱，不是 bug。

---

#### 4. ❌ "`innodb_autoinc_lock_mode` 默认是 1"

✅ **8.0 起默认是 2**，9.2 实测为 2，且它是**静态变量**（运行时改不了）。

```bash
... -e "SHOW VARIABLES LIKE 'innodb_autoinc_lock_mode';"
```

```text
Variable_name	Value
innodb_autoinc_lock_mode	2
```

```bash
... -e "SELECT VARIABLE_NAME, VARIABLE_SOURCE, MIN_VALUE, MAX_VALUE FROM performance_schema.variables_info WHERE VARIABLE_NAME='innodb_autoinc_lock_mode';"
```

```text
VARIABLE_NAME	VARIABLE_SOURCE	MIN_VALUE	MAX_VALUE
innodb_autoinc_lock_mode	COMPILED	0	2
```

**设计原因**：mode 1（traditional）每条 INSERT 都要拿一次表级 AUTO-INC 锁，高并发下是单点；mode 2（interleaved）按"每次分配一批"的方式取号，把锁持有时间摊薄。代价是自增 id 变得不连续（每次事务可能拿到一段区间）。

---

#### 5. ❌ "`data_locks.LOCK_TYPE` 里有 `GAP` 和 `INSERT_INTENTION`"

✅ **`LOCK_TYPE` 只有 `RECORD` / `TABLE`（以及表空间相关的 `PAGES`/`TABLESPACE`/`FILE`）；锁的种类看 `LOCK_MODE`**。

本机在 `users` 表上实测到的全量取值：

```bash
... -e "SELECT DISTINCT LOCK_TYPE FROM performance_schema.data_locks UNION SELECT DISTINCT LOCK_MODE FROM performance_schema.data_locks;"
```

```text
LOCK_TYPE
TABLE
RECORD
IX
X
X,REC_NOT_GAP
```

**实测锁快照（RR，区间锁 `id BETWEEN 100 AND 200 FOR UPDATE`）**：

```bash
... -e "SELECT LOCK_TYPE, LOCK_MODE, LOCK_STATUS, INDEX_NAME, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_SCHEMA='dblab' AND OBJECT_NAME='users' GROUP BY LOCK_TYPE, LOCK_MODE, LOCK_STATUS, INDEX_NAME, LOCK_DATA LIMIT 6;"
```

```text
+-----------+---------------+-------------+----------+-----------+
| LOCK_TYPE | LOCK_MODE     | LOCK_STATUS | INDEX_NAME | LOCK_DATA |
+-----------+---------------+-------------+----------+-----------+
| TABLE     | IX            | GRANTED     | NULL       | NULL      |
| RECORD    | X             | GRANTED     | PRIMARY    | 106       |
| RECORD    | X             | GRANTED     | PRIMARY    | 107       |
| RECORD    | X             | GRANTED     | PRIMARY    | 108       |
| RECORD    | X             | GRANTED     | PRIMARY    | 109       |
| RECORD    | X             | GRANTED     | PRIMARY    | 110       |
```

读法：`LOCK_MODE='X'` = next-key 锁（记录 + 间隙）；`LOCK_MODE='X,REC_NOT_GAP'` = 纯记录锁（不含间隙）；`IX` = 表级意向锁。

**关于"插入意向锁与记录锁冲突"**（面经常见说法 ❌"插入意向锁和记录锁冲突"）：正确的冲突矩阵是插入意向锁只与**间隙型锁**（gap / next-key）冲突，与**纯记录锁**（`X,REC_NOT_GAP`）不冲突。实测佐证：

```bash
# 会话 A：唯一等值锁（纯记录锁，不含间隙）
... -e "BEGIN; SELECT id FROM users WHERE id=2 FOR UPDATE; SELECT SLEEP(50); ROLLBACK;"
```

```text
LOCK_TYPE	LOCK_MODE	LOCK_STATUS	INDEX_NAME	LOCK_DATA
TABLE	IX	GRANTED	NULL	NULL
RECORD	X,REC_NOT_GAP	GRANTED	PRIMARY	2
```

```bash
# 会话 B：请求一个不存在的行（RR 下需要间隙锁）——立即成功，没有等待
... -e "SET SESSION innodb_lock_wait_timeout=1; BEGIN; SELECT id FROM users WHERE id=999999 FOR UPDATE; SELECT 'B_got_lock_immediately' AS marker; ROLLBACK;"
```

```text
marker
B_got_lock_immediately
```

**设计原因**：间隙锁是"纯抑制性（purely inhibitive）"的，它与记录锁是**两个维度**——记录锁解决"同一行谁赢"，间隙锁解决"这段区间不许插"。插入意向锁只声明"我要在这个间隙插一行"，所以它只跟间隙维度冲突。

> ⚠️ 标注：上面给出的是"纯记录锁 vs 需要间隙的请求"这一组可只读验证的证据。**完整的 `X,INSERT_INTENTION` 冲突矩阵属于官方文档口径，未实机验证**——验证它必须在永久表上真实 INSERT，而本环境的只读约定禁止对永久表 INSERT。
> 官方口径：<https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html>

---

#### 6. ❌ "间隙锁之间会互相冲突"

✅ **间隙锁之间不冲突**（官方称 gap lock 为 purely inhibitive）。实测：会话 A 持有范围末尾的 next-key 锁，会话 B 请求同一间隙立刻成功。

```bash
# 会话 A
... -e "BEGIN; SELECT COUNT(*) FROM users WHERE id BETWEEN 1000000 AND 1000100 FOR UPDATE; SELECT SLEEP(45); ROLLBACK;"
```

```text
LOCK_TYPE	LOCK_MODE	LOCK_STATUS	INDEX_NAME	LOCK_DATA
TABLE	IX	GRANTED	NULL	NULL
RECORD	X	GRANTED	PRIMARY	supremum pseudo-record
```

```bash
# 会话 B：请求同一区间内不存在的行
... -e "SET SESSION innodb_lock_wait_timeout=1; BEGIN; SELECT id FROM users WHERE id=1000050 FOR UPDATE; SELECT 'B_acquired' AS marker; ROLLBACK;"
```

```text
marker
B_acquired
```

**设计原因**：间隙锁只"占坑"不许别人插，不禁止别人也占坑；真正的冲突来自记录锁维度。

---

#### 7. ❌ "隐式类型转换必然导致索引失效"

✅ **不必然**。9.2 上 `email = 0` 仍然用上了 `uk_email`（`type=index`，覆盖索引扫描），但**命中的是全部 20 万行**——根因是**列被转成了数字**。

```bash
... -e "EXPLAIN SELECT id FROM users WHERE email = 0;"
```

```text
id	select_type	table	partitions	type	possible_keys	key	key_len	ref	rows	filtered	Extra
1	SIMPLE	users	NULL	index	uk_email	uk_email	514	NULL	199110	10.00	Using where; Using index
```

```bash
... -e "SELECT COUNT(*) AS email_eq_0_rows FROM users WHERE email = 0;"
```

```text
email_eq_0_rows
200000
```

```bash
... -e "EXPLAIN ANALYZE SELECT id FROM users WHERE email = 0;"
```

```text
-> Filter: (users.email = 0)  (cost=20176 rows=19911) (actual time=0.0426..84.9 rows=200000 loops=1)
    -> Covering index scan on users using uk_email  (cost=20176 rows=199110) (actual time=0.0384..29.2 rows=200000 loops=1)
```

**设计原因**：字符串列与数字比较时，MySQL 把**列**转成数字（`email` → 0），于是 `email='user123@x'` 这类以非数字开头的值全部等于 0 → 谓词退化成"命中所有行"，索引只能帮你把行读出来再过滤。所谓"索引失效"，准确说法是"**索引还在用，但过滤性没了**"。修法是让常量跟列同类型（`WHERE email = '0'`），而不是加索引。

---

#### 8. ❌ "`age` 单列查询 `key=NULL`，一定走全表"

✅ **取决于是否覆盖索引**：9.2 的 `skip_scan` 开启，但只在索引能覆盖查询列时才生效。

```bash
... -e "EXPLAIN SELECT id FROM users WHERE age = 30;"
```

```text
id	select_type	table	partitions	type	possible_keys	key	key_len	ref	rows	filtered	Extra
1	SIMPLE	users	NULL	range	idx_city_age	idx_city_age	131	NULL	19911	100.00	Using where; Using index for skip scan
```

```bash
... -e "EXPLAIN SELECT * FROM users WHERE age = 30;"
```

```text
id	select_type	table	partitions	type	possible_keys	key	key_len	ref	rows	filtered	Extra
1	SIMPLE	users	NULL	ALL	NULL	NULL	NULL	NULL	199110	10.00	Using where
```

```bash
... -e "EXPLAIN SELECT name FROM users WHERE age = 30;"
```

```text
id	select_type	table	partitions	type	possible_keys	key	key_len	ref	rows	filtered	Extra
1	SIMPLE	users	NULL	ALL	NULL	NULL	NULL	NULL	199110	10.00	Using where
```

树形输出把这件事说得更直白（`EXPLAIN FORMAT=TREE`，8.0.16 起可用，官方口径）：

```bash
... -e "EXPLAIN FORMAT=TREE SELECT id FROM users WHERE age=30\G"
```

```text
EXPLAIN: -> Filter: (users.age = 30)  (cost=5077 rows=19911)
    -> Covering index skip scan on users using idx_city_age over age = 30  (cost=5077 rows=19911)
```

`Covering index skip scan` —— 三个词分别是"覆盖索引""跳过扫描""覆盖的是 `idx_city_age`"，缺一个条件这条计划就不会被选中。

**设计原因**：skip scan 的逻辑是"枚举索引第一列 `city` 的每个取值（7 个），再用 `(city, age)` 定位"，如果索引不覆盖要回表 4651 次，优化器算下来不如顺序扫 20 万行便宜，于是退回 `type=ALL`。`SELECT id` 时 `id` 是主键、二级索引里已隐含，`(city, age, id)` 覆盖 → skip scan 成立。

> ⚠️ 注意：本仓库 README 里"9.2 走 skip scan"的结论**只在覆盖索引的查询下成立**（`SELECT id FROM users WHERE age=30`）。`SELECT *` 时是全表扫描。面试被追问时要自己补上这个前提。

---

#### 9. ❌ "1205 锁等待超时 = 回滚整个事务"

✅ **`innodb_rollback_on_timeout=OFF`（默认）时只回滚那条语句，事务继续活着**。

```bash
... -e "SET SESSION innodb_lock_wait_timeout=1; SELECT @@innodb_rollback_on_timeout, @@innodb_lock_wait_timeout; BEGIN; SELECT id FROM users WHERE id=2 FOR UPDATE; SELECT id FROM users WHERE id=1 FOR UPDATE; SELECT 'after_1205' AS marker; SELECT trx_state, trx_rows_locked FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=CONNECTION_ID(); SELECT id FROM users WHERE id=2 FOR UPDATE; ROLLBACK;"
```

（说明：会话 A 事先 `BEGIN; SELECT id FROM users WHERE id=1 FOR UPDATE;` 持锁；本会话先锁住 id=2，再去抢 id=1 触发超时。`-e` 批量遇错会中断，因此用 `stdin + --force` 逐条执行。）

```text
rollback_on_timeout	wait_timeout
0	1
id
2
ERROR 1205 (HY000) at line 5: Lock wait timeout exceeded; try restarting transaction
marker
after_1205
trx_state	trx_rows_locked
RUNNING	2
id
2
```

三处证据：① `innodb_rollback_on_timeout=0`；② 超时后 `innodb_trx` 里事务仍是 `RUNNING`、`trx_rows_locked=2`（**早先的锁还在**）；③ 超时后再次 `SELECT id FROM users WHERE id=2 FOR UPDATE` 仍然成功——说明事务没被整体回滚。

**设计原因**：InnoDB 默认"语句级回滚"，目的是保住长事务里的其他工作（代价是应用要自己判断"这条语句失败要不要重试整个事务"）。`innodb_rollback_on_timeout=ON` 才切换成事务级回滚。9.2 里该变量是 `COMPILED`（只能在配置里改并重启）。

---

#### 10. ❌ "READ COMMITTED 下没有间隙锁"

✅ **RC 禁用的是"搜索/索引扫描"场景下的 gap locking，不是"完全不产生间隙锁"**。实测锁集合差异：

```bash
# RR
... -e "BEGIN; SELECT COUNT(*) FROM users WHERE id BETWEEN 100 AND 200 FOR UPDATE; SELECT SLEEP(25); ROLLBACK;"
```

```text
LOCK_TYPE	LOCK_MODE	LOCK_STATUS	cnt
RECORD	X	GRANTED	101
RECORD	X,REC_NOT_GAP	GRANTED	1
TABLE	IX	GRANTED	1
```

```bash
# RC
... -e "SET SESSION transaction_isolation='READ-COMMITTED'; BEGIN; SELECT COUNT(*) FROM users WHERE id BETWEEN 100 AND 200 FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
```

```text
LOCK_TYPE	LOCK_MODE	LOCK_STATUS	cnt
TABLE	IX	GRANTED	1
RECORD	X,REC_NOT_GAP	GRANTED	101
```

差别一目了然：RR 下 101 条记录是 `X`（next-key = 记录 + 间隙），另外还有 1 条 `X,REC_NOT_GAP` 的间隙锁（`LOCK_DATA=100`，区间左端的间隙）；RC 下 101 条全是 `X,REC_NOT_GAP`（**只有记录，没有间隙**）。

```bash
... -e "SELECT trx_id, trx_state, trx_isolation_level, trx_rows_locked FROM information_schema.innodb_trx;"
```

```text
trx_id	trx_state	trx_isolation_level	trx_rows_locked
5679	RUNNING	READ COMMITTED	101
```

**设计原因**：RC 的目标是减少锁范围、提升并发，所以把 gap locking 从搜索路径里摘掉。但外键约束检查、重复键检查仍需要间隙锁——官方口径是"RC 下 gap locking 仅用于外键/重复值检查"。

> ⚠️ 标注：上面是**实测**（锁集合差异）；"RC 仍为外键/重复键检查保留 gap lock"这句是**官方文档口径，未实机验证**（需要建带外键的表，超出只读约定）。
> 官方口径：<https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-isolation-levels.html>

---

#### 11. ❌ "`@@skip_scan` 可以查这个系统变量"

✅ **不存在**（1193）；它是 `optimizer_switch` 里的一个开关。

```bash
... -e "SELECT @@skip_scan;"
```

```text
ERROR 1193 (HY000) at line 1: Unknown system variable 'skip_scan'
```

```bash
... -e "SELECT @@optimizer_switch\G"
```

```text
@@optimizer_switch: index_merge=on,index_merge_union=on,index_merge_sort_union=on,index_merge_intersection=on,engine_condition_pushdown=on,index_condition_pushdown=on,mrr=on,mrr_cost_based=on,block_nested_loop=on,batched_key_access=off,materialization=on,semijoin=on,loosescan=on,firstmatch=on,duplicateweedout=on,subquery_materialization_cost_based=on,use_index_extensions=on,condition_fanout_filter=on,derived_merge=on,use_invisible_indexes=off,skip_scan=on,hash_join=on,subquery_to_derived=off,prefer_ordering_index=on,hypergraph_optimizer=off,derived_condition_pushdown=on,hash_set_operations=on
```

**设计原因**：优化器开关统一收进 `optimizer_switch`，是 8.0 的做法——它保证"一类开关一个入口"，而不是每个功能各占一个系统变量（`@@skip_scan` 报 1193 而不是返回 0，说明它是**优化器内部开关**，从未做成可查询的变量）。

---

#### 12. ❌ "`default_authentication_plugin` 是 MySQL 的默认认证插件变量"

✅ **9.2 已移除**（1193），改用 `authentication_policy`。

```bash
... -e "SELECT @@default_authentication_plugin;"
```

```text
ERROR 1193 (HY000) at line 1: Unknown system variable 'default_authentication_plugin'
```

```bash
... -e "SHOW VARIABLES LIKE 'authentication_policy'; SHOW PLUGINS;"
```

```text
Variable_name	Value
authentication_policy	*,,
...
sha256_password	ACTIVE	AUTHENTICATION	NULL	GPL
caching_sha2_password	ACTIVE	AUTHENTICATION	NULL	GPL
```

`mysql_native_password` **在插件列表里根本不存在**。

**设计原因**：`default_authentication_plugin` 是单值变量，表达不了"多个用户用不同插件"的现实；`authentication_policy` 用 `*,,` 这种位置式列表表达"服务端插件、客户端插件、辅助插件"，扩展性更好。`mysql_native_password` 的生命周期：8.0.34 弃用 → 8.4 默认禁用 → **9.0.0 彻底移除**。
官方：<https://dev.mysql.com/doc/refman/8.4/en/native-pluggable-authentication.html>

---

#### 13. ❌ "复制状态命令在主库上会报错"

✅ **9.2 上 `SHOW REPLICA STATUS` 在主库上不报错，返回空集**（主库没有 replica 通道）。

```bash
... -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW REPLICA STATUS;"
```

```text
（空结果集，无报错）
```

对照：`SHOW SLAVE STATUS` 在主库上是 **1064 语法错误**（见 #2），而不是空集。**报错 vs 空集**是排查"是不是主库"的关键分界。

---

#### 14. ❌ "`query_cache` 在 8.0 只是默认关闭，可以打开"

✅ **8.0 彻底移除**，`SHOW VARIABLES LIKE 'query_cache%'` 返回空。

```bash
... -e "SHOW VARIABLES LIKE 'query_cache%';"
```

```text
（空结果集）
```

**设计原因**：query cache 是**全局单锁**，任何写操作都要让所有读缓存失效，命中率低而写放大严重；8.0 选择直接删掉而不是调默认值。

---

#### 15. ❌ "8.0/9.x 里 `innodb_log_file_size` 决定 redo log 大小"

✅ **8.0.30 之后真正生效的是 `innodb_redo_log_capacity`**；实测磁盘上 redo 文件是 32 × 2MB = 64MB（= capacity），而不是 `innodb_log_file_size` 的 48MB。

```bash
... -e "SHOW VARIABLES LIKE 'innodb_redo_log_capacity'; SHOW VARIABLES LIKE 'innodb_log_file_size'; SHOW VARIABLES LIKE 'innodb_log_files_in_group';"
```

```text
Variable_name	Value
innodb_redo_log_capacity	67108864
innodb_log_file_size	50331648
innodb_log_files_in_group	2
```

```text
# .runtime/mysql/data/#innodb_redo/ 目录统计
文件数 = 32  总大小 = 64 MB
#ib_redo123     2097152
#ib_redo124_tmp 2097152
...
```

```bash
... -e "SELECT VARIABLE_NAME, VARIABLE_SOURCE, VARIABLE_PATH FROM performance_schema.variables_info WHERE VARIABLE_NAME IN ('innodb_redo_log_capacity','innodb_log_file_size');"
```

```text
VARIABLE_NAME	VARIABLE_SOURCE	VARIABLE_PATH
innodb_log_file_size	COMPILED	
innodb_redo_log_capacity	EXPLICIT	G:\Sumire\sqlforge\scripts\local\mysql-master.cnf
```

**设计原因**：旧模型是"固定 32 个文件 × 固定大小"，要改总量得同时改两个值，还容易出现"最后一个文件比别的短"的历史包袱；8.0.30 改成"给一个总容量，InnoDB 自己按 32 个文件均分"，本机 64MB ÷ 32 = 2MB 完全吻合。`innodb_log_files_in_group=2` 已经名存实亡。

---

#### 16. ❌ "8.0 之前不能建降序索引"

✅ **8.0.2 起支持**，9.2 实测 `SHOW INDEX` 的 `Collation` 列出现 `D`。

```bash
... -e "CREATE TEMPORARY TABLE t_desc (a INT, b INT, KEY idx_desc (a ASC, b DESC)); SHOW INDEX FROM t_desc; DROP TEMPORARY TABLE t_desc;"
```

```text
Table	Key_name	Seq_in_index	Column_name	Collation	Index_type	Visible
t_desc	idx_desc	1	a	A	BTREE	YES
t_desc	idx_desc	2	b	D	BTREE	YES
```

---

#### 17. ❌ "`tx_isolation` / `expire_logs_days` 在新版本还能用"

✅ **8.0 换过名**：隔离级别变量改叫 `transaction_isolation`，binlog 过期变量改叫 `binlog_expire_logs_seconds`（单位从"天"变"秒"）。

```bash
... -e "SHOW VARIABLES LIKE 'tx_isolation'; SHOW VARIABLES LIKE 'transaction_isolation'; SHOW VARIABLES LIKE 'expire_logs_days'; SHOW VARIABLES LIKE 'binlog_expire_logs_seconds';"
```

```text
Variable_name	Value
transaction_isolation	REPEATABLE-READ
Variable_name	Value
binlog_expire_logs_seconds	2592000
```

`tx_isolation` 与 `expire_logs_days` 查询结果均为空。

**设计原因**：`transaction_isolation` 更符合 MySQL 8.0 的 `transaction_*` 命名族；`expire_logs_days` 改秒是因为"天"粒度无法表达"保留 3 小时"这类需求（binlog 的清理频率直接决定主从断链风险）。

---

### Redis

#### 18. ❌ "`OBJECT FREQUENCY` 可以看访问频率"

✅ **没有这个子命令**，正确写法是 `OBJECT FREQ`；而且**非 LFU 策略下直接报错**。

```bash
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 OBJECT FREQUENCY vmx:probe:h
```

```text
ERR unknown subcommand 'FREQUENCY'. Try OBJECT HELP.
```

```bash
... -h 127.0.0.1 -p 6380 OBJECT FREQ vmx:probe:h
```

```text
ERR An LFU maxmemory policy is not selected, access frequency not tracked. Please note that when switching between policies at runtime LRU and LFU data will take some time to adjust.
```

```bash
... -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy maxmemory
```

```text
maxmemory-policy
allkeys-lru
maxmemory
134217728
```

**设计原因**：`OBJECT FREQ` 读的是 LFU 淘汰算法的访问频率计数器；LRU 策略下 Redis 根本不维护这个计数器（省内存），所以直接报错而不是返回 0。Redis 7.0 才引入 `OBJECT FREQ`，命令名是缩写。
官方：<https://redis.io/docs/latest/commands/object-freq/>

---

#### 19. ❌ "`hash-max-listpack-entries` 默认是 128"

✅ **7.x 内建默认是 512**；本机读到 128 是**实验环境自己在配置里显式改的**，不是默认值。

```bash
... -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-entries
```

```text
hash-max-listpack-entries
128
```

```text
# scripts/local/redis-master.conf 第 31 行
# 压缩阈值
hash-max-listpack-entries 128
hash-max-listpack-value 64
zset-max-listpack-entries 128
zset-max-listpack-value 64
set-max-intset-entries 512
set-max-listpack-entries 128
list-max-listpack-size 128
```

官方给出的默认值对照（Redis ≤ 6.2 用 ziplist 命名，≥ 7.0 用 listpack 命名，**两者的 hash 默认都是 512**）：

```text
Redis <= 6.2      hash-max-ziplist-entries 512   hash-max-ziplist-value 64
                  zset-max-ziplist-entries 128   zset-max-ziplist-value 64
                  set-max-intset-entries 512
Redis >= 7.0      hash-max-listpack-entries 512  hash-max-listpack-value 64
                  zset-max-listpack-entries 128  zset-max-listpack-value 64
                  set-max-intset-entries 512
Redis >= 7.2      set-max-listpack-entries 128   set-max-listpack-value 64
```

官方：<https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization>

**设计原因**：listpack 替代 ziplist 后，"hash 超过多少个字段就不再用紧凑编码"这个阈值语义没变，所以默认值沿用 512；**改的是配置项名字**——6.2 的 `hash-max-ziplist-entries` 在 7.x 上是未知参数，会导致启动失败。

---

#### 20. ❌ "Redis 的 AOF 就是一个个 `appendonly.aof` 文件"

✅ **7.x 是 manifest + base.rdb + incr.aof 多段式**，一个目录里三类文件。

```text
# .runtime/redis/appendonlydir/
Name                          Length
appendonly.aof.1.base.rdb     88
appendonly.aof.1.incr.aof     24593
appendonly.aof.manifest       88
```

```bash
... -h 127.0.0.1 -p 6380 INFO persistence
```

```text
aof_enabled:1
aof_rewrite_in_progress:0
aof_last_bgrewrite_status:ok
aof_last_write_status:ok
aof_base_size:88
aof_current_size:24681
aof_pending_rewrite:0
aof_buffer_length:0
```

**设计原因**：Redis 7.0 把 AOF 改成"base + 增量 + manifest"：base 是 RDB 格式的全量快照（rewrite 时后台写），incr 是后续追加的增量命令，manifest 记录当前生效的是哪几个文件。好处是 rewrite 不再需要"先写临时文件再改名"的长时间阻塞，且可以随时切 base。

---

#### 21. ❌ "`EXPIRE key NX 100` 这样写"

✅ **选项在时间之后**，写反了会报 `ERR Unsupported option`。

```bash
... -h 127.0.0.1 -p 6380 EXPIRE vmx:probe:s NX 100
```

```text
ERR Unsupported option 100
```

正确顺序与四种语义（实测）：

```bash
... EXPIRE vmx:probe:s 100 NX     # 已有 TTL 时返回 0（NX：仅无 TTL 时设置）
... EXPIRE vmx:probe:s 200 XX     # 已有 TTL 时返回 1（XX：仅有 TTL 时设置）
... EXPIRE vmx:probe:s 300 GT     # 当前 200 < 300 → 1（GT：新值必须更大）
... EXPIRE vmx:probe:s 100 GT     # 当前 300 > 100 → 0（TTL 不变）
... EXPIRE vmx:probe:s 100 LT     # 当前 300 > 100 → 1（LT：新值必须更小）
```

```text
EXPIRE s 100 NX   => 0
TTL               => 88
EXPIRE s 100 NX   => 0
EXPIRE s 200 XX   => 1
TTL               => 200
EXPIRE s 300 GT   => 1
TTL               => 300
EXPIRE s 100 GT   => 0
TTL               => 300
EXPIRE s 400 LT   => 0
TTL               => 300
EXPIRE s 100 LT   => 1
TTL               => 100
```

**设计原因**：`NX/XX/GT/LT` 是 Redis 7.0 新增的**条件式过期**，让"设置 TTL"变成"按业务状态改 TTL"（例如只在 TTL 更短时收紧：`GT`；只在 TTL 更长时放宽：`LT`）。官方文档注意 GT/LT 比的是**新值与当前值**。
官方：<https://redis.io/docs/latest/commands/expire/>

---

#### 22. ❌ "Redis 7.x 的 list 编码一定是 `quicklist`"

✅ **7.x 里小 list 直接是 `listpack`**，超过阈值才退化为 `quicklist`。

```bash
... -h 127.0.0.1 -p 6380 RPUSH vmx:probe:l a b c
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:l
```

```text
listpack
```

```bash
# 200 个元素（超过 list-max-listpack-size=128）
... -h 127.0.0.1 -p 6380 RPUSH vmx:probe:many e1 e2 ... e200
... -h 127.0.0.1 -p 6380 LLEN vmx:probe:many
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:many
```

```text
200
quicklist
```

补充实测：单个 **200 字节**的大元素 list 仍是 `listpack`（Redis 7.4 的 listpack 能容纳长字符串），决定是否退化的是**元素个数**而非单个元素大小。

**设计原因**：Redis 7.0 把 quicklist 的节点从 ziplist 换成 listpack；元素少时没必要套 quicklist 外壳，直接用 listpack 更省内存，于是编码标签就变成 `listpack`。

---

#### 23. ❌ "`hash-max-listpack-entries` 在 6.2 和 7.4 是同一个参数名"

✅ **6.2 是 `hash-max-ziplist-entries`，7.0 起改名 `hash-max-listpack-entries`**——**6.2 的配置文件拿到 7.x 上会因未知参数启动失败**。

官方默认值对照（见 #19）里 `Redis <= 6.2` 与 `Redis >= 7.0` 两段并列，就是这次改名的官方证据。

**设计原因**：ziplist（zip entry 链表）→ listpack 的替换是 7.0 的底层改造（去掉双端 ziplist 的复杂指针逻辑），配置项必须跟着改名，否则"参数名承诺的编码"和实际实现会不一致。

---

#### 24. ❌ "`OBJECT ENCODING` 只会返回 `hashtable` / `ziplist` / `listpack`"

✅ 7.4 实测取值随版本与数据规模变化：本机 probe hash → `listpack`、probe zset → `listpack`、probe list → `listpack`、probe string → `embstr`、200 元素 list → `quicklist`。

```bash
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:h    # => listpack
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:z    # => listpack
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:l    # => listpack
... -h 127.0.0.1 -p 6380 OBJECT ENCODING vmx:probe:s    # => embstr
```

**设计原因**：编码是"数据规模驱动的自适应结果"，不是类型常量。同一类型在不同大小下编码不同，所以"看编码 = 判断当前是否用了紧凑结构"才是这个命令的用途。

---

#### 25. ❌ "Redis 开源版一直是 BSD 许可证"

✅ **7.4 起换成了 RSALv2 / SSPLv1**，8.0 起再增加 AGPLv3 作为第三选项。

- 7.2.x 及以前：BSD-3-Clause；
- 7.4.x ~ 7.8.x：RSALv2 或 SSPLv1（二选一）；
- 8.0.x 及以后：RSALv2 / SSPLv1 / AGPLv3（三选一）。

官方：<https://github.com/redis/redis/releases/tag/8.0.0>（8.0.0 release notes 的 "License change" 段）与 <https://redis.io/blog/redis-8-ga/>

**设计原因**：7.4 是"最后一次 BSD"，之后 Redis 把"云厂商托管即商业使用"视为需要约束的场景，于是改用 source-available 许可证；8.0 增加 AGPLv3 是给社区一个真正的 copyleft 选项。

---

#### 26. ❌ "7.x 需要额外安装 Redis Stack 才能用 JSON / 搜索"

✅ **8.0 起这些能力全部内置**，Redis Stack 从 2025-09-15 起不再为 6.2 / 7.2 / 7.4 发补丁。

```bash
... -h 127.0.0.1 -p 6380 COMMAND COUNT
```

```text
250
```

（7.4.2 的命令总数；8.0 内置后命令数远大于此。）

官方：<https://redis.io/blog/redis-8-ga/>

---

#### 27. ❌ "Redis 的 `lazyfree-*` 默认是开的"

✅ **四个开关默认全是 `no`**，必须显式配置。

```bash
... -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-expire lazyfree-lazy-user-del lazyfree-lazy-user-flush lazyfree-lazy-server-del
```

```text
lazyfree-lazy-user-flush
no
lazyfree-lazy-expire
no
lazyfree-lazy-server-del
no
lazyfree-lazy-user-del
no
```

**设计原因**：`lazyfree` 用"后台线程释放"换主线程不被大 key 拖住，但它会引入"命令已返回、内存还没真正释放"的不确定窗口，所以默认关闭、由业务按 key 大小自行取舍。

---

### 附：本次实跑命令清单（便于复现）

```bash
# MySQL 主库 3307 / 从库 3308
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "<SQL>"
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "<SQL>"
# Redis 主库 6380
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 "<CMD>"
```

- MySQL 侧：`SHOW MASTER STATUS` / `SHOW BINARY LOG STATUS` / `SHOW REPLICA STATUS` / `SHOW SLAVE STATUS` / `SHOW PLUGINS` / `SHOW VARIABLES LIKE ...`（auth、charset、redo、autoinc、rollback_on_timeout、query_cache、tx_isolation、expire_logs_days、log_files_in_group）/ `SELECT @@optimizer_switch` / `SELECT @@skip_scan`（1193）/ `SELECT @@default_authentication_plugin`（1193）/ `performance_schema.variables_info` / `performance_schema.data_locks` / `information_schema.innodb_trx` / `information_schema.CHARACTER_SETS` / `information_schema.COLUMN_STATISTICS` / `information_schema.PLUGINS` / `information_schema.TABLES` / `mysql.slave_master_info` / `EXPLAIN`（email=0、age=30 四种投影、`FORMAT=JSON`）/ `EXPLAIN ANALYZE` / `CREATE TEMPORARY TABLE t_desc` + `SHOW INDEX` + `DROP TEMPORARY TABLE`。
- Redis 侧：`INFO server` / `INFO persistence` / `CONFIG GET`（hash-max-listpack-entries、maxmemory-policy、maxmemory、lazyfree-*、io-threads*、repl-diskless-sync*、list/zset/set 阈值）/ `DBSIZE` / `SCAN` / `COMMAND COUNT` / `COMMAND INFO`（12 个命令）/ `OBJECT ENCODING` / `OBJECT FREQUENCY`（报错）/ `OBJECT FREQ`（报错）/ `HSET`·`ZADD`·`RPUSH`·`SET` 探针键 / `EXPIRE`（NX/XX/GT/LT 共 10 次）/ `GETDEL` / `GETEX` / `ZDIFF` / `ZINTER` / `ZUNION` / `ZRANGESTORE` / `ZUNIONSTORE` / `ZDIFFSTORE` / `FUNCTION LOAD`·`FUNCTION LIST`·`FCALL`·`FUNCTION DELETE` / `EVAL` / 清理 `DEL vmx:probe:*`（15 个键）后 `DBSIZE => 0`。

---

## 五、面试话术模板

### 1. 面试官问"你用的什么版本"

> "我本地起的是 **MySQL 9.2.0** 和 **Redis 7.4.2**，但线上生产我更倾向 **8.4 LTS**——因为 8.4 是第一个明确的 LTS 分支，8.0.34 之后 8.0 就只修 bug 了，9.x 是 Innovation，每季度一个新版本、只在发布后的那一个季度内受支持。
>
> 我特意在 9.2 上把 5.7/8.0 的老命令重跑了一遍，就是为了知道哪些结论不能直接搬到新版本。最典型的三个：`SHOW MASTER STATUS` 在 8.4 就被移除了，现在是 `SHOW BINARY LOG STATUS`；复制状态命令从 `SHOW SLAVE STATUS` 换成了 `SHOW REPLICA STATUS`，**连输出字段名都换了**（`Master_Host` → `Source_Host`）；`mysql_native_password` 从 8.4 默认禁用到 9.0 直接被删掉，9.2 的插件列表里已经查不到它。
>
> 所以我写脚本都带版本判断，不会把 8.0 的运维命令直接贴到 9.x 上。"

### 2. 面试官问"8.0 比 5.7 好在哪"

> "三个点：**执行能力**——5.7 没有窗口函数和 CTE，排名/分组这类需求只能自连接或存储过程手写；8.0.2 起有 `ROW_NUMBER() OVER (...)` 和 `WITH`，而且 8.0.18 加了 `EXPLAIN ANALYZE`，能看到真实耗时和真实行数，不再只信优化器的估算。
>
> **存储与运维**——8.0.30 把 redo log 的"文件大小 × 文件个数"两个旋钮合并成 `innodb_redo_log_capacity` 一个；8.0 起 DDL 是原子的，不会再留下半成品表。
>
> **可观测与安全**——8.0 引入直方图统计、不可见索引、函数索引、降序索引，能灰度删索引；`query_cache` 因为全局单锁被直接删除；认证默认换成 `caching_sha2_password`。但 8.0 也带来迁移成本：默认字符集从 latin1 变 utf8mb4、比较规则换 UCA 9.0，排序结果都可能不一样，所以升级必须先跑一遍 collation 兼容性检查。"

### 3. 面试官问"你们线上用的什么版本，为什么"

> "生产选 **LTS**：MySQL 8.4、Redis 7.4 这一类。理由是**回滚成本**——LTS 分支只修 bug 和安全补丁，行为不会突然变；Innovation 版本（9.x）一个季度就换一个版本，功能进得快，但它也意味着'今天能跑的命令，三个月后可能没了'（`SHOW MASTER STATUS` 就是这么消失的）。业务系统的回滚方案通常只准备一份，赌不起每季度换一次行为。
>
> 新特性并不是等 LTS 才用：可以先在 Innovation 版本上验证新特性（MySQL 的 VECTOR 类型、JavaScript 存储程序都在 9.x 先落地），验证完再进 LTS 升级。Redis 这边还要多考虑一层**许可证**：7.4 起不是 BSD 了，是 RSALv2 / SSPLv1，如果 Redis 是要打包进我们自己的商业产品的，法务必须过一遍，这是选版本时的一个非技术约束。
>
> 我们的升级流程是：先在从库做版本升级 + 跑一遍主从切换演练，再升主库，保留旧版本二进制和备份，这样出问题当天能退回去——因为跨大版本降级基本是不被支持的。"

### 4. 面试官问"新版本会不会有坑"

> "会，而且坑的形式是'**同一句话不再成立**'，不是'跑不起来'。
>
> 我自己的例子：`SHOW MASTER STATUS` 在 9.2 上直接报 `ERROR 1064 ... near 'MASTER STATUS' at line 1`，换成 `SHOW BINARY LOG STATUS` 才返回 `mysql-bin.000009 / 17921`。这个错误不严重——它当场就报错了。真正危险的是**不报错的那些**：`SHOW REPLICA STATUS` 在 9.2 上把字段名从 `Master_Host` 换成了 `Source_Host`，你的监控脚本如果按老字段名取值，拿到的是 `NULL` 而不是异常，图表上就是一条平线，你还以为是流量掉了。
>
> 还有一个更隐蔽的：`@@default_authentication_plugin` 在 9.2 报 1193，而 `@@skip_scan` 也报 1193——但前者是真的被删了，后者其实存在，只是它是 `optimizer_switch` 里的开关、从来就不是系统变量。同一个错误码，两种完全不同的原因。
>
> 所以我升级之后一定会做三件事：把老脚本里的管理命令全部跑一遍（`SHOW`、`information_schema`、`performance_schema` 都过一遍）、把变量名过一遍（`SHOW VARIABLES` 比对）、把连接认证方式确认一遍。这三步能在上线前把绝大部分版本漂移问题挖出来。"

---

## 六、自测（13 题）

> 先自己口述 60 秒，再展开答案要点。答案要能落到"命令 + 真实输出 + 版本号"。

<details>
<summary><b>1. MySQL 8.4 和 9.x 的区别是什么？为什么生产通常不追 Innovation 版本？</b></summary>

- 8.4 = 第一个 **LTS**（2024-04-30 发布），只修 bug 与安全补丁，支持期长（5 年主要 + 3 年延长）。
- 9.x = **Innovation**，季度发布（9.0.0 于 2024-07-01，9.2.0 于 2025-01-21），只在下一个 Innovation 发布前受支持；创新点：新特性、重构、**删除已弃用功能**、更严格的 SQL 标准符合性。
- 生产不上 Innovation 的原因：① **回滚成本**——跨版本降级不被支持，行为变更（如删命令、改默认值）会随版本落地；② 升级节奏是季度级，业务系统的兼容矩阵跟不上；③ LTS 才是"装了能长期不动"的版本。
- 官方：<https://dev.mysql.com/doc/refman/en/faqs-general.html>（A.1.1 各版本 GA 时间）、<https://blogs.oracle.com/mysql?p=3632>（2024-04 GA 发布公告）。
</details>

<details>
<summary><b>2. `SHOW MASTER STATUS` 在 9.2 上报错，怎么定位 binlog 位点？</b></summary>

- 原因：8.2 新增 `SHOW BINARY LOG STATUS`（并新增状态变量 `Com_show_binary_log_status`），8.4 **移除**了 `SHOW MASTER STATUS` 等 MASTER 系列语句。
- 实测输出：`ERROR 1064 (42000) ... near 'MASTER STATUS' at line 1`；正确命令返回 `File=mysql-bin.000009, Position=17921, Executed_Gtid_Set=a9f37afc-...:1-249`。
- 排查链：先 `SELECT VERSION()` 确认版本 → 换 `SHOW BINARY LOG STATUS` → 再用 `SHOW BINARY LOGS` 看文件列表。
- 官方：<https://dev.mysql.com/doc/relnotes/mysql/8.4/en/news-8-4-0.html>、<https://dev.mysql.com/doc/refman/9.2/en/show-binary-log-status.html>
</details>

<details>
<summary><b>3. MySQL 9.2 的复制元数据存在哪？和 5.7 的 `master.info` 有什么关系？</b></summary>

- 9.2：`mysql.slave_master_info` / `slave_relay_log_info` / `slave_worker_info` 三张表，**在从库上**（主库 `slave_master_info` 实测行数 0）。
- 5.7：文件 `master.info` / `relay-log.info`，由 `master_info_repository=FILE` / `relay_log_info_repository=FILE` 控制。
- 演进：8.0.20 起默认改为表 → 8.3 直接删除这两个选项，表成为唯一实现。
- 坑：字段名还保留 `Master_log_name` / `Host` / `User_name` / `Port`（历史包袱）。
- 官方：<https://dev.mysql.com/doc/refman/8.4/en/added-deprecated-removed.html>
</details>

<details>
<summary><b>4. `innodb_autoinc_lock_mode` 从 1 改成 2 换了什么？代价是什么？</b></summary>

- 5.7 默认 1（traditional）：每条 INSERT 取一次表级 AUTO-INC 锁，并发下是单点。
- 8.0 起默认 2（interleaved）：按块分配自增值，锁持有时间摊薄，**并发插入吞吐明显提升**。
- 代价：自增 id **不再连续**（每个事务拿到一段区间），需要 id 连续的业务要另想办法。
- 补充：本机 9.2 实测值 2；`variables_info` 显示 `VARIABLE_SOURCE=COMPILED` → **静态变量，运行时改不了**。
</details>

<details>
<summary><b>5. `innodb_rollback_on_timeout` 开关的两个取值分别导致什么后果？</b></summary>

- 默认 OFF：1205 锁等待超时**只回滚出错的那条语句**，事务继续存活，之前拿到的锁也还在。
- ON：1205 时**回滚整个事务**。
- 实测证据：超时后 `innodb_trx` 仍是 `RUNNING` 且 `trx_rows_locked=2`；超时后再次 `SELECT ... FOR UPDATE` 之前那条记录仍能成功拿到锁。
- 补充：9.2 里它是 `COMPILED`，只能改配置文件并重启；5.7 根本没有这个变量。
</details>

<details>
<summary><b>6. 为什么说"间隙锁之间不冲突，插入意向锁只和间隙锁冲突"？</b></summary>

- 间隙锁是 purely inhibitive：只阻止"插入"，不阻止别人也占坑。实测：A 持 `RECORD/X/supremum pseudo-record`，B 请求同一间隙立即成功（不等待）。
- 插入意向锁只声明"我要在这个间隙插一行"，所以只与**间隙型锁**（gap / next-key）冲突，与**纯记录锁**（`X,REC_NOT_GAP`）不冲突。
- 实测佐证：A 持 `X,REC_NOT_GAP`（id=2 的唯一等值锁），B 请求一个需要间隙锁的不存在行 → 立即成功。
- ⚠️ 完整的 `X,INSERT_INTENTION` 冲突矩阵为**官方文档口径**（只读环境无法真实 INSERT 验证）：<https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html>
</details>

<details>
<summary><b>7. RC 和 RR 的间隙锁差别，用 `performance_schema` 怎么证明？</b></summary>

- 同一事务 `SELECT ... WHERE id BETWEEN 100 AND 200 FOR UPDATE`：
  - RR → 101 条 `LOCK_MODE='X'`（next-key = 记录 + 间隙）+ 1 条 `X,REC_NOT_GAP`（区间左端间隙，LOCK_DATA=100）+ 表级 `IX`；
  - RC → 101 条全是 `X,REC_NOT_GAP`（**只有记录**）+ 表级 `IX`。
- 结论：RC 禁用的是"搜索/索引扫描"场景的 gap locking；外键与重复键检查仍会用间隙锁（官方口径，未实机验证）。
- 查法：`SELECT LOCK_TYPE, LOCK_MODE, LOCK_STATUS, COUNT(*) FROM performance_schema.data_locks WHERE OBJECT_SCHEMA='dblab' AND OBJECT_NAME='users' GROUP BY 1,2,3;`
</details>

<details>
<summary><b>8. `WHERE email = 0`（email 是 varchar）在 9.2 上真的索引失效了吗？</b></summary>

- 没有失效：`EXPLAIN SELECT id FROM users WHERE email = 0` → `type=index`、`key=uk_email`、`Extra=Using where; Using index`（覆盖索引扫描）。
- 真正的问题是**过滤性没了**：`SELECT COUNT(*) FROM users WHERE email = 0` 返回 **200000**（全部命中），因为 `email` 被转成数字 0，所有以非数字开头的邮箱都等于 0。
- `EXPLAIN ANALYZE` 显示 `Covering index scan on users using uk_email ... rows=200000`——索引读了 20 万行再逐行过滤。
- 修法：常量与列同类型（`WHERE email = '0'`），而不是加索引。
</details>

<details>
<summary><b>9. `skip_scan` 为什么不是系统变量？它什么时候会被用上？</b></summary>

- `SELECT @@skip_scan` 报 **1193 Unknown system variable**；它是 `@@optimizer_switch` 里的一个开关（9.2 实测 `skip_scan=on`）。
- 8.0.13 起引入（官方口径）。
- **触发前提**：索引能覆盖查询列。实测 `SELECT id FROM users WHERE age=30` → `type=range`、`Extra=Using where; Using index for skip scan`；而 `SELECT * ...` / `SELECT name ...` → `type=ALL`，因为要回表，优化器算下来全表扫更便宜。
- 原理：枚举 `(city, age)` 索引首列 `city` 的每个不同值（本机 7 个），再用二元组定位 `age`。
</details>

<details>
<summary><b>10. Redis 里 `OBJECT FREQ` 和 `OBJECT FREQUENCY` 有什么区别？</b></summary>

- `OBJECT FREQUENCY` **不存在**：`ERR unknown subcommand 'FREQUENCY'. Try OBJECT HELP.`
- 正确命令是 `OBJECT FREQ`（Redis 7.0 引入）。
- 且只在 **LFU 策略**下有数据：本机 `maxmemory-policy=allkeys-lru`，执行 `OBJECT FREQ` 报 `ERR An LFU maxmemory policy is not selected, access frequency not tracked...`——因为 LRU 策略不维护访问频率计数器。
- 官方：<https://redis.io/docs/latest/commands/object-freq/>
</details>

<details>
<summary><b>11. `hash-max-listpack-entries` 在 6.2 / 7.0 / 7.4 分别叫什么、默认多少？</b></summary>

- 6.2：`hash-max-ziplist-entries`，默认 **512**；7.0 起改名 `hash-max-listpack-entries`，默认仍是 **512**；7.2 增加 `set-max-listpack-entries`=128 / `set-max-listpack-value`=64。
- 本机 7.4.2 `CONFIG GET` 返回 **128**，但这是 `scripts/local/redis-master.conf` 显式写的，不是默认值。
- 升级事故点：6.2 的配置文件直接拿到 7.x 上会因未知参数 `hash-max-ziplist-entries` 启动失败。
- 官方：<https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization>
</details>

<details>
<summary><b>12. Redis 7.x 的 AOF 在磁盘上长什么样？为什么要改结构？</b></summary>

- 实测目录 `.runtime/redis/appendonlydir/`：`appendonly.aof.manifest`(88B)、`appendonly.aof.1.base.rdb`(88B)、`appendonly.aof.1.incr.aof`(24593B)。
- `INFO persistence`：`aof_enabled:1`、`aof_base_size:88`、`aof_current_size:24681`。
- 6.x 是单个 `appendonly.aof` 文件；7.0 改为 manifest + base(RDB 快照) + incr(增量) 多段式。
- 原因：rewrite 不再需要"写临时文件再改名"的长时间阻塞，可以随时切 base，也便于多段增量。
- 官方：<https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/>
</details>

<details>
<summary><b>13. Redis 6.2 → 7.x → 8.0，升级时最该检查的三件事是什么？</b></summary>

- **配置项改名**：6.2 的 `hash-max-ziplist-entries` / `zset-max-ziplist-entries` 在 7.0 变成 `*-listpack-*`，旧 conf 直接启动失败。
- **编码与文件结构**：`OBJECT ENCODING` 的取值会变（`ziplist` → `listpack`、小 list 由 `quicklist` 变 `listpack`）；AOF 从单文件变 manifest 多段式，备份/巡检脚本要跟着改。
- **许可证与产品形态**：7.4 起不再是 BSD-3（RSALv2 / SSPLv1，8.0 起加 AGPLv3）；8.0 起 Redis Stack 的模块全部内置，Redis Stack 在 2025-09-15 起对 6.2/7.2/7.4 停止发补丁。
- 官方：<https://github.com/redis/redis/releases/tag/8.0.0>、<https://redis.io/blog/redis-8-ga/>
</details>

---

## 七、维护说明

### 7.1 什么时候要更新这张表

| 触发条件 | 要做什么 |
|---|---|
| 实验室升级 MySQL / Redis 版本 | 重跑第四节全部验证命令，更新"9.2（本机实测）"/"7.4（本机实测）"两列；旧版本列的历史结论保留（面经里还会遇到） |
| 官方发布新版本 | 先看 MySQL `mysql-nutshell` / release notes 的"新增、弃用、删除"三段；Redis 看 `release-notes` 与 GitHub Releases；把**被移除的语法**补进第四节（那是最容易被追问的） |
| 发现自己写的某个结论被同事反驳 | 回到实机复现；复现不出来的，降级为【官方】或【推断】并标注，不要留"听起来对"的结论 |
| 面试真题里出现新的版本陷阱 | 追加到第四节，格式必须是"❌ 说法 → ✅ 实际情况 → 可执行验证命令 + 真实输出" |

### 7.2 结论的三种标注（写这张表的人必须守住）

- **【实测】**：本机跑出来的，输出原文贴在第四节，可以直接对线；
- **【官方】**：官方文档口径，**必须附官方 URL**；没有 URL 的说法降级为【推断】；
- **【推断】**：由前两者推导，面试时要说"这是我的推断"，不要伪装成验证过。

### 7.3 官方来源 URL 清单

**MySQL**

- 版本与生命周期总览：<https://dev.mysql.com/doc/refman/en/faqs-general.html>（各版本 GA 时间、Innovation/LTS 划分）
- MySQL 8.4 GA 公告（2024-04-30）：<https://blogs.oracle.com/mysql?p=3632>
- MySQL 8.4 release notes（MASTER 系列语句移除清单）：<https://dev.mysql.com/doc/relnotes/mysql/8.4/en/news-8-4-0.html>
- MySQL 8.4 新增/弃用/移除的变量与选项：<https://dev.mysql.com/doc/refman/8.4/en/added-deprecated-removed.html>
- MySQL 8.0 "What's New"：<https://dev.mysql.com/doc/refman/8.0/en/mysql-nutshell.html>
- MySQL 9.2 "What's New"：<https://dev.mysql.com/doc/refman/9.2/en/mysql-nutshell.html>
- MySQL 9.2 release notes：<https://dev.mysql.com/doc/relnotes/mysql/9.2/en/news-9-2-0.html>
- `SHOW BINARY LOG STATUS`：<https://dev.mysql.com/doc/refman/9.2/en/show-binary-log-status.html>
- `SHOW REPLICA STATUS`：<https://dev.mysql.com/doc/refman/9.2/en/show-replica-status.html>
- `mysql_native_password` 生命周期（8.0.34 弃用 / 8.4 默认禁用 / 9.0.0 移除）：<https://dev.mysql.com/doc/refman/8.4/en/native-pluggable-authentication.html>
- InnoDB 锁与冲突矩阵：<https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html>
- 事务隔离级别与 gap locking：<https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-isolation-levels.html>
- 原子 DDL：<https://dev.mysql.com/doc/refman/8.0/en/atomic-ddl.html>
- InnoDB 系统变量（`innodb_redo_log_capacity` 等）：<https://dev.mysql.com/doc/refman/8.0/en/innodb-parameters.html>
- `EXPLAIN` / `EXPLAIN ANALYZE`：<https://dev.mysql.com/doc/refman/8.0/en/explain.html>
- `utf8mb3` 弃用：<https://dev.mysql.com/doc/refman/8.0/en/charset-unicode-utf8mb3.html>

**Redis**

- Release notes 总入口：<https://redis.io/docs/latest/operate/oss_and_stack/stack-with-enterprise/release-notes/redisce/>
- GitHub Releases（各版本 tag 与说明）：<https://github.com/redis/redis/releases>
- Redis 8.0 GA 博客（许可证变更 + Stack 合并）：<https://redis.io/blog/redis-8-ga/>
- Redis 8.0.0 release notes（License change / 内置模块）：<https://github.com/redis/redis/releases/tag/8.0.0>
- 内存优化与 listpack 阈值默认值对照：<https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization>
- 持久化（AOF / RDB / manifest）：<https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/>
- 淘汰策略与 LFU：<https://redis.io/docs/latest/develop/reference/eviction/>
- `OBJECT FREQ`：<https://redis.io/docs/latest/commands/object-freq/>
- `EXPIRE`（NX/XX/GT/LT）：<https://redis.io/docs/latest/commands/expire/>
- `GETDEL`：<https://redis.io/docs/latest/commands/getdel/>
- `ZDIFF`：<https://redis.io/docs/latest/commands/zdiff/>
- Lua 与 Redis Functions：<https://redis.io/docs/latest/develop/programmability/eval-intro/>、<https://redis.io/docs/latest/develop/programmability/functions-intro/>

**版本号与发布时间（用于本表引用）**

| 产品 | 版本 | 发布时间 | 来源 |
|---|---|---|---|
| MySQL | 5.7 GA（5.7.9） | 2015-10-21 | MySQL FAQ A.1.1 |
| MySQL | 5.7 停止开发（5.7.44） | 2023-10-25 | MySQL FAQ A.1.1 |
| MySQL | 8.0 GA（8.0.11） | 2018-04-19 | MySQL FAQ A.1.1 |
| MySQL | 8.0.34 转 bugfix-only | 2023-07 起 | MySQL FAQ A.1.1 |
| MySQL | 8.4.0 LTS | 2024-04-30 | Oracle MySQL Blog |
| MySQL | 9.0.0 Innovation | 2024-07-01 | MySQL FAQ A.1.1 |
| MySQL | 9.2.0 Innovation | 2025-01-21 | MySQL 9.2 release notes |
| Redis | 6.0.0 | 2020-04-30 | Redis Releases / endoflife.date |
| Redis | 6.2.0 | 2021-02-22 | Redis Releases / endoflife.date |
| Redis | 7.0.0 | 2022-04-27 | Redis Releases / endoflife.date |
| Redis | 7.2.0 | 2023-08-15 | Redis Releases / endoflife.date |
| Redis | 7.4.0 | 2024-07-29 | Redis Releases / endoflife.date |
| Redis | 8.0.0 | 2025-05-02 | GitHub Releases 8.0.0 |
