# InnoDB 锁机制与并发控制

> 一句话本质：InnoDB 的锁是**分层嵌套**的（全局锁 → 表锁 → 页锁 → 行锁），行锁加在**索引记录**上，靠意向锁把"表级意图"与"行级实际锁"衔接起来，再靠间隙锁把 RR 的幻读堵在物理层。

## 1. 是什么

### 1.1 锁的层次

MySQL 的锁按粒度分四层，越上层越粗粒度、越影响并发：

| 层次 | 名称 | 作用范围 | 典型场景 |
|---|---|---|---|
| **全局锁** | Global Lock / 读写锁 | 整个实例 | `FLUSH TABLES WITH READ LOCK`（全局只读）、`FLUSH TABLES WITH WRITE LOCK`、`LOCK TABLES`（InnoDB 在 8.0 中意义减弱） |
| **表级锁** | Table Lock | 整张表 | `ALTER TABLE`、`DROP TABLE`、显式 `LOCK TABLES`；InnoDB 表锁还包括**意向锁**与**元数据锁 (MDL)** |
| **页级锁** | Page Lock | 一个数据页（16KB） | 存在但极少见；InnoDB 主要在分裂/合并页时内部使用，MySQL Server 层几乎不暴露 |
| **行级锁** | Record Lock / Gap Lock / Next-Key Lock | 一行记录或记录间隙 | InnoDB 的主力锁类型，DML 操作的默认粒度 |

**全局锁的实际用法**（做全库逻辑备份时防止写入）：

```sql
FLUSH TABLES WITH READ LOCK;   -- 全局只读
-- 此刻其它会话的写操作全部阻塞
-- 窗口内完成逻辑备份
UNLOCK TABLES;                  -- 必须记得解锁
```

> 风险：`FLUSH TABLES WITH READ LOCK` 之后如果连接断开，锁**不会自动释放**（不同于普通事务），必须从另一个连接执行 `UNLOCK TABLES`。生产事故里"备份脚本把库卡死"就是这么来的。MySQL 8.0 更推荐用 `mysqldump --single-transaction`（配合 InnoDB MVCC，不阻塞写入）。

**元数据锁（MDL, Metadata Lock）**：表结构锁。`ALTER TABLE` 需要 MDL 的 X 锁，而 MDL 是**读写都加 S 锁**的——所以一个长查询持有 `users` 表的 MDL S 锁时，`ALTER TABLE users` 会一直等待，而后续所有对 `users` 的查询又排在 `ALTER` 之后（MDL 队列是 FIFO），形成**MDL 排队雪崩**。这是"大事务 + DDL"组合最经典的坑。

### 1.2 共享锁（S）与排他锁（X）

| 锁类型 | 兼容性 | 说明 |
|---|---|---|
| **S**（Shared Lock，共享锁） | S 与 S 兼容 | 读锁；多个 S 可并存，但与 X 互斥 |
| **X**（Exclusive Lock，排他锁） | 与任何锁都不兼容 | 写锁；同一资源上只能有一个 X |

**兼容矩阵**：

| | S | X |
|---|---|---|
| **S** | ✅ 兼容 | ❌ 互斥 |
| **X** | ❌ 互斥 | ❌ 互斥 |

**加 S 锁的方式**：
- `SELECT ... LOCK IN SHARE MODE`（8.0 中 `LOCK IN SHARE MODE` 与 `FOR SHARE` 等价）。
- **普通的 `SELECT` 不加任何锁**——它是 MVCC 快照读。

**加 X 锁的方式**：`UPDATE`、`DELETE`、`INSERT`（插入时锁间隙）以及 `SELECT ... FOR UPDATE`。

**一个必须澄清的点**：InnoDB 的行级 S/X 锁是**对"索引记录"加的**，而不是对"数据行"。同一行的 S 锁和 X 锁冲突，但如果两个事务锁的是同一行的**不同二级索引记录**，加锁顺序不同就可能死锁——这正是 1.6 节的内容。

### 1.3 意向锁（Intention Lock）

**问题**：如果表级锁与行级锁没有协调机制，会出现"表级 S 锁 + 行级 X 锁"的冲突。意向锁解决的正是这个。

**设计**：在**表级别**加一个标记，表示"表中有行被加了 S/X 锁"。

| 意向锁 | 含义 | 触发场景 |
|---|---|---|
| **IS**（Intention Shared） | 表中有行被加了 S 锁 | 事务要加 S 锁前先在表上加 IS |
| **IX**（Intention Exclusive） | 表中有行被加了 X 锁 | 事务要加 X 锁前先在表上加 IX |
| **SIX**（Shared + Intention Exclusive） | 表级 S 锁 + 表中有行被加了 X 锁 | `LOCK TABLES ... READ` + 对该表加行 X 锁 |

**加锁顺序**：事务想给某行加 X 锁 → 先在**表上**加 IX 锁 → 再在**索引记录**上加 X 锁。释放时反序。

**兼容性矩阵**（表级）：

| | S | X | IS | IX | SIX |
|---|---|---|---|---|---|
| **S** | ✅ | ❌ | ✅ | ❌ | ❌ |
| **X** | ❌ | ❌ | ❌ | ❌ | ❌ |
| **IS** | ✅ | ❌ | ✅ | ✅ | ❌ |
| **IX** | ❌ | ❌ | ✅ | ✅ | ✅ |
| **SIX** | ❌ | ❌ | ❌ | ✅ | ❌ |

**为什么"意向锁"是粗粒度的但不损失正确性？** 因为它只是**标记**，不阻止任何行级操作。表级 S 锁与 IX 互斥，意味着"你不能一边全表读、一边有人改行"——这保证了表级锁与行级锁的正确协调。代价是：一旦有 IX 锁，表级 S 锁（乃至某些 `LOCK TABLES` 场景）就被阻塞了。

**面试价值**：意向锁存在的唯一目的是**让表级锁与行级锁不冲突**，且**加意向锁不需要遍历全表**（否则就退化成全表锁了）。

### 1.4 行锁的三种形态

InnoDB 的行锁严格来说是**作用于索引记录**的三种锁：

#### (1) 记录锁（Record Lock）

锁住**索引上的一条具体记录**（索引记录上的记录，而非"数据行"）。

```
索引：1 --- 3 --- 7 --- 10
     ↑ 锁住 id=3 这一条记录
```

- 唯一索引的等值查询（`WHERE id = 3`）加的是记录锁。
- **只锁记录本身，不锁记录前面的间隙**——所以别的事务可以插入 `id=2` 或 `id=4`（只要不与该记录冲突）。

#### (2) 间隙锁（Gap Lock）

锁住**索引记录之间的间隙**（gap），**不锁记录本身**。间隙是"两条相邻记录之间的开区间"。

```
索引：1 --- 3 --- 7 --- 10
     [1,3)  [3,7)  [7,10)   ← 间隙锁作用于这些区间
```

- 典型场景：唯一索引的**等值查询**如果记录不存在，或**范围查询**。
- 间隙锁的作用：**阻止在间隙中插入**，从而防止幻读。
- 间隙是**完全开区间**的：`(1,3)` 间隙被锁后，插入 1 或 3 这样的边界值**不受该间隙锁阻止**（边界记录由记录锁或相邻间隙负责）。
- **间隙锁之间不冲突**（两个事务可以同时持有同一个间隙的间隙锁）——这会导致插入意图锁等待。

#### (3) 临键锁（Next-Key Lock）

**记录锁 + 间隙锁的组合**，锁住"记录 + 它前面的间隙"，即左开右闭的区间 `(左记录, 右记录]`。

```
索引：1 --- 3 --- 7 --- 10
     ↑ 临键锁锁住 (1,3]，即间隙(1,3) + 记录 3
```

- **临键锁 = 记录锁 + 间隙锁**，InnoDB 在**RR 隔离级别下的默认行锁**。
- 左开右闭的设计保证了「不遗漏右端记录」，使范围扫描 `WHERE id > 3 AND id <= 7` 能同时防住 3 和 7 处的插入。

**三者的使用场景对照**：

| 场景 | 隔离级别 | 索引类型 | 加的锁 |
|---|---|---|---|
| `WHERE id = 3`（记录存在） | RC / RR | 唯一索引（主键） | 记录锁 |
| `WHERE id = 3`（记录不存在） | RC | 唯一索引 | 间隙锁（RC 下 gap locking 对搜索路径禁用，但**重复键检查**路径仍会用间隙锁，见下方说明） |
| `WHERE id = 3`（记录不存在） | **RR** | 唯一索引 | 间隙锁 |
| `WHERE id BETWEEN 3 AND 7` | RC | 非唯一索引 | 记录锁（只锁存在的记录） |
| `WHERE id BETWEEN 3 AND 7` | **RR** | 非唯一索引 | **临键锁** |
| `WHERE 非索引列 = ?` | 任何 | 无索引 | 全表所有记录 + 间隙（≈表锁） |
| `WHERE name LIKE 'a%'` | RR | 普通索引 | 临键锁 + ICP |

**记忆要点**：
- **RC**：普通搜索与索引扫描**不产生间隙锁**（官方 §17.7.1：RC 下 gap locking 对搜索与索引扫描禁用，只用于**外键约束检查与重复键检查**）；唯一索引等值查询记录不存在时因为要做重复键检查，仍会出现间隙锁 → 有幻读。
- **RR**：默认临键锁，范围查询锁住整个区间 → 无幻读。
- **唯一索引等值命中**：两种级别都是记录锁（最轻）。

### 1.5 插入意向锁（Insert Intention Lock）

**插入意向锁是一种特殊的间隙锁**，但它与普通间隙锁的兼容性不同。

- 作用：事务在**准备插入**一条新记录时，在**插入位置**的间隙上加一个插入意向锁。
- 特征：
  1. 它是**一种间隙锁**，但间隙锁本身是官方所说的 "**purely inhibitive**"（纯粹起抑制作用）——**间隙锁彼此不冲突**，共享和排他间隙锁没有区别，作用都只是"阻止别人往这个间隙插"。
  2. 它的作用**只是标记"我要往这个间隙插"**，真正的互斥由它与**已存在的间隙锁（含 next-key 锁的间隙部分）**的关系决定。
  3. 它**只与已存在的间隙锁冲突**：**不与记录锁冲突**，也**不与其它插入意向锁冲突**——所以"别人锁住了这一行记录"挡不住插入，只有"别人锁住了这个间隙"才挡得住。

**为什么需要插入意向锁这个"特例"？** 如果插入也用普通的 X 间隙锁，那么两个事务想往**同一个间隙**插入不同记录时会互斥，但它们其实并不冲突（插入的是不同的行）。引入插入意向锁后：
- 两个事务同时往同一间隙插入 → 都能拿到插入意向锁，都不阻塞（直到唯一索引冲突）。
- 但如果该间隙上已有一个**临键锁**（别人在 RR 下扫过这个区间），插入意向锁会与它冲突 → 插入被阻塞 → **幻读被阻止**。

这正是"间隙锁阻止插入"的实现机制：**冲突发生在插入意向锁与已有间隙锁之间**。

### 1.6 自增锁（AUTO-INC Lock）与自增锁模式

**问题**：`INSERT INTO t (name) VALUES ('a')` 不指定 id，MySQL 必须分配一个自增值。多并发插入时如何保证不重复？

**`innodb_autoinc_lock_mode` 的四种模式**：

| 模式 | 名称 | 行为 | 并发性 | 说明 |
|---|---|---|---|---|
| **0** | traditional（传统） | 每次 INSERT 都持有一个**表级自增锁**，直到语句结束才释放 | 最低 | 与 MySQL 5.0 及以前行为一致；**多行插入会长时间持锁** |
| **1** | consecutive（连续） | 传统保守选择。对"能确定插入行数"的语句（`INSERT ... VALUES` 多行、`INSERT ... SELECT` 已知行数）**预先分配一段连续 ID**，只在分配区间时持表级锁；每条语句结束后释放 | 中 | **5.7 及更早版本的默认值**，8.0 起不再是默认值。`INSERT ... SELECT`（行数未知）会退化为"每行一个锁"，这是 mode 1 的已知短板 |
| **2** | interleaved（交错） | 用一个**互斥的轻量自增锁**保护 ID 分配器，每次分配一个 ID，交替使用 | 最高 | **8.0 起就是默认值**（本机 9.2 实测 `@@innodb_autoinc_lock_mode = 2`，`performance_schema.variables_info` 显示来源为 `COMPILED`，即配置文件未覆盖的内建默认值）；无表级锁；**mode 2 时不能把自增 ID 分配器当作可回滚的资源**（并发回滚会产生空洞，语义不同）。8.0 文档把该模式标注为 deprecated 并推荐 mode 1，但**默认值仍然是 2**；后续版本是否移除 mode 2 **以官方文档为准** |
| **3** | 8.0 中已移除 | — | — | — |

**为什么要有这个设计？** mode 0 下，100 个并发连接各插一行，每行都要抢表级自增锁 → 大量串行等待；更糟的是 `INSERT INTO t SELECT ...` 插 100 万行时，**整个语句持有表级自增锁**，期间所有插入都被阻塞。mode 1 用"批量预分配"把锁持有时间从"每行"降到"每个语句"。

**自增锁与 MVCC 的交互（重要边界）**：
- 自增 ID 的分配**不回滚**。事务 A 分配了 id=100 后回滚，id=100 被"浪费"（成为空洞），后续事务会拿到 101。
- 因为自增 ID 必须在事务**提交前**就分配（其它事务要按 id 排序读取），所以不能等到提交时再分配。
- **主键使用自增 ID 会有空洞**——这是正常的，不要用"id 必须连续"做业务假设。

### 1.7 锁等待超时

当一个事务要加的锁被别的事务持有时，它会**等待**，等待时间由参数控制：

| 参数 | 默认值 | 作用 |
|---|---|---|
| `innodb_lock_wait_timeout` | 官方默认 50（秒）；**本机实例显式设为 10**（`scripts/local/mysql-master.cnf` 里 `innodb-lock-wait-timeout = 10`） | **行锁**的等待超时。超时后抛 `ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction` |
| `lock_wait_timeout` | 31536000（秒，≈1 年） | **元数据锁（MDL）**的等待超时。**极其危险**：一个长查询就能让 DDL 挂几小时，进而导致后续所有查询排队 |
| `innodb_deadlock_detect` | ON | 是否开启死锁检测（8.0.14+ 引入；更早版本死锁检测始终开启） |

**超时 vs 死锁的区别**：
- **超时** = 一个人等另一个人，等到时间上限就放弃（**没有循环等待**，是单向等待）。
- **死锁** = 两个人互相等待（**循环等待**），InnoDB 会主动检测并回滚其中一方。

**锁等待超时后事务的状态**：本机 `innodb_rollback_on_timeout = OFF`（官方默认），按官方口径，**只有回滚了超时的那条语句，事务才能继续**——超时的那条语句被单独回滚，**事务本身仍然保持活动状态**（它持有的锁也还在）。只有把 `innodb_rollback_on_timeout` 设为 1，才会回滚整个事务。

应用层仍然建议捕获 `1205` 后**整体回滚重试**——但**理由要说对**：不是"后续语句会报错"，而是为了避免事务停在**半失败状态**（超时的那条语句已经回滚，同事务里此前的语句却还没提交），也避免长时间持有锁。

### 1.8 死锁的成因

**死锁的四个必要条件**（同时满足才发生）：

1. **互斥**：资源同一时刻只能被一个事务占有。
2. **请求并保持**：持有资源 A 的同时请求资源 B。
3. **不可剥夺**：不能强行抢走别人的锁。
4. **循环等待**：存在等待环 A→B→A。

**InnoDB 中的典型死锁场景**：

**场景一：两行交叉更新（最经典）**

```
事务 A                          事务 B
UPDATE account SET ... WHERE id=1;   → 持有 id=1 的 X 锁
                                  UPDATE account SET ... WHERE id=2;   → 持有 id=2 的 X 锁
UPDATE account SET ... WHERE id=2;   → 等 B
                                  UPDATE account SET ... WHERE id=1;   → 等 A  ⇒ 死锁
```

**场景二：加锁顺序不同（最常见的真实成因）**

```
事务 A: 先按 id 升序更新 → 锁 1，再锁 2
事务 B: 先按 id 降序更新 → 锁 2，再锁 1
```
只要 A 和 B 的加锁顺序不一致，循环等待就会形成。

**场景三：间隙锁与插入意向锁互斥（RR 特有）**

```
事务 A: SELECT * FROM t WHERE id BETWEEN 10 AND 20 FOR UPDATE;  → 持临键锁
事务 B: INSERT INTO t (id) VALUES (15);                          → 插入意向锁冲突
事务 A: INSERT INTO t (id) VALUES (15);                          → 也需要间隙，与 B 的插入意向锁冲突
                                                            ⇒ 死锁
```

**场景四：二级索引与聚簇索引的加锁顺序不同**

对同一个 UPDATE，InnoDB 会**先锁二级索引记录，再锁对应的聚簇索引记录**。如果两个事务用不同的索引路径访问同一行（例如一个走 `idx_user_created`，另一个走 `idx_product`），加锁顺序可能不同 → 死锁。

**场景五：唯一索引检查 + 锁的组合**。插入时先加插入意向锁，再做唯一性检查，发现冲突时还要加 S 锁，多语句并发容易互等。

### 1.9 InnoDB 的死锁检测

**检测原理**：InnoDB 维护一个**等待关系图（wait-for graph）**。当事务 T2 要等待 T1 持有的锁时，就在图中加一条边 T1 → T2。当图中**出现环**时，就检测到了死锁。

- **检测时机**：每次事务要加锁但发现有冲突时（不是定时扫描）。
- **检测代价**：图越大，检测越慢。所以高并发下 InnoDB 会**降级**为等待超时（`innodb_lock_wait_timeout`）而非每次都检测。
- **牺牲者（victim）选择**：InnoDB 选择**事务改动行数最少**的事务回滚（回滚代价最小）。回滚它的事务后，其它等待者被唤醒。
- 被回滚的事务收到 `ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction`。
- InnoDB 内部也会做**死锁预防**：例如不允许两个事务以不同顺序持有间隙锁。

**关键参数**：

| 参数 | 默认 | 说明 |
|---|---|---|
| `innodb_deadlock_detect` | ON | 是否开启死锁检测。关闭后改为纯等待超时（适合极高并发、宁可超时也不愿检测的场景） |
| `innodb_lock_wait_timeout` | 50 | 行锁等待超时 |
| `innodb_print_all_deadlocks` | OFF | 设为 ON 会把**所有**死锁（不只是最近一次）打印到错误日志 |

### 1.10 四种死锁解法的取舍

| 解法 | 做法 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **1. 统一加锁顺序** | 所有事务按**同一顺序**（如按主键升序）访问资源 | 根本性消除死锁，不增加任何开销 | 需要改造所有涉及该资源的代码路径；跨服务场景难保证 | **首选**，尤其是同一服务内的多表更新 |
| **2. 缩短事务** | 事务里不做网络调用、不做大批量操作、尽早提交 | 持锁时间缩短，死锁窗口变小；同时缓解长事务的所有危害 | 不能根治，只能降低概率；要求良好的工程规范 | **必做**，成本最低收益最高 |
| **3. 失败重试** | 捕获 `1213`（或 `1205`），回滚后**退避重试**整个事务 | 对已存在的死锁完全透明，业务无感 | 重试要有上限和退避；必须有**幂等性**保证；热点资源上会放大负载 | 通用兜底方案，配合 1、2 使用 |
| **4. 降低隔离级别 / 用原子操作消除竞争** | RC 下间隙锁减少；用 `UPDATE ... WHERE balance >= 100` 的条件更新替代"先查后改" | 消除"读-改-写"引发的竞争 | RC 引入幻读，需要业务能接受；条件更新改变了 API 语义 | 库存/余额类扣减，**业务上最正确** |

**优先级建议**：2（工程规范）→ 1（顺序设计）→ 4（语义正确）→ 3（兜底重试）。

**重试必须配幂等**：本环境的 `message_log` 表有 `uk_biz` 唯一索引，正好可以用来做幂等键——重试时插入同一 `biz_id` 会因唯一键冲突而失败，说明前一次已成功。

### 1.11 死锁排查命令

**方法一：`SHOW ENGINE INNODB STATUS`**（最近一次死锁的完整报告）

```sql
SHOW ENGINE INNODB STATUS\G
```

在输出中定位 `LATEST DETECTED DEADLOCK` 段，里面包含：
- 死锁发生的**时间戳**
- 参与死锁的**事务 ID**
- 每个事务执行的 **SQL 语句**（`statement:`）
- 各自的**持锁（lock wait holds）**与**等待锁（lock wait wants）**的索引名、主键值
- InnoDB 给出的**建议**（`We will roll back transaction`）

> 默认只保留**最近一次**死锁。要保留全部：`SET GLOBAL innodb_print_all_deadlocks = ON;`（会写入错误日志），或定期把 `SHOW ENGINE INNODB STATUS` 的结果落盘。

**方法二：`performance_schema.data_locks` + `data_lock_waits`**（MySQL 8.0 的标准做法）

```sql
-- 当前所有锁
SELECT ENGINE_TRANSACTION_ID, OBJECT_NAME, INDEX_NAME, LOCK_TYPE,
       LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks;

-- 等待关系：谁在等谁
SELECT r.ENGINE_TRANSACTION_ID AS waiting_trx,
       b.ENGINE_TRANSACTION_ID AS blocking_trx,
       rl.OBJECT_NAME, rl.INDEX_NAME, rl.LOCK_TYPE, rl.LOCK_MODE
FROM performance_schema.data_lock_waits w
JOIN performance_schema.data_locks rl ON rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
JOIN performance_schema.data_locks bl ON bl.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
JOIN performance_schema.data_locks r  ON r.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
JOIN performance_schema.data_locks b  ON b.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID;
```

**关键列的含义**：

| 列 | 含义 |
|---|---|
| `LOCK_TYPE` | 只有 5 种取值：`RECORD`、`TABLE`、`PAGES`、`TABLESPACE`、`FILE`。**间隙锁、临键锁、插入意向锁的 `LOCK_TYPE` 全都是 `RECORD`**——区分它们要靠 `LOCK_MODE`，不要用 `LOCK_TYPE` 判断"是不是间隙锁" |
| `LOCK_MODE` | 锁的种类与强弱，如 `X`（next-key 锁）、`X,REC_NOT_GAP`（记录锁）、`X,GAP`（间隙锁）、`X,INSERT_INTENTION`（插入意向锁）等 |
| `LOCK_STATUS` | `GRANTED`（已获得）/ `WAITING`（等待中） |
| `LOCK_DATA` | 被锁记录的主键值（十六进制字节串）；如果是锁在 supremum 伪记录上，会显示 `supremum pseudo-record` |

**`LOCK_MODE` 速查**：

| LOCK_MODE | 锁的种类 | 说明 |
|---|---|---|
| `X` | next-key 锁 | 排他 next-key = 记录锁 + 它前面的间隙锁，RR 下范围扫描的默认锁 |
| `S` | next-key 锁 | 共享 next-key（`LOCK IN SHARE MODE` / `FOR SHARE`） |
| `X,REC_NOT_GAP` | 记录锁 | 排他记录锁（唯一索引等值命中，如 `WHERE id=2`） |
| `S,REC_NOT_GAP` | 记录锁 | 共享记录锁 |
| `X,GAP` | 间隙锁 | 排他间隙锁（间隙本身是 inhibitive 的，与 `S,GAP` 作用相同） |
| `S,GAP` | 间隙锁 | 共享间隙锁 |
| `X,INSERT_INTENTION` | 插入意向锁 | 插到某条记录**之前**的间隙里 |
| `X,INSERT_INTENTION,SUPER` | 插入意向锁 | 插到 **supremum 之后**的间隙里（表末尾追加） |
| `X,REC_NOT_GAP,SUPER` | next-key 锁 | 作用在 **supremum 伪记录**上的 next-key 锁 |

**最容易记错的一条**：**supremum 上的插入意向锁是 `X,INSERT_INTENTION,SUPER`**；`X,REC_NOT_GAP,SUPER` 指的是**作用在 supremum 上的 next-key 锁**，两者别混。

不过 9.2 实测里，supremum 上的 next-key 锁在 `data_locks` 中是这么显示的：

```
LOCK_TYPE  LOCK_MODE  LOCK_STATUS  LOCK_DATA                 INDEX_NAME
TABLE      IX         GRANTED      NULL                       NULL
RECORD     X          GRANTED      supremum pseudo-record    PRIMARY
```

——即 **`LOCK_MODE` 是 `X`、`LOCK_DATA` 是 `supremum pseudo-record`**，旁边还配了一条 `TABLE`/`IX` 的意向锁。**排查时判断"是不是锁在 supremum 上"要靠 `LOCK_DATA`（是否等于 `supremum pseudo-record`），不要只看 `LOCK_MODE` 里有没有 `SUPER` 后缀。**

**方法三：`information_schema.INNODB_TRX`**（看事务本身）

```sql
SELECT trx_id, trx_state, trx_started, trx_requested_lock_id,
       trx_wait_started, trx_mysql_thread_id, trx_query, trx_rows_locked, trx_rows_modified
FROM information_schema.INNODB_TRX;
```

`trx_wait_started` 非空 = 该事务正在等锁；`trx_mysql_thread_id` 可关联 `information_schema.PROCESSLIST` 找到具体连接和正在执行的 SQL。

**方法四：查 `SHOW PROFILE` / 性能schema事件**

```sql
SELECT thread_id, event_name, timer_wait
FROM performance_schema.events_waits_history_long
ORDER BY timer_wait DESC LIMIT 10;
```

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么行锁要加在索引上？** 因为 InnoDB 的行锁本质是**索引记录锁**。只有索引能提供"精确定位到一行"的能力。若锁"数据行"，就需要一个独立的行标识 + 行锁表，额外开销且与页分裂脱节。**代价是：没有合适索引时，锁的粒度会退化到全表**——这也是"UPDATE 的 WHERE 条件必须走索引"这条规范的底层原因。

**为什么要有意向锁？** 表级锁和行级锁需要协调，但**加表级锁时不能遍历所有行**（否则加锁本身就是 O(n)，性能灾难）。意向锁用"表上一个标记"来表达"表里有行级锁"，让表级锁的判断变成 O(1) 的兼容性检查。代价是：一旦有 IX 锁，某些表级操作会被阻塞。

**为什么 RR 需要间隙锁，而不是只靠 MVCC？** 因为 MVCC 只能保证**快照读**的一致性，无法阻止**当前读**时别人插入。当事务用 `SELECT ... FOR UPDATE` 读取一个范围时，它必须保证这个范围在事务期间不会变化——否则"先查范围再更新范围"的结果不确定。间隙锁在物理层面阻止插入，这是唯一可靠的方式。

**为什么插入意向锁不和其它间隙锁互斥？** 因为两个事务往同一个间隙插入**不同的行**并不冲突。如果互斥，会造成大量不必要的等待。插入意向锁只需要与"已有间隙锁/临键锁"冲突即可——这正好实现了"间隙锁阻止插入"的目标。

**为什么要做死锁检测而不是只靠超时？** 超时方案下，循环等待会一直持续到超时（默认 50 秒），期间资源全被占死，吞吐崩溃。检测方案能**立即**解开环，让系统继续服务。代价是维护等待图的开销——所以高并发场景可以关闭检测（`innodb_deadlock_detect=OFF`）改用更短的超时。

**为什么死锁要选"改动行数少的事务"回滚？** 回滚代价 ≈ 撤销的行数 × 单行回滚成本。改动少的事务回滚最快，对整体吞吐影响最小。这是典型的**最小代价解冲突**思想。

**为什么自增锁要按语句批量分配？** mode 0 下每行都要抢一次表级锁，100 个并发插入就是 100 次串行化；`INSERT ... SELECT` 插百万行时更是长时间独占。批量预分配把串行化粒度从"行"提升到"语句"，吞吐提升一个数量级。

## 3. 怎么用 / 边界与退化场景

**边界**

- 行锁的粒度是**索引记录**，所以"是否走索引"直接决定"是否锁表"。
- 间隙锁只在 **RR** 下大量出现；**RC 下基本只有记录锁**（唯一索引查询不命中时例外）。
- `innodb_autoinc_lock_mode` 的**默认值自 8.0 起是 2（interleaved）**，不是 1（本机 9.2 实测 `@@innodb_autoinc_lock_mode = 2`，`variables_info` 里来源是 `COMPILED`——配置文件没覆盖，用的是内建默认值）；**mode 1 是 5.7 及更早的默认**，也是传统的保守选择。8.0 文档把 mode 2 标注为 deprecated 并推荐 mode 1，但**默认值没有改**；后续版本是否移除 mode 2 **以官方文档为准**。
- 死锁检测在高并发下开销大；`innodb_print_all_deadlocks=ON` 会持续写错误日志，注意磁盘。
- `lock_wait_timeout`（MDL）默认近乎无限，**生产上必须调小**（如 300 秒），否则一个长查询能卡死整个库的 DDL 与后续查询。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| 无索引的 UPDATE | 全表被锁，其它写全部等待 | 行锁加在索引上，无索引 → 扫描全部记录并加锁 | 补索引；或限制批量操作 |
| 批量 UPDATE 未分批 | 长时间持锁 + 大量 undo + 主从延迟 | 单个事务锁住 millions 行 | 每批 1000~5000 行提交 |
| 两个业务按不同顺序更新同两行 | 高频死锁 | 加锁顺序不一致 | 统一按主键升序 |
| 长事务 + DDL | 整个库查询排队 | MDL 队列 FIFO，长事务持 S 锁阻塞 ALTER，ALTER 又阻塞新查询 | 消灭长事务；DDL 前确保无长事务 |
| RC 下的间隙锁仍存在 | 偶发死锁 | RC 下 gap locking 只在**外键约束检查、重复键检查**路径上启用；唯一索引查询不命中记录时正属于重复键检查路径 | 加唯一索引/调整查询 |
| 热点行争用 | QPS 上不去，锁等待多 | 单行被大量事务竞争 | 分段库存 / 排队 / 乐观锁 |
| `SELECT ... FOR UPDATE` 忘了 WHERE 走索引 | 表级效果 | 同上 | 加索引 |
| 隔离级别混用 | 难以复现的偶发死锁 | 同一库不同会话隔离级别不同 | 统一 `transaction_isolation` |

## 4. 动手验证

### 组 1：记录锁 vs 间隙锁 vs 临键锁

**会话 A（主键等值查询，唯一索引命中 → 记录锁）**：
```sql
BEGIN;
SELECT * FROM stock WHERE id = 2 FOR UPDATE;
```
**会话 B**：
```sql
INSERT INTO stock (id, name, quantity) VALUES (5, '商品E', 10);   -- 不冲突（id=5 不在锁范围内）
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;            -- 被阻塞！
```

**预期观察**：会话 B 的 INSERT 立刻成功（记录锁不锁间隙），UPDATE 被阻塞。

**证明的结论**：唯一索引等值命中加的是**记录锁**，只锁住那一行，不影响其它位置的插入。

### 组 2：RR 下的间隙锁阻止插入

**会话 A**：
```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT * FROM stock WHERE id > 1 AND id < 10 FOR UPDATE;   -- 范围当前读
```
**会话 B**：
```sql
INSERT INTO stock (id, name, quantity) VALUES (5, '商品E', 10);  -- 落在 (3,∞) 间隙内 → 被阻塞
```

**预期观察**：会话 B 的 INSERT 挂起（等待 A 提交/回滚），可用 `SHOW PROCESSLIST` 或 `data_locks` 观察到等待。同时在会话 A 里查 `data_locks`（RR、`stock` 表只有 id=1,2,3）：

```
LOCK_TYPE  LOCK_MODE  LOCK_STATUS  LOCK_DATA
RECORD     X          GRANTED      2
RECORD     X          GRANTED      3
RECORD     X          GRANTED      supremum pseudo-record
```

三条都是 next-key 锁（`LOCK_MODE='X'`），分别覆盖 `(1,2]`、`(2,3]`、`(3,+∞]`——**最后一个是 supremum 上的那条**，所以 id=5 的插入无处可插。

**证明的结论**：RR 的范围当前读加**临键锁**，物理阻止区间内插入 → 解决当前读幻读。

### 组 3：用 data_locks 观察锁类型

**会话 A**：
```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;
```
**会话 B**：
```sql
SELECT ENGINE_TRANSACTION_ID, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME='stock';
```

**预期观察**：`LOCK_TYPE='RECORD'`、`LOCK_MODE='X,REC_NOT_GAP'`、`LOCK_STATUS='GRANTED'`、`LOCK_DATA` 是 id=2 的字节表示。

**证明的结论**：主键等值更新加的是**排他记录锁**（非间隙锁），这是 RR 下主键更新很少死锁的原因。

### 组 4：制造并观察死锁

**会话 A**：
```sql
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 1;   -- 拿到 id=1 的锁
SELECT SLEEP(3);
UPDATE account SET balance = balance + 10 WHERE id = 2;   -- 等 B
```
**会话 B**（在 A 执行第一条 UPDATE 之后）：
```sql
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 2;   -- 拿到 id=2 的锁
SELECT SLEEP(3);
UPDATE account SET balance = balance + 10 WHERE id = 1;   -- 等 A  ⇒ 死锁
```

**预期观察**：其中一个会话报 `ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction`；另一个会话的 UPDATE 成功。

**证明的结论**：交叉更新两行必然形成死锁环；InnoDB 的死锁检测会主动回滚"改动行数少"的一方。

### 组 5：查看最近一次死锁的完整报告

```sql
SHOW ENGINE INNODB STATUS\G
```

在输出中定位 `LATEST DETECTED DEADLOCK` 段落（可用 `SHOW ENGINE INNODB STATUS\G` 后搜索关键字）。

**预期观察**：报告里能看到死锁时间戳、两个事务的 `trx_id`、各自执行的 SQL、`lock wait holds` 与 `lock wait wants` 的具体索引和主键值，以及 `*** WE ROLL BACK TRANSACTION (1)`。

**证明的结论**：InnoDB 能给出死锁的**完整现场**（谁持有什么、想拿什么），这是排查死锁的第一手材料。

### 组 6：锁等待关系与超时

**会话 A**：
```sql
BEGIN;
UPDATE account SET balance = balance - 1 WHERE id = 1;
```
**会话 B**：
```sql
SET SESSION innodb_lock_wait_timeout = 3;
BEGIN;
UPDATE account SET balance = balance - 1 WHERE id = 1;   -- 等待 3 秒后超时
```
**会话 B（另开连接查询等待关系）**：
```sql
SELECT w.REQUESTING_ENGINE_LOCK_ID, w.BLOCKING_ENGINE_LOCK_ID,
       rl.OBJECT_NAME, rl.INDEX_NAME, rl.LOCK_MODE, rl.LOCK_STATUS
FROM performance_schema.data_lock_waits w
JOIN performance_schema.data_locks rl ON rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID;

SELECT trx_id, trx_state, trx_wait_started, trx_mysql_thread_id, trx_query
FROM information_schema.INNODB_TRX;
```

**预期观察**：会话 B 报 `ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction`；等待关系查询中 `LOCK_STATUS='WAITING'`；`INNODB_TRX` 中 `trx_wait_started` 非空。

**证明的结论**：等待超时（1205）与死锁（1213）是两回事——超时是单向等待到上限，死锁是循环等待被检测。

## 5. 面试追问链

**Q: 意向锁到底解决什么问题？为什么不能直接给表加锁？**

表级锁与行级锁必须互斥协调：如果事务 T1 持有行级 X 锁，事务 T2 想给整表加 S 锁，T2 必须知道"T1 还没提交"，否则 T2 读到的数据会被 T1 修改。加表级锁的唯一办法是遍历全表检查行锁，这是 O(n) 的操作，加锁本身就变成了性能灾难。意向锁把这个检查变成 O(1)：表上一个标记 + 兼容性矩阵判断。代价是粒度变粗——IX 存在时表级 S 锁会被阻塞。

**Q: 间隙锁和临键锁的区别？什么时候用哪种？**

间隙锁锁的是**开区间** `(1,3)`，不包含端点记录；临键锁是**左开右闭** `(1,3]`，等于间隙锁 + 3 这条记录的记录锁。InnoDB 在 **RR 下的默认行锁是临键锁**；唯一索引的等值查找（记录存在）用**记录锁**；唯一索引等值查找但记录不存在时用**间隙锁**；RC 下 gap locking 对**搜索与索引扫描禁用**（只用于外键约束检查与重复键检查），所以非唯一索引的范围查询只用**记录锁**（锁住存在的记录，不管间隙）——这正是 RC 有幻读的原因。

**Q: 为什么插入意向锁和其它间隙锁不互斥？**

因为"两个事务往同一个间隙插入不同记录"本身不冲突。如果用普通 X 间隙锁，两者会互相等待，产生不必要的阻塞。插入意向锁只标记"我要往这里插"，真正的互斥发生在**插入意向锁 vs 已存在的间隙锁/临键锁**之间——这样既避免了误互斥，又能正确阻止"别人锁了范围之后我还往里插"造成的幻读。

**Q: 为什么 UPDATE 的 WHERE 条件没走索引就等于锁表？**

因为行锁是加在**索引记录**上的。没有索引时，InnoDB 只能按聚簇索引（主键）顺序全表扫描，**扫到的每一行都要加 X 锁**，效果等同全表锁，而且是在**全表扫描过程中逐步加锁**（不是一次性加），期间任何其它事务想插一行都会被阻塞。所以慢查询和锁表往往是同一个问题的两个表现。

**Q: 怎么减少死锁？给一套完整方案。**

按优先级：
1. **统一加锁顺序**：所有事务按主键升序访问资源（包括 JOIN 的多表更新），从根上消除循环等待。
2. **缩短事务**：事务内禁止 RPC、写日志、发 MQ；批量操作分批提交；能立即提交就不要 BEGIN。
3. **降低隔离级别到 RC**：消除间隙锁带来的大量死锁（但接受幻读，需业务兜底）。
4. **改用原子语义**：`UPDATE ... WHERE balance >= 100` 替代"先查后改"，从根本上消除"读-改-写"竞争。
5. **兜底重试**：捕获 1213/1205，回滚后**指数退避重试**整个事务（必须有幂等键，本环境可用 `message_log.uk_biz`）。

**Q: InnoDB 怎么检测死锁？代价是什么？**

维护**等待图**：T2 等 T1 就加一条 T1→T2 的边，出现环即判定死锁。每次加锁遇到冲突时检查一次，不是定时扫描。代价与并发事务数相关：事务越多、图越大，检测越慢，所以高并发下 InnoDB 会放弃检测改用超时（`innodb_deadlock_detect=OFF` + 较小的 `innodb_lock_wait_timeout`）。牺牲者选择规则是**回滚改动行数最少的事务**。

**Q: `SELECT ... FOR UPDATE` 和 `SELECT ... LOCK IN SHARE MODE` 的区别？什么时候用？**

前者加排他锁（X），会阻塞其它事务的读写；后者加共享锁（S），允许多个读者并存但阻塞写者。**只要是"读出来准备改"，就必须用 `FOR UPDATE`**——用普通快照读会拿到过期数据（RR 下的半快照问题）。纯粹的"确认数据存在且防止被别人改"用 `LOCK IN SHARE MODE` 更轻。**不要用 `FOR UPDATE` 去做纯校验**，它会把并发度降下来。

**Q: 什么是 MDL 锁？为什么它会导致"库挂了"？**

MDL（Metadata Lock）保护表结构。查询开始时持有表的 S 锁，`ALTER TABLE` 需要 X 锁。问题在于**MDL 等待队列是 FIFO 的**：一个长查询持 S 锁 → ALTER 排队等 X 锁 → 后续所有查询排在 ALTER 之后 → 即使长查询已经结束，后续查询仍要等 ALTER 执行完才能拿到 S 锁（ALTER 期间其它查询全部阻塞）。如果 ALTER 又很慢（大表加索引），整个库的该表访问就全挂了。**解法**：DDL 前确保无长事务、设置 `lock_wait_timeout` 有限值、必要时先 `KILL` 掉长查询。

**Q: 自增锁模式 0/1/2 有什么区别？生产该选哪个？**

mode 0 每条 INSERT 持表级自增锁直到语句结束；mode 1 对行数可确定的语句批量预分配连续 ID，锁持有到语句结束；mode 2 用轻量互斥锁逐个分配，并发最高，但**自增 ID 的分配不再具有"事务回滚可回收"的语义**。

**默认值要记准**：**8.0 起默认是 mode 2**（本机 9.2 实测 `@@innodb_autoinc_lock_mode = 2`，`variables_info` 里来源是 `COMPILED`——配置文件没覆盖，用的是内建默认值）；**mode 1 是 5.7 及更早的默认**，也是传统的保守选择。8.0 文档把 mode 2 标注为 deprecated 并推荐 mode 1，但**默认值仍然是 2**；后续版本是否会移除 mode 2，以官方文档为准。

生产选型：业务若依赖自增 ID 的**连续性**或用 STATEMENT 格式复制，选 **mode 1**；否则沿用默认的 mode 2 即可。mode 1 的短板是 `INSERT ... SELECT`（行数未知）会退化为逐行加锁，此时可改成"先 SELECT 出来再批量 VALUES 插入"。

**Q: 锁等待超时和死锁，应用层应该怎么处理？**

区分错误码：`1213` = 死锁（死锁检测主动打破，**被选中回滚的那个事务是整个被回滚的**，一定要重试整个事务）；`1205` = 锁等待超时（本机 `innodb_rollback_on_timeout=OFF`，**只有超时的那条语句被回滚**，事务仍保持活动状态）。两者应用层都建议**整体回滚 + 退避重试**，且重试前必须确认业务幂等（用唯一键或 biz_id 兜底）。

**但 1205 的理由要说准**：它不是"后续语句会报错"（默认配置下事务还能继续执行语句），而是"事务可能停在**半失败状态**"——超时语句已回滚，同一事务里此前的语句却还没提交，一个原子业务单元被拆成了两半。整体回滚重试是为了保证业务单元的原子性。

## 6. 推导 / 手写题

### 题 1：推演各场景下的加锁集合

**题目**：表 `stock(id INT PRIMARY KEY, name VARCHAR(32), quantity INT)`，数据 id = 1, 2, 3。分别在 RC 和 RR 下，判断以下语句会加哪些锁（记录锁 / 间隙锁 / 临键锁）：

- (a) `SELECT * FROM stock WHERE id = 2 FOR UPDATE;`
- (b) `SELECT * FROM stock WHERE id = 9 FOR UPDATE;`（id=9 不存在）
- (c) `SELECT * FROM stock WHERE id > 1 FOR UPDATE;`
- (d) `UPDATE stock SET quantity = quantity - 1 WHERE id = 2;`
- (e) `INSERT INTO stock (id, name, quantity) VALUES (5, 'E', 10);`

> **解题思路**
>
> 1. **(a) RC 与 RR 相同**：主键等值查询，id=2 存在且是唯一索引 → **记录锁 X**（`X,REC_NOT_GAP`），只锁 id=2 这一条记录，不锁间隙。所以插入 id=5 不受影响。
> 2. **(b) RC**：唯一索引等值查询、记录不存在 → InnoDB 对**不存在的唯一键**依然加间隙锁（防止别人插入 id=9），间隙为 `(3, +∞)` 的 supremum 区间 → 锁 `X,GAP`。**注意**：这是 RC 下间隙锁仍然存在的重要例外——按官方 §17.7.1，RC 下 gap locking 对"搜索与索引扫描"禁用，但**重复键检查**路径仍会用它（唯一索引要判重）。**RR**：同一场景加**临键锁**（`(3, +∞]`）。
> 3. **(c) RC**：范围查询，锁住**存在的记录** id=2、id=3（`X,REC_NOT_GAP`），**不锁间隙** → 别人可以插入 id=2.5 之类的新行 → **幻读**。**RR**：加**临键锁**，范围是 `(-∞, 1]`（含 supremum 的部分）和 `(1, 2]`、`(2, 3]`、`(3, +∞]` —— 实际上 InnoDB 会把 `id > 1` 的区间拆成 (1,2]、(2,3]、(3,+∞] 三个临键锁，**整个 (1,+∞) 区间都被锁住**，插入被完全阻止。
> 4. **(d) RC 与 RR 相同**：`UPDATE` 是当前读，先在**聚簇索引**上定位 id=2 加记录锁 X（`X,REC_NOT_GAP`）。因为是主键等值，**不涉及二级索引**，所以不会先去锁二级索引记录——这是主键更新很少死锁的原因。如果 `WHERE quantity = 100`（无索引），则要扫描全表给每行加锁（近似表锁）。
> 5. **(e)**：插入 id=5，先在 id=3 与 supremum 之间的间隙上加**插入意向锁**（`X,INSERT_INTENTION`）。**插入意向锁只与已存在的间隙锁冲突（含 next-key 锁的间隙部分）；与记录锁、与其它插入意向锁都不冲突**。若此时有人持有 (3,+∞] 的临键锁，插入被阻塞；若只是有人锁住了 id=3 这一条**记录**，插入**不会**被阻塞。
> 6. **通用结论**：**唯一索引等值 = 记录锁；范围 = 临键锁（RR）；插入 = 插入意向锁；无索引 = 退化到全表记录锁**。

### 题 2：设计一个"必然不死锁"的库存扣减方案

**题目**：表 `stock(id INT PRIMARY KEY, name VARCHAR(32), quantity INT)`，需要支持高并发扣减库存，扣减失败要返回"库存不足"。要求：不死锁、不超卖、可重试。

> **解题思路**
>
> **方案：单条原子 UPDATE + 唯一幂等键**
>
> ```sql
> -- 1) 幂等：同一 biz_id 重复请求不会重复扣减
> BEGIN;
> INSERT INTO message_log (biz_id, payload) VALUES ('deduct-xxx', '{"stock_id":2,"qty":1}');
> -- affected rows = 0 → 唯一键冲突 → 之前已扣过，直接返回成功
>
> -- 2) 原子扣减：判断 + 扣减在一条语句里完成
> UPDATE stock SET quantity = quantity - 1 WHERE id = 2 AND quantity >= 1;
> -- affected rows = 0 → 库存不足 → ROLLBACK
>
> COMMIT;
> ```
>
> **为什么不死锁**：
> - 每次只操作**一行**（id=2），且只走**主键**，加锁集合永远是单条记录锁 → 没有循环等待的可能。
> - 不会出现"先查后改"导致的丢失更新，因为判断和扣减是同一条 UPDATE 语句。
> - `message_log` 和 `stock` 是两张表，加锁顺序固定为 `message_log → stock`，多请求之间也不会交叉。
>
> **为什么可重试**：整个操作在**一个本地事务**内，要么全成功要么全回滚，不存在中间态。重试时靠 `uk_biz` 幂等。
>
> **高并发热点补充**：单行热点（库存只有 1 件时成千上万请求抢同一行）会形成锁队列，吞吐受限于单行。要进一步提升：
> - **库存分段**：把 100 件库存拆成 10 行各 10 件，随机挑一行扣减（`UPDATE stock SET quantity = quantity - 1 WHERE id = ? AND quantity >= 1` 逐行试）。
> - **排队削峰**：请求入队，由单一消费者串行扣减，天然无死锁。
> - **Redis 预扣减 + DB 异步落库**：用 Redis Lua 脚本原子扣减，把并发压力挡在 DB 之外，但引入缓存与 DB 的一致性代价。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 行锁作用对象 | "行锁加在数据行上" | 加在**索引记录**上；无索引的 UPDATE 会扫描全表并给每行加锁，效果近似表锁 | |
| 意向锁 | "意向锁是给表加的粗粒度锁，会阻塞行操作" | 意向锁**只做标记不阻塞行级操作**，作用是让表级锁能在 O(1) 时间判断"表中有无行级锁" | |
| 间隙锁 | "间隙锁锁住的是不存在的行" | 间隙锁锁的是**索引记录之间的间隙区间**（左开右开），防止在间隙中插入 | |
| 临键锁 | "临键锁就是间隙锁" | 临键锁 = **记录锁 + 间隙锁**，左开右闭 `(左, 右]`，是 RR 下的默认行锁 | |
| 插入意向锁 | "插入意向锁是间隙锁的一种，所以会和别的间隙锁互斥" | 插入意向锁**只与已存在的间隙锁冲突**（含 next-key 锁的间隙部分）；**不与其它插入意向锁冲突，也不与记录锁冲突**。间隙锁本身是 "purely inhibitive"，彼此也不冲突 | |
| RC 下的间隙锁 | "RC 下完全没有间隙锁" | 官方 §17.7.1：RC 下 gap locking 对**搜索与索引扫描禁用**，只用于**外键约束检查与重复键检查**；所以唯一索引等值查询**记录不存在**时仍会加间隙锁，范围查询则不加 | |
| 幻读解决 | "RR 下靠间隙锁解决所有幻读" | 只解决**当前读**的幻读；快照读幻读靠 MVCC 的 read view 冻结 | |
| 死锁检测 | "InnoDB 靠超时来检测死锁" | InnoDB 维护**等待图检测环**；超时是单向等待的上限，是另一套机制 | |
| 死锁牺牲者 | "随机选一个事务回滚" | 选**改动行数最少**的事务回滚（回滚代价最小） | |
| 锁等待超时 | "1205 只是这条语句失败，事务还能继续" | 默认 `innodb_rollback_on_timeout=OFF` 时**只回滚超时的那条语句**，事务仍保持活动；但应用层仍应**整体 ROLLBACK 重试**，避免半失败状态（**不是**"后续语句会报错"） | |
| 普通 SELECT | "SELECT 会加共享锁" | 普通 SELECT 是**快照读，不加任何锁**；`FOR UPDATE`/`LOCK IN SHARE MODE` 才加锁 | |
| MDL | "ALTER TABLE 只需要表级 X 锁" | 还需要**排队的 MDL X 锁**，且 MDL 队列 FIFO，长事务会导致库级排队雪崩 | |
| 自增锁 | "自增锁是表级排他锁，插入时一直持有到提交" | 按**语句**持有（mode 1），语句结束即释放，不是持有到事务提交；8.0 起默认是 **mode 2**（交错分配，锁粒度更细） | |
| 自增 ID 回滚 | "事务回滚后自增 ID 会被回收" | 自增 ID **不回滚**，回滚会产生空洞 | |
| 死锁重试 | "捕获 1213 后重试那条 SQL 就行" | 必须**回滚整个事务**后重试整个业务单元，且必须有幂等保证 | |
| 意向锁兼容性 | "IS 与 IX 兼容，所以两个事务可以同时改同表" | IS/IX 兼容指**彼此不冲突**，但它们与实际的行级 S/X 锁冲突，行级锁才是真正的互斥点 | |
| 唯一索引等值查询 | "唯一索引查询一定不会死锁" | 唯一索引避免了**间隙锁**带来的死锁，但两行交叉更新仍会死锁 | |
| FOR UPDATE | "用 FOR UPDATE 做数据校验更安全" | 纯校验用普通快照读即可；`FOR UPDATE` 会降低并发度，应只在"读后必改"时使用 | |
| 锁与性能 | "加了索引就一定快" | 没索引的 UPDATE 不仅慢，还会**长时间持有近似表级的锁**，拖垮并发 | |
