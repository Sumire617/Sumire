# sqlforge 实验索引

> 8 个实验，覆盖 MySQL 与 Redis 的核心机制。**每个实验都必须自己敲命令**，并在结论表里写下"观察 → 结论"。
> 实验环境见 `../README.md`。

---

## 一、环境准备（每次开工先确认）

```bash
# 启动（幂等，重复执行安全）
pwsh -File scripts/start-local.ps1

# 快速自检
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "SELECT COUNT(*) FROM users;"
redis-cli -h 127.0.0.1 -p 6380 PING
```

---

## 二、实验地图

| Lab | 主题 | 对应笔记 | 预计耗时 | 核心验证点 |
|---|---|---|---|---|
| `mysql/lab01-index-compare` | 索引对比与执行计划 | `notes/mysql/02-index.md` | 60 min | 索引前后执行计划差异、覆盖索引 vs 回表、5 类索引失效实测 |
| `mysql/lab02-transaction-isolation` | 隔离级别与 MVCC | `notes/mysql/03-transaction-mvcc.md` | 60 min | 脏读/不可重复读/幻读四现象复现、快照读 vs 当前读 |
| `mysql/lab03-locks-deadlock` | 锁、间隙锁与死锁 | `notes/mysql/04-locks.md` | 75 min | 行锁互等、间隙锁阻塞插入、真实死锁现场抓取与解法 |
| `mysql/lab04-log-crash` | 日志与崩溃恢复 | `notes/mysql/05-logs.md` | 60 min | redo/binlog/undo 分工、两阶段提交、崩溃后的事务恢复 |
| `redis/lab01-data-structures-perf` | 数据结构与编码 | `notes/redis/01-data-structures.md` | 45 min | OBJECT ENCODING、listpack→hashtable 转换阈值、内存占用对比 |
| `redis/lab02-persistence` | RDB/AOF 与恢复 | `notes/redis/02-persistence-replication.md` | 60 min | 三种 fsync 的取舍、AOF 重写、混合持久化、重启后数据状态 |
| `redis/lab03-cache-pitfalls` | 缓存三大问题 | `notes/redis/04-cache-design.md` | 60 min | 穿透/击穿/雪崩的复现与监控观测、一致性时序差异 |
| `redis/lab04-lock-bigkey` | 分布式锁与大 key | `notes/redis/05-lock-concurrency.md`、`06-performance-diagnosis.md` | 75 min | 错误加锁→正确加锁、Lua 原子释放、令牌桶限流、BigKey 事故与治理 |

---

## 三、实验纪律

**每个实验开始前，先在纸上/记事本写下你的预期。** 具体要求：

1. 动手前：写下"我认为会发生什么"（3 条以上）
2. 动手中：命令和真实输出都要留痕（复制到结论区）
3. 结束后：填结论表 —— 「观察到的现象 | 我原本以为 | 实际结论 | 是否推翻了我的认知」
4. 收尾：**执行清理段**，把临时索引、临时 key、会话参数全部恢复

跳过第 1 步就等于没做实验 —— 你只是在看别人的结论。

---

## 四、两个实验的重度提醒

### `mysql/lab04-log-crash` 会终止 MySQL 进程

该实验需要模拟崩溃（kill mysqld），**只影响 sqlforge 的 3307 实例**，
你本机 3306 上已有的 MySQL 服务不受影响。开始前请确认：

```bash
# 确认 3307 是 sqlforge 的实例
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' -e "SELECT @@datadir, @@port, @@server_id;"
# 预期：datadir 指向 G:/Sumire/sqlforge/.runtime/mysql/data，port=3307，server_id=1
```

确认无误后再执行崩溃步骤，README 里有完整的恢复流程。

### `redis/lab02-persistence` 会改运行时配置

`CONFIG SET appendonly`、`maxmemory-policy` 等是运行时生效的全局配置。
实验结束后**必须**用清理段恢复，否则会影响后续实验（尤其是淘汰策略相关的 lab）。

---

## 五、跨实验联动（进阶）

把单个实验串起来，能回答更难的追问：

| 组合 | 能回答的问题 |
|---|---|
| lab01 + lab02 | "索引优化后事务隔离级别下的锁行为有什么变化？" |
| lab02 + lab03 | "MVCC 为什么能减少锁冲突？什么情况下它不生效（当前读）？" |
| lab03 + lab04 | "死锁发生时，redo log 处于什么状态？" |
| lab01 + lab05(Redis) | "缓存层加了什么之后，数据库索引还需要怎么设计？" |
| lab02 + lab03(Redis) | "Redis 单线程为什么还需要分布式锁？多机呢？" |
| lab04(Redis) + lab04(MySQL) | "缓存与数据库的一致性，怎么用 binlog 订阅实现？" |
