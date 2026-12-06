# sqlforge 进度追踪

> 用法：每完成一项就勾选。**"读过"不算完成，"能复述 + 能验证"才勾**。
> 建议复制本文档到自己的 Obsidian/Notion 同步进度，或直接在此文件上改。

---

## 一、环境就绪

- [ ] Docker 环境启动成功（`docker compose up -d`）
- [ ] MySQL 主库可连接，能看到 `users` / `orders` 表各 100 万级数据
- [ ] MySQL 主从复制跑通（`pwsh -File scripts/start-local.ps1` 自动配置，从库执行 `SHOW REPLICA STATUS\G` 确认两个 Running 都是 Yes）
- [ ] Redis 主库可连接，`INFO` 正常
- [ ] Redis 主从复制可见（`redis-cli -p 6381 info replication`）

## 二、MySQL 原理（8 篇笔记）

- [ ] `01-innodb-storage.md` 存储引擎与数据组织
- [ ] `02-index.md` 索引原理与设计
- [ ] `03-transaction-mvcc.md` 事务、隔离级别、MVCC
- [ ] `04-locks.md` 锁机制
- [ ] `05-logs.md` 日志体系与崩溃恢复
- [ ] `06-replication-ha.md` 主从复制与高可用
- [ ] `07-sql-optimization.md` SQL 优化与执行计划
- [ ] `08-sharding-distributed-tx.md` 分库分表与分布式事务
- [ ] `09-version-matrix.md` 版本口径对照表（5.7/8.0/9.2 + Redis 6.2/7.0/7.4）

## 三、Redis 原理（6 篇笔记）

- [ ] `01-data-structures.md` 数据结构与选型
- [ ] `02-persistence-replication.md` 持久化与主从
- [ ] `03-expiry-eviction.md` 过期删除与内存淘汰
- [ ] `04-cache-design.md` 缓存设计三大问题与一致性
- [ ] `05-lock-concurrency.md` 分布式锁与并发
- [ ] `06-performance-diagnosis.md` 性能诊断与热点治理

## 四、实验（每个 lab 都要写出结论）

- [ ] MySQL lab01 索引对比与执行计划
- [ ] MySQL lab02 隔离级别与 MVCC 实测
- [ ] MySQL lab03 锁、间隙锁与死锁
- [ ] MySQL lab04 日志与崩溃恢复
- [ ] Redis lab01 数据结构与性能实测
- [ ] Redis lab02 RDB/AOF 持久化对比与恢复
- [ ] Redis lab03 缓存穿透/击穿/雪崩复现
- [ ] Redis lab04 分布式锁与大 key 治理

## 五、题库

- [ ] `mysql-qa.md` 八股自测（目标：90% 能在 60 秒内答出）
- [ ] `redis-qa.md` 八股自测
- [ ] `scenario-design.md` 场景设计题（能按五步结构答完）
- [ ] `handwrite.md` 手写题（**全程不查资料**）
- [ ] `drill-lock-mvcc-optimize.md` 锁/MVCC/SQL 优化专项强化（追问链式，不止背结论）

## 六、错题本

- [ ] 建好错题本（模板见 `notes/00-learning-method.md`）
- [ ] 累计录入 ≥ 30 条错题
- [ ] 错题本二刷完成
- [ ] 错题本三刷完成（间隔 21 天）

## 七、输出物（真正证明你学过的东西）

- [ ] 自己画的数据页 / 索引结构图
- [ ] MVCC 可见性判断流程图（自己画的，别抄）
- [ ] redo / binlog / undo 关系图 + 两阶段提交崩溃推演
- [ ] 主从延迟 4 种方案对比表
- [ ] Redis 数据结构选型对照表
- [ ] 缓存一致性方案对比表
- [ ] 亿级表分片改造方案（分片键 + 迁移 + 回滚）
- [ ] 3 个项目故事（慢查询优化 / 缓存一致性事故 / 容量分片设计）
- [ ] 2 次完整模拟面试录音 + 复盘

## 八、面试倒计时

- [ ] D-14 全部题库过一遍
- [ ] D-7 限时模拟（8 八股 + 2 手写 + 1 场景）
- [ ] D-3 复盘录音，重录卡壳题
- [ ] D-1 只看错题本，早睡
