# sqlforge · 数据库面试实战实验室

> 目标不是"背完八股"，而是做到：**每个知识点都能讲清因果链、都能用命令验证、都能迁移到真实场景**。
> 本目录是 MySQL + Redis 的完整学习与实战工作区。

---

## 一、30 秒上手

```bash
# 启动实验环境（MySQL 主从 + Redis 主从，幂等，重复执行安全）
pwsh -File scripts/start-local.ps1

# 停止
pwsh -File scripts/stop-local.ps1
```

连接：

```bash
# MySQL 主库
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
# MySQL 从库（只读）
mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab
# Redis 主库
redis-cli -h 127.0.0.1 -p 6380
# Redis 从库
redis-cli -h 127.0.0.1 -p 6381
```

> ⚠️ **Windows PowerShell 下必须把 `-h` `-P` `-p` 和参数值用空格分开**。
> 紧凑写法会被 PowerShell 在第一个小数点处拆断：
>
> ```text
> mysql -h127.0.0.1 -P 3307 -u root -proot123456 dblab
> ```
>
> 上面这行在 PowerShell 下会把主机名解析成 `127`，报
> `ERROR 2005: Unknown MySQL server host '127'`。
> 本仓库所有命令都采用空格分隔写法。

首次启动会自动建库建表并生成 **20 万用户 + 100 万订单 + 5000 商品**（约 30~90 秒）。
彻底重置：`pwsh -File scripts/start-local.ps1 -Reset`

### Docker 方式（可选）

仓库同时提供 `docker-compose.yml`（MySQL 主从 + Redis 主从）。但**国内网络直连 Docker Hub
通常会超时拉不到镜像**，需要先配置镜像加速器；本机已有 MySQL/Redis 时优先用上面的本机方式。
如果要用 Docker，容器内端口与本机实例一致（容器内 MySQL 3306、Redis 6379，宿主机映射到 3307/6380），
实验命令按宿主机端口写即可。

---

## 二、这套材料的"实机核对"状态（重要）

普通面经汇总最大的问题是**版本漂移**：8.0 的结论搬到 9.2 上要么报错，要么结论已经变了。
本套材料在成稿后做了**一轮实机审计 + 定向修订**，所有关键论断都对着真实实例复核过。

### 已核对的项（举例）

| 结论 | 通用资料的写法 | 本套材料实测（MySQL 9.2.0 / Redis 7.4.2） |
|---|---|---|
| `SHOW MASTER STATUS` | 到处在用 | **9.2 已移除**（报 1064），必须用 `SHOW BINARY LOG STATUS` |
| 复制元数据表 | `mysql.source_log_info` | 9.2 是 `slave_master_info` / `slave_relay_log_info` / `slave_worker_info` |
| `innodb_autoinc_lock_mode` | "默认 1" | **默认 2**（8.0 起） |
| 插入意向锁 | "与记录锁也冲突" | 只与间隙锁 / next-key 锁冲突，**与记录锁不冲突** |
| 隐式类型转换 | "必然索引失效" | 8.0/9.2 **不再必然全表扫**（`type=index`）；根因是**列被转成数字**（`email=0` 命中全部 20 万行） |
| `age` 单列查询 | "`key=NULL`，走全表" | 9.2 走 **`skip scan`**（`Using index for skip scan`）——**但只在覆盖索引查询下成立**：`SELECT id ... WHERE age=30` 走 skip scan；`SELECT *` / `SELECT name` 要回表，直接退化成 `type=ALL` 全表扫 |
| `LOCK_TYPE` | 列出 `GAP` / `INSERT_INTENTION` | `data_locks.LOCK_TYPE` 只有 `RECORD/TABLE/PAGES/TABLESPACE/FILE`，锁种类看 `LOCK_MODE` |
| 1205 锁等待超时 | "必须回滚整个事务" | `innodb_rollback_on_timeout=OFF`（默认）时**只回滚那条语句** |
| RC 间隙锁 | "RC 没有间隙锁" | 官方口径：RC 下 gap locking 对**搜索与索引扫描禁用**，仅用于外键/重复键检查 |
| `OBJECT FREQUENCY` | 文档里这么写 | 7.4 只有 **`OBJECT FREQ`**，且非 LFU 策略报错 |
| `hash-max-listpack-entries` | "默认 128" | 7.4 内建默认 **512**（本实验环境显式设为 128） |
| AOF 结构 | "一个 appendonly.aof 文件" | 7.x 是 **manifest + base.rdb + incr.aof** 多段式 |
| `SHOW REPLICA STATUS` 在主库上 | "会报错" | **返回空集、不报错**；只有旧名 `SHOW SLAVE STATUS` 才报 1064。「报错 vs 空集」正是判断"当前是不是主库"的分界 |
| 认证插件 | "MySQL 还有 `mysql_native_password`" | 9.2 插件列表里**已完全没有**它（8.0.34 弃用 → 8.4 默认禁用 → 9.0 移除），只剩 `caching_sha2_password` / `sha256_password`；`default_authentication_plugin` 变量也已移除，改用 `authentication_policy` |
| `innodb_log_file_size` | "决定 redo log 大小" | 9.2 **不再决定**：实测 redo 磁盘 = 32 个文件 × 2MB = 64MB = `innodb_redo_log_capacity`；`innodb_log_file_size` 还在但已名存实亡 |
| 旧变量名 | `tx_isolation` / `expire_logs_days` | 9.2 是 `transaction_isolation` / `binlog_expire_logs_seconds`（单位由**天变秒**） |
| Redis 配置项改名 | 老 conf 直接拷到新版 | 6.2 的 `hash-max-ziplist-entries` 在 7.x 上是**未知参数，会导致实例启动失败** → 必须改成 `hash-max-listpack-entries` |
| Redis 小 list 编码 | "list 都是 quicklist" | 7.x 小 list 是 **`listpack`**（实测 3 元素 = listpack，200 元素 = quicklist），超过 `list-max-listpack-size`（128）才退化 |
| `key_len` 的 VARCHAR 前缀 | "`n<256` 用 1 字节前缀，`VARCHAR(32)` utf8mb4 = **129**" | 8.0/9.2 实测**一律 2 字节前缀**：`VARCHAR(32)` utf8mb4 NOT NULL = **130**、可空 = **131**；`VARCHAR(128)` = **514**；`VARCHAR(32)` latin1 = **34**；`INT` = 4、可空 = 5 |
| `SET ... ISOLATION LEVEL REPEATABLE-READ` | 到处这么写 | **语法错误**（`ERROR 1064 ... near '-READ'`）——`SET` 语句里关键字**必须用空格** `REPEATABLE READ`；连字符形式只出现在 `@@transaction_isolation` 的**变量值**里 |

### 审计方式

- **静态核对**：所有 SQL 的表名/列名/索引名逐一比对 `scripts/init-mysql.sql`；变量作用域用 `performance_schema.variables_info` 判定。
- **实机复核**：在 `127.0.0.1:3307` / `:3308` 上跑只读查询（`EXPLAIN` / `EXPLAIN ANALYZE` / `SHOW` / `information_schema` / `performance_schema`），把每条"预期观察"改成真实行为。
- **命令级验证**：题库里的 21 个 Python 实现全部实跑、6 段 Lua 在真实 Redis 上 `EVAL` 通过、12 组 SQL 在真实 MySQL 上跑 `EXPLAIN`（深度分页实测 **521ms → 延迟关联 38.3ms → Keyset 13.6ms**）。
- **Redis 命令批量验证**：193 条 redis-cli 命令逐条执行校验（单连接 + ECHO 标记法）。

> 材料里凡是标了「以官方文档为准」「版本差异」的地方，都是**真的存在版本差异**，不是偷懒——
> 面试时遇到版本追问，恰恰是这些点最能体现你真动手跑过。

---

## 三、目录地图

```
sqlforge/
├── README.md                  ← 你在这里：环境、地图、用法
├── PLAN.md                    ← 8 周学习计划 + 两条路径（实习校招 / 社招跳槽）+ 验收标准
├── PLAN-4weeks.md             ← 时间不够时用：8 周压成 4 周的压缩版（含 3 周/2 周/1 周兜底）
├── CHECKLIST.md               ← 可勾选的进度追踪表
├── docker-compose.yml         ← 可选：MySQL 主从 + Redis 主从（容器版）
├── scripts/
│   ├── start-local.ps1        ← 一键启动本机实验环境（幂等）
│   ├── stop-local.ps1         ← 一键停止（只停 sqlforge 进程，不碰你本机 3306 的 MySQL）
│   ├── init-mysql.sql         ← 建库建表 + 百万级测试数据生成（幂等）
│   ├── init-redis.conf        ← Redis 实验配置（Docker 版）
│   ├── setup-mysql-replica.sh ← 一键搭主从复制（Docker 版）
│   ├── normalize.py           ← 文本规范化（统一参数写法 + CRLF 行尾），新增文件后可复跑
│   └── local/                 ← 本机实例配置：mysql-master.cnf / mysql-replica.cnf / redis-master.conf / redis-replica.conf
├── notes/                     ← 原理笔记（先读，再做 lab，再做题）
│   ├── 00-learning-method.md  ← 方法论：怎么学才能内化
│   ├── mysql/                 ← 8 篇
│   ├── redis/                 ← 6 篇
│   └── 09-version-matrix.md   ← 版本口径对照表：5.7/8.0/9.2 + Redis 6.2/7.0/7.4
├── labs/                      ← 可动手实验（每个 lab 对应笔记的验证环节）
│   ├── README.md              ← 实验地图与纪律
│   ├── mysql/                 ← 4 个 lab
│   └── redis/                 ← 4 个 lab
└── questions/                 ← 题库（自测 → 追问 → 场景 → 手写）
    ├── mysql-qa.md
    ├── redis-qa.md
    ├── scenario-design.md
    ├── handwrite.md
    └── drill-lock-mvcc-optimize.md  ← 锁/MVCC/SQL 优化专项强化 + 3 套限时模考卷
```

### 三个入口：先按时间选，再按弱项补

| 你现在的情况 | 走哪条 |
|---|---|
| 距离面试还有 8 周以上 | `PLAN.md` 主线，按周推进 |
| 距离面试 ≤ 4 周 / 每天只能挤 1 小时 | `PLAN-4weeks.md`，它直接告诉你**砍什么、怎么补** |
| 八股能背但追问就崩 | `questions/drill-lock-mvcc-optimize.md`，60+ 道追问链式专项题 + 3 套限时模考卷 |
| 被问"你用的什么版本"答不上来 | `notes/09-version-matrix.md`，5.7/8.0/9.2 与 Redis 6.2/7.0/7.4 的口径对照 + 面经陷阱清单 |

> **不要把 8 周和 4 周混着跑**：两套计划的时间分配是互斥的，混着跑必然两边都做不透。
> 拿不准就先用 `PLAN-4weeks.md` 的「怎么用这份计划」一节判断，再回 8 周版。

---

## 四、这套材料怎么用（重要）

**不要按顺序通读全部文件。** 正确循环是每个知识点走一遍这个闭环：

```
读笔记（notes/xx.md）        建立因果链
    ↓
做实验（labs/xx/）          自己动手复现，确认笔记没骗你
    ↓
做实验记录                  在 lab 的"结论"里写"我观察到什么 → 证明了什么"
    ↓
做题（questions/）          60 秒口述答案，录音
    ↓
对答案 → 错的进错题本        ★ 内化发生在这一步
    ↓
隔 3 天 / 7 天 / 21 天重答   间隔复习（见 notes/00-learning-method.md）
```

**核心判据**：一个知识点如果你只能复述结论、说不出"不这样设计会出什么问题"、也没亲手验证过，
面试时被追问一层就会崩。三个条件同时满足才算学会。

---

## 五、实验环境约定

| 项目 | 主 | 从 | 说明 |
|---|---|---|---|
| MySQL | `127.0.0.1:3307` | `127.0.0.1:3308` | 9.2，GTID 开启，从库 `super_read_only` |
| Redis | `127.0.0.1:6380` | `127.0.0.1:6381` | 7.4，AOF+RDB 双开 |
| MySQL 账号 | `root` / `root123456`，库名 `dblab` | 同左 | 复制账号 `repl` / `repl123456` |
| Redis | 无密码 | 无密码 | 主库可写，从库只读 |

- Redis `maxmemory 128mb`、淘汰策略 `allkeys-lru`（淘汰实验里会临时用 `CONFIG SET` 调小）
- MySQL 慢日志阈值 `0.2s`，落在 `.runtime/mysql/slow.log`
- **你自己的 3306 MySQL 服务不会被影响**，端口和 datadir 完全隔离在 `sqlforge/.runtime/` 下

常用排查：

```bash
docker compose logs -f mysql    # 用本机方式时改为看 .runtime/*/error.log
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' -e "SHOW ENGINE INNODB STATUS\G"
redis-cli -h 127.0.0.1 -p 6380 INFO memory
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 10
```

---

## 六、常用命令速查

**MySQL（加锁 / 看执行计划 / 看复制）**

```sql
-- 当前事务与锁
SELECT * FROM information_schema.INNODB_TRX;
SELECT * FROM performance_schema.data_locks;
SELECT * FROM performance_schema.metadata_locks;
-- 最近一次死锁
SHOW ENGINE INNODB STATUS\G          -- 搜 "LATEST DETECTED DEADLOCK"
-- 执行计划
EXPLAIN ANALYZE SELECT ...;
-- 索引统计与未使用索引
SHOW INDEX FROM orders;
SELECT * FROM sys.schema_unused_indexes;
-- 复制状态（在从库上执行）
SHOW REPLICA STATUS\G
```

**Redis**

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO              # 段信息
redis-cli -h 127.0.0.1 -p 6380 INFO memory
redis-cli -h 127.0.0.1 -p 6380 SLOWLOG GET 20
redis-cli -h 127.0.0.1 -p 6380 --bigkeys
redis-cli -h 127.0.0.1 -p 6380 --memkeys
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats
redis-cli -h 127.0.0.1 -p 6380 MONITOR           # 观察真实命令流（慎用，会拖慢）
redis-cli -h 127.0.0.1 -p 6380 INFO replication
```

---

## 七、常见问题

**Q: PowerShell 报 `Unknown MySQL server host '127'`？**
参数没加空格。写 `mysql -h 127.0.0.1 -P 3307`，不要写紧凑形式 `-h127.0.0.1`。
（PowerShell 会把紧凑形式在第一个小数点处拆断，`-h127.0.0.1` 被解析成主机名 `127`。
Redis 同理：`redis-cli -h 127.0.0.1 -p 6380` 要分开写；
但密码 `-p` 与值不能拆开——`mysql -p root123456` 会被当成"库名"，密码必须连写成 `'-proot123456'`。）

**Q: 密码到底怎么写？`'-proot123456'` 还是 `'''-proot123456'''`？**
**用单层**：`'-proot123456'`。本套材料统一用这种写法，bash 和 PowerShell 下都成立。

三引号写法只在 bash 下成立，在 PowerShell 下会**静默传错**：

| 写法 | bash | PowerShell（实测） |
|---|---|---|
| `'-proot123456'` | ✅ mysql 收到 `-proot123456` | ✅ mysql 收到 `-proot123456` |
| `'''-proot123456'''` | ✅ | ❌ mysql 收到 `'-proot123456'`——**多了一对单引号** |
| `--password=root123456` | ✅ | ✅ 最保险，两边都不依赖引号 |

PowerShell 的原生命令参数传递会把字符串用双引号重新包一层；
写三引号时，多出来的那层单引号会被当成密码内容原样送进去，
报的是 `Access denied`（而不是"参数不识别"），很容易误判成密码本身写错了。

> 自证方法：`mysql --print-defaults -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab`
> 会打印 "mysql.exe would have been started with the following arguments: ..."，
> 能**直接看到** mysql 到底收到了什么参数。排查传参问题先跑这一条。

**Q: 端口被占用怎么办？**
改 `scripts/local/*.cnf` 里的 `port` 和对应启动脚本里的端口即可；数据目录互相独立。

**Q: 数据重复或想重来？**
`pwsh -File scripts/start-local.ps1 -Reset`（会删掉 `.runtime` 全部重来）。
只想跳过灌 100 万行数据：`pwsh -File scripts/start-local.ps1 -SkipSeed`。

**Q: MySQL 报 `Access denied`？**
密码是 `root123456`。首次启动时脚本会自动把空密码改成统一密码；
如果你手动改过 `scripts/local/mysql-master.cnf` 里的配置，需 `-Reset` 后重跑。

**Q: 从库是只读的，写入报错？**
预期行为（`super_read_only=ON`）。主从复制由 `start-local.ps1` 自动配置好。

**Q: Docker 拉镜像超时？**
国内直连 Docker Hub 通常不通。本机已有 MySQL/Redis 时直接用 `start-local.ps1`；
想用 Docker 就先配镜像加速器。

**Q: 不想在本机跑？**
把 `docker-compose.yml` 拷到有镜像的机器上跑，实验命令里的宿主机端口保持 3307/3308/6380/6381 即可。

**Q: 想把整个目录换个位置/改名？**
可以，但要按这个顺序走，漏一步都会起不来：

1. **先停环境**：`pwsh -File scripts/stop-local.ps1`（务必停干净——进程还占着目录时改名会报"拒绝访问"）
2. **改配置里的绝对路径**：`scripts/local/*.cnf`、`*.conf` 里的 `datadir` / `dir` / `log-bin` / `relay-log` 都是绝对路径
3. **改 `.index` 文件**：MySQL 的 binlog 索引存的是**绝对路径**（`mysql-bin.index` / `relay-bin.index`），目录搬家后不改就会报
   `File '...mysql-bin.000002' not found` → `ERROR Could not open log file` → 直接 Aborting
4. **改各处文档里的路径引用**（本目录的 README / labs 里写了不少绝对路径）
5. 再 `pwsh -File scripts/start-local.ps1`

> 第 3 步是大多数人卡住的地方：**报错信息里出现的是旧路径**，第一反应是"配置没改对"，
> 实际上是 binlog 索引文件里存着旧路径。直接改 `.index` 里的路径即可（不要删文件，删了复制关系会断）。

**Q: 启动脚本会弹 4 个黑框？关掉终端服务就停了？**
都不会了，脚本已改成静默启动（`Start-Process -WindowStyle Hidden`）。
实测结果：命令约 18 秒正常返回、4 个进程顶层窗口 `visible=0`、启动它的 shell 退出后服务照常存活。

这是 Windows 进程启动的经典坑，四种写法实测对照：

| 写法 | 弹黑框 | 外层命令及时返回 | 关掉终端服务还活着 |
|---|---|---|---|
| `Start-Process -RedirectStandardOutput x.log` | 否 | **否（挂死）** | 是 |
| `Win32_Process.Create`（WMI） | **是** | 是 | 是 |
| `.NET ProcessStartInfo`（`UseShellExecute=false`） | 否 | **否（挂死）** | 是 |
| `Start-Process -WindowStyle Hidden`（本脚本采用） | 否 | 是 | 是 |

两个坑的成因完全不同，值得分清：

- **挂死**：一旦做标准流重定向，`CreateProcess` 的 `bInheritHandles` 会被置为 `TRUE`，
  子进程继承父进程的 stdout **管道句柄** → 父管道在子进程存活期间永远不 EOF →
  外层 shell 等到超时。`.NET ProcessStartInfo` 即使不重定向，也会把父 stdout 直接传给子进程，同一个坑。
- **弹框**：WMI 创建的进程归 WMI 服务进程所有，拿不到父进程的控制台，只能新分配一个 → 黑框。

解法是走 `ShellExecute` 路径（`Start-Process` 不加任何重定向即走这条路）：
`bInheritHandles=FALSE`（不继承管道）+ `SW_HIDE`（隐藏新控制台）+ 新控制台与父终端解耦（关终端不影响服务）。

日志不依赖 stdout：MySQL 走 cnf 的 `log-error`，Redis 走 conf 的 `logfile`。
排查时直接看 `.runtime/mysql/error.log` 与 `.runtime/redis/redis.log`。
