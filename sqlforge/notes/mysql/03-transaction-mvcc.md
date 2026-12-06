# 事务、隔离级别与 MVCC

> 一句话本质：InnoDB 用 **undo log 存历史版本 + 行上的 DB_TRX_ID 标记版本 + read view 记录活跃事务快照**这三件套，实现"读不阻塞写、写不阻塞读"的快照读，而写写冲突则交给行锁。

## 1. 是什么

### 1.1 ACID 的落地实现

ACID 不是 InnoDB 的口号，每一条都有具体的物理载体：

| 特性 | 含义 | InnoDB 的实现 | 关键部件 |
|---|---|---|---|
| **A**tomicity 原子性 | 事务要么全做要么全不做 | undo log 记录每个修改的"逆向操作"，回滚时反向执行 | undo log、undo 表空间 |
| **C**onsistency 一致性 | 事务前后数据满足约束与业务规则 | A + I + D 提供技术手段，业务规则靠应用层校验；另有外键、唯一索引作为兜底 | 应用 + 约束 |
| **I**solation 隔离性 | 并发事务互不干扰 | 行锁（写写冲突）+ MVCC（读写不冲突） | 锁 + undo + read view |
| **D**urability 持久性 | 提交后即使崩溃也不丢 | redo log 记录物理修改并刷盘（WAL） | redo log |

**注意一致性的层次**：ACID 里的 C 指的是"数据从一个合法状态转到另一个合法状态"，但**"合法"是业务定义的，数据库不知道你的业务规则**。余额不能为负这种约束，要么用 CHECK 约束/触发器（开销大），要么用应用层的条件更新 `UPDATE account SET balance = balance - 100 WHERE id=1 AND balance >= 100`（推荐，靠 affected rows 判断）。这是面试常被追问的点。

### 1.2 四种隔离级别与对应问题

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | 实现方式 | 典型用途 |
|---|---|---|---|---|---|
| **READ UNCOMMITTED** | 可能 | 可能 | 可能 | 直接读最新版本，不建 read view | 几乎不用；仅用于"脏数据监控"类场景 |
| **READ COMMITTED** | 不会 | 可能 | 可能 | **每次快照读都生成新 read view** | 高并发 OLTP 默认，Oracle/PG 默认 |
| **REPEATABLE READ** | 不会 | 不会 | 表面会，实际被间隙锁解决 | **事务内第一次快照读生成 read view 并复用** | MySQL 默认 |
| **SERIALIZABLE** | 不会 | 不会 | 不会 | 所有读都加共享锁（退化为当前读） | 强一致场景，代价是并发度极低 |

**三个"问题"的准确定义**（面试常混淆）：

- **脏读**：读到了其它事务**尚未提交**的数据。若该事务回滚，读到的就是根本不存在的数据。
- **不可重复读**：同一事务内两次读**同一行**得到不同结果（因为别人 UPDATE 并提交了）。
- **幻读**：同一事务内两次**范围查询**，行数不同（因为别人 INSERT/DELETE 了符合条件的新行）。

**关键结论**：MySQL 的 RR **同时**解决不可重复读和幻读，但机制不同——前者靠 MVCC 的 read view 复用，后者靠**间隙锁**（不是靠 MVCC）。而 RC 下幻读是真实存在的：按官方 §17.7.1 的口径，RC 下 **gap locking 对"搜索与索引扫描"是禁用的**，只保留给**外键约束检查与重复键检查**使用；因此普通范围查询不会产生间隙锁，别人插入的新行对当前读可见。

**为什么 MySQL 默认 RR 而很多系统用 RC？**
1. RR 需要维护 read view 和更多的事务上下文，RC 的版本清理（purge）更及时，长事务少、undo 更小。
2. RR 下间隙锁会带来更多的锁等待与死锁概率。
3. 大多数业务（尤其是有"先查再改"的逻辑）在 RC 下语义更直观：每次读都看到最新已提交数据。
4. 互联网公司普遍把默认隔离级别改成 RC（Oracle 体系习惯）。

> 注意：MySQL 8.0 起提供 `transaction_isolation` 系统变量（旧的 `tx_isolation` 已废弃）。用 `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;` 修改。

### 1.3 undo log 的结构与作用

undo log 是**逻辑日志**，记录"如何撤销这次修改"，主要有三类：

| 类型 | 用途 | 说明 |
|---|---|---|
| **INSERT undo** | 回滚 INSERT | 只需记录"删除这行"，占用的空间在提交后可直接复用（insert undo 不进入 history list） |
| **UPDATE undo | 回滚 UPDATE | 记录被修改列的旧值（以及必要的完整行信息，取决于 undo 格式） |
| **DELETE undo** | 回滚 DELETE | 记录被删除行的完整信息（含 DB_TRX_ID、DB_ROLL_PTR），恢复时要把隐藏列一起还原 |

**为什么 UPDATE 的 undo 有时只存"被改列的旧值"而不是整行？** 因为 InnoDB 采用**局部回滚（partial rollback）**：只记录发生变化的列，回滚时只把这些列的值改回去，未变化的列不需要处理。这显著节省了 undo 空间。代价是 undo 记录里要带上位图信息说明哪些列被改。

**undo log 的两个用途**：
1. **回滚未提交事务**（原子性）。
2. **MVCC 的版本链**（快照读时读旧版本）。

**版本链**：一行记录通过隐藏列 `DB_ROLL_PTR` 指向它在 undo 中的"前一个版本"，undo 记录本身也有 `DB_ROLL_PTR` 指向更早的版本，于是形成一条链：

```
最新行(当前页)  --DB_ROLL_PTR-->  undo#10  --DB_ROLL_PTR-->  undo#5  -->  ...
   trx_id=100                       trx_id=80              trx_id=60
```

快照读时，沿版本链往回找第一个"对该 read view 可见"的版本。

**undo 的存放**：独立 undo 表空间（默认 2 个，`innodb_undo_tablespaces`）。**提交后的 undo 不会立即删除**，要等 purge 线程处理（因为还可能有活跃事务的 read view 需要读旧版本）。回滚段（rollback segment）中的 history list 长度就是 `trx_rseg_history_len`，它是判断"长事务"的黄金指标。

### 1.4 read view 的四个字段与可见性判断算法

**read view 结构（RC/RR 下）**：

| 字段 | 含义 |
|---|---|
| `m_ids`（活跃事务 ID 列表） | 创建 read view 时，**所有尚未提交**的事务 ID 列表（快照建立瞬间的活跃写事务） |
| `min_trx_id` | `m_ids` 中的最小值；**若 `m_ids` 为空则为 `max_trx_id`** |
| `max_trx_id` | 创建 read view 时，**系统即将分配给下一个事务**的 ID（即"未来事务的上界"） |
| `creator_trx_id` | 创建这个 read view 的事务自己的 ID |

**为什么 `max_trx_id` 是"下一个将要分配的 ID"而不是"当前最大 ID"？** 因为 ID 是单调递增分配的，当事务 T 提交时，它的 ID 已经小于"下一个将要分配的 ID"。因此**所有 ID >= max_trx_id 的事务，在 read view 创建时必然还没开始（未来事务）**，对当前快照不可见。这是一个非常精妙的设计。

**可见性判断算法**（对某行版本上的 `trx_id`，设 read view 为 {m_ids, min_trx_id, max_trx_id, creator_trx_id}）：

```
1. trx_id == creator_trx_id        → 可见（自己改的，永远可见）
2. trx_id < min_trx_id             → 可见（在快照创建前就已提交）
3. trx_id >= max_trx_id            → 不可见（快照创建之后才开启的事务）
4. min_trx_id <= trx_id < max_trx_id:
     4a. trx_id 在 m_ids 中          → 不可见（快照创建时它还没提交）
     4b. trx_id 不在 m_ids 中        → 可见（快照创建前就已提交）
```

**记忆口诀**：**"自己可见；小的可见；大的不可见；中间看名单"**。
- "小的" = 已提交的老事务
- "大的" = 未来事务
- "中间看名单" = 在名单里（当时还没提交）不可见，不在名单里（当时已提交）可见

**重要推论**：read view 一旦建立，**可见性就冻结了**。这正是 RR 能实现可重复读的原因。

### 1.5 快照读 vs 当前读

| 类型 | 读的是 | 实现 | 典型 SQL |
|---|---|---|---|
| **快照读 (Consistent Read)** | read view 决定的可见版本 | 走 undo 版本链，不加行锁 | 普通 `SELECT`（不加锁） |
| **当前读 (Current Read)** | **最新**已提交版本（并加锁） | 直接读最新版本 + 加锁 | `SELECT ... FOR UPDATE`、`SELECT ... LOCK IN SHARE MODE`、`UPDATE`、`DELETE`、`INSERT` |

**当前读加锁类型**：
- `FOR UPDATE` → 排他锁（X）
- `LOCK IN SHARE MODE` / `FOR SHARE` → 共享锁（S）

**当前读为什么必须加锁？** 因为写操作要基于最新数据做判断。比如转账 `UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100`，必须锁住这行防止并发读改写（lost update）。

**由此引出经典的"快照读 + 当前读不一致"现象**：

```sql
-- 事务 A（RR）
BEGIN;
SELECT balance FROM account WHERE id = 1;        -- 快照读 → 1000
-- 此时事务 B 执行 UPDATE account SET balance = 900 WHERE id=1; 并提交
SELECT balance FROM account WHERE id = 1;        -- 快照读 → 仍是 1000（可重复读）
SELECT balance FROM account WHERE id = 1 FOR UPDATE;  -- 当前读 → 900（读最新）
COMMIT;
```

**为什么当前读能读到 900？** 因为当前读不走版本链，它直接读最新版本并加锁。

**由此引出"半快照"问题**：RR 下，事务 A 先做快照读（建立 read view），然后对某行做 UPDATE（当前读），此时 A 的 read view **不会更新**。但要先把话说准：**自己的修改一定可见**——官方 §17.7.2.3 明确写着 "the query sees the changes made by earlier statements within the same transaction"，A 再做快照读时，**自己刚改过的那一行读到的一定是新值**，绝不会"读不到自己刚改的值"。

真正的异常在**另外那些没改过的行**：A 再做快照读时，**自己改过的行取最新值、没改过的行仍取旧快照**——同一个事务里出现了**新旧混合态**，这才是"半快照"这个名字的来源。它带来的现实后果是 `UPDATE ... WHERE balance = 1000` 这类"读-改-写"会**丢失更新**：读到的旧值 1000 已经过时，UPDATE 会把 B 的 900 覆盖回 1000 的逻辑结果。

**规避方式**：
1. 用 RC 隔离级别（每次快照读都新建 read view）；
2. 改用 `UPDATE ... SET balance = balance - 100 WHERE id=1 AND balance >= 100` 的原子写法（推荐）；
3. 用乐观锁版本号（本环境 `account` 表就有 `version` 字段）：
   ```sql
   UPDATE account SET balance = balance - 100, version = version + 1
   WHERE id = 1 AND version = ?;
   -- affected rows = 0 → 版本冲突，重试
   ```

### 1.6 RR 下幻读如何被间隙锁解决

**先明确：RR 下"幻读"分两种，技术手段不同。**

| 幻读类型 | 场景 | 解决手段 |
|---|---|---|
| **快照读幻读** | 事务 A 快照读 `SELECT * FROM t WHERE id>10`（读到 5 行），事务 B INSERT 了 id=11 并提交，A 再快照读仍是 5 行 | **MVCC 解决**（read view 冻结可见性） |
| **当前读幻读** | 事务 A `SELECT * FROM t WHERE id>10 FOR UPDATE`（读到 5 行），事务 B INSERT id=11 会被**阻塞**，A 再读还是 5 行 | **间隙锁解决** |

**间隙锁的作用**：锁住索引记录之间的"间隙"，阻止其它事务在这个区间插入，从而防止"当前读"的幻读。

**具体例子**（本环境的 `stock` 表，id=1,2,3）：

```sql
-- 事务 A
BEGIN;
SELECT * FROM stock WHERE id > 1 FOR UPDATE;   -- 当前读，锁住 (1,3] 区间
-- 事务 B
INSERT INTO stock (id, name, quantity) VALUES (4, '商品D', 100);  -- 被阻塞！
```

因为 `id=4` 落在索引中 `(1,3]` 这个间隙里，A 持有 next-key lock，B 的插入必须等待 A 结束。

**注意 RR 下不加锁的普通 SELECT 不会阻止插入**——它只是看不到新行（MVCC 层面的一致性），这就是"快照读幻读由 MVCC 解决"。

### 1.7 提交与回滚流程

**提交（COMMIT）的完整流程**：

```
1. 客户端发出 COMMIT
2. InnoDB 检查事务是否处于 ACTIVE 状态
3. 生成 Commit LSN（写 redo log 的 prepare 标记）
4. 【两阶段提交 · prepare 阶段】
   把所有脏页对应的 redo log 写入 redo log buffer
   → 刷盘（innodb_flush_log_at_trx_commit=1 时必须刷）
   → 写 COMMIT 标记到 redo log
5. 【两阶段提交 · commit 阶段】
   写 binlog 并刷盘
   → 写 COMMIT 标记到 binlog（与上一步构成 2PC）
6. 释放事务持有的所有锁（行锁、意向锁）
7. 事务从活动列表移除，undo 进入 history list 等待 purge
```

**`innodb_flush_log_at_trx_commit` 三个取值（决定持久化强度）**：

| 值 | 行为 | 崩溃丢失窗口 | 性能 |
|---|---|---|---|
| `0` | 每秒由后台线程写并刷盘 | 崩溃丢约 1 秒数据 | 最高 |
| `1` | 每次提交都写并 fsync 到 redo log（**默认**） | 不丢已提交事务 | 最低 |
| `2` | 每次提交写进 OS page cache，每秒 fsync | MySQL 崩溃不丢（OS 崩溃丢约 1 秒） | 较高 |

> 生产环境若要提升写入性能又不想丢数据，常见做法是 `innodb_flush_log_at_trx_commit=2` + 硬件或 RAID 卡带电池缓存（Battery-Backed Write Cache），或依赖半同步复制把持久化责任分摊给从库。**绝对不要为了 TPS 直接设为 0**，除非业务能接受丢 1 秒数据。

**回滚（ROLLBACK）**：

```
1. 遍历该事务的 undo（通过回滚段）
2. 逆序执行每条 undo 的逆操作
3. 恢复行上的 DB_TRX_ID 和 DB_ROLL_PTR
4. 释放锁
5. undo 空间可被复用
```

**回滚的性能代价**：回滚通常**比提交慢**，因为它是随机 IO（要按 undo 链的逆序逐条去改数据页），而提交只是顺序写 redo + binlog。**大事务回滚可能耗时数分钟**，期间持有锁、阻塞别人。

### 1.8 SAVEPOINT

`SAVEPOINT` 允许在事务内设置中间回滚点：

```sql
BEGIN;
INSERT INTO message_log (biz_id, payload) VALUES ('biz-001', 'first');
SAVEPOINT sp1;
INSERT INTO message_log (biz_id, payload) VALUES ('biz-002', 'second');
ROLLBACK TO SAVEPOINT sp1;   -- 只回滚到 sp1，'biz-001' 保留
INSERT INTO message_log (biz_id, payload) VALUES ('biz-003', 'third');
COMMIT;
-- 最终：biz-001 和 biz-003 存在
```

**要点**：
1. `ROLLBACK TO SAVEPOINT` **不会结束事务**，事务仍处于 ACTIVE 状态，锁仍然持有。
2. 它只回滚到该 savepoint 之后的操作。
3. 完整的 `ROLLBACK` 才结束事务并释放锁。
4. Savepoint 是**部分回滚**，undo 不会立刻释放，要等整个事务提交/回滚。

### 1.9 长事务的危害与排查

**长事务的危害**（这是生产事故的高频来源）：

| 危害 | 机制 | 后果 |
|---|---|---|
| **undo 表空间膨胀** | 活跃 read view 让旧版本无法 purge | `ibdata1`/`undo` 撑大，磁盘告警 |
| **history list 拉长** | `trx_rseg_history_len` 持续上涨 | purge 线程追不上，查询要遍历更长版本链 |
| **锁长期持有** | 事务不结束，锁不释放 | 其它事务大面积等待，甚至雪崩 |
| **主从延迟** | 长事务在主库上产生大事务 binlog，从库回放慢 | 读写分离读到旧数据 |
| **回滚成本高** | 大事务回滚是大量随机 IO | 回滚期间锁不释放 |
| **二级锁/间隙锁影响面大** | RR 下长事务持有的间隙锁范围大 | 阻塞大量插入 |

**排查长事务的标准 SQL**：

```sql
-- 1) 找出运行超过 60 秒的事务
SELECT trx_id, trx_state, trx_started,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS trx_seconds,
       trx_mysql_thread_id, trx_query, trx_rows_locked, trx_rows_modified
FROM information_schema.INNODB_TRX
WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 60
ORDER BY trx_started;

-- 2) 事务历史链表长度
SELECT trx_rseg_history_len FROM information_schema.INNODB_METRICS
WHERE name = 'trx_rseg_history_len';

-- 3) 当前有锁的事务与等待关系
SELECT r.trx_id           AS waiting_trx,
       r.trx_mysql_thread_id AS waiting_thread,
       LEFT(r.trx_query, 60) AS waiting_query,
       b.trx_id           AS blocking_trx,
       b.trx_mysql_thread_id AS blocking_thread,
       LEFT(b.trx_query, 60) AS blocking_query
FROM performance_schema.data_lock_waits w
JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_engine_transaction_id
JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_engine_transaction_id;

-- 4) 没有事务时却存在 row lock（说明事务已提交但锁没释放——异常）
SELECT * FROM performance_schema.data_locks WHERE LOCK_TYPE='RECORD';
```

**定位是哪个连接**：`trx_mysql_thread_id` 是连接的 `PROCESSLIST_ID`，用它关联：

```sql
SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, INFO
FROM information_schema.PROCESSLIST
WHERE ID = <trx_mysql_thread_id>;
```

**预防手段**：
1. 设置 `innodb_lock_wait_timeout`（官方默认 50 秒；**本机实例显式设为 10**）防止无限等待。
2. 应用层设置事务超时（连接池的 `queryTimeout` / `transactionTimeout`）。
3. **禁止在事务中做网络调用**（这是长事务的头号来源）。
4. 批量操作要分批提交（每批 500~1000 行），而不是一个大事务。
5. 大 `DELETE`/`UPDATE` 分批执行（每次 1000~5000 行），避免 undo 爆炸和主从延迟。
6. 监控 `trx_rseg_history_len` 和长事务数量，设置告警。

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么不让读操作加锁来保证一致性？** 那就是 SERIALIZABLE：读加 S 锁，写加 X 锁，读者与写者互相阻塞，并发度极低。MVCC 的思路是：**读不修改数据，因此读不需要锁**——每个事务读自己的"时间切片"，通过版本链找到自己该看到的版本。写写冲突才是真冲突，才需要锁。

**为什么 RC 每次读都建新 read view，RR 只建一次？** read view 的创建成本不高但也不为零（要拷贝活跃事务列表）。RR 复用 read view 换来"可重复读"语义，代价是长事务会让 undo 无法回收。RC 每次重建换来"看到最新已提交数据"和"undo 及时回收"。**这是一个语义 vs 资源占用的权衡。**

**为什么 read view 里要存"活跃事务列表"，而不是只存一个最小值？** 因为要区分"事务在快照创建时还没提交"和"事务在快照创建时已提交但 ID 较大"。只看 `min_trx_id` 无法区分这两者——ID 较大的事务可能早就提交了。必须有一个列表做精确判断。

**为什么 RR 下的"半快照"问题要用原子 UPDATE 或乐观锁解决，而不能靠引擎自动处理？** 因为引擎无法知道应用的业务语义（"扣 100 块"是否应该基于最新余额）。引擎能保证的是"**你改过的行一定看得到新值，没改过的行仍看旧快照**"——即"半快照"是引擎的既定语义，不是 bug；引擎**无法保证**的是"基于最新状态计算"。这是**语义层面的问题，必须由应用层用条件更新或版本号来保证**。

**为什么大事务回滚比提交慢？** 提交是顺序写 redo（追加写，物理连续）+ 顺序写 binlog，几乎没有随机 IO；回滚要沿着 undo 链**逆序**逐条定位并修改数据页，是随机 IO，且页可能已经不在内存里（要重新从磁盘读）。大事务回滚耗时可能达到提交耗时的十倍。

**为什么长事务会拖垮主从？** binlog 记录的是事务提交时写下的完整变更，一个千万行的事务会产生一个巨大的 binlog event。从库回放这个大事务时是单线程串行的（除非并行复制能拆开），期间从库落后巨大。且大事务在主库上持锁时间长，阻塞其它事务。

## 3. 怎么用 / 边界与退化场景

**边界**

- MySQL 8.0 用 `transaction_isolation` 变量设置隔离级别（旧的 `tx_isolation` 已废弃）。
- InnoDB 支持的隔离级别只有 4 种；`SET GLOBAL transaction_isolation` 只影响**新连接**，已有会话需要 `SET SESSION`。
- `SAVEPOINT` 在存储过程/函数中嵌套使用有名字作用域限制（同名 savepoint 会覆盖）。
- 事务只能回滚**未提交**的 DML；对 DDL 的隐式提交无法回滚（MySQL 的 DDL 会触发隐式提交）——这是"删库删表"事故的机制来源。
- `TRUNCATE TABLE` 同样不可回滚且不触发 undo。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| RC 下的幻读 | 两次范围查询行数不同 | RC 下 gap locking 对搜索与索引扫描禁用（仅外键约束检查、重复键检查仍用），插入的新行对当前读可见 | 用 RR，或用业务唯一键 + 唯一索引兜底 |
| RR 下的丢失更新 | 读-改-写覆盖了别人的修改 | RR 的 read view 冻结，"半快照"导致 UPDATE 基于旧值 | 原子 UPDATE（`balance = balance - 100 WHERE balance >= 100`）或乐观锁 version |
| 大事务回滚超时 | 锁等待超时报错 | 回滚慢 + 锁持有久 | 拆小事务；调大 `innodb_lock_wait_timeout` 只是缓解 |
| undo 撑爆磁盘 | `ibdata1` 或 undo 目录涨到磁盘满 | 长事务阻塞 purge | 找出长事务并 kill；`innodb_max_undo_log_size` 可自动截断 |
| 间隙锁死锁 | 大量 `Deadlock found` | RR + 范围条件 + 索引缺失 | 缩小查询范围、补索引、改 RC |
| 事务中做网络调用 | 事务持续几分钟 | 应用架构问题 | 事务内禁止 RPC/写日志/调 MQ |
| `SET autocommit=0` 忘记提交 | 连接长期挂起，锁不释放 | 连接池复用时未重置 | 连接池归还连接前 `ROLLBACK` + 重置会话变量 |
| 隐式提交 | `UPDATE` 后执行 DDL，前面的 UPDATE 被提交 | DDL 触发隐式提交 | 一个事务内不要混 DDL |

## 4. 动手验证

### 组 1：四种隔离级别下的三种读问题

```bash
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "
SELECT @@transaction_isolation AS current_level;

SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
SELECT @@transaction_isolation;
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
SELECT @@transaction_isolation;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SELECT @@transaction_isolation;
SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SELECT @@transaction_isolation;
"
```

**预期观察**：依次输出 `READ UNCOMMITTED` / `READ COMMITTED` / `REPEATABLE READ` / `SERIALIZABLE`，默认是 `REPEATABLE READ`。

**证明的结论**：MySQL 默认 RR；隔离级别是**会话级**可改的，这正是做隔离级别实验的基础。

### 组 2：不可重复读 vs 可重复读（两个会话对比）

需要**两个连接**同时进行。Windows 下开两个终端，或用 `mysql` 的 `\T` 提示符。以下是操作步骤：

**会话 A（RR）**：
```sql
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```
```sql
BEGIN;
SELECT balance FROM account WHERE id = 1;   -- 期望 1000.00
-- 切换到会话 B 执行更新并提交
SELECT balance FROM account WHERE id = 1;   -- RR 下仍是 1000.00
COMMIT;
```

**会话 B**（在 A 执行第一条 SELECT 之后）：
```sql
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```
```sql
UPDATE account SET balance = 900.00 WHERE id = 1;
COMMIT;
```

**预期观察**：会话 A 的两次快照读结果相同（RR 可重复读）。把会话 A 改成 `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;` 后重做，第二次读会变成 900.00。

**证明的结论**：RR 复用 read view → 可重复读；RC 每次快照读重建 read view → 不可重复读。

### 组 3：快照读 vs 当前读

```sql
-- 会话 A
BEGIN;
SELECT balance FROM account WHERE id = 1;                -- 快照读
SELECT balance FROM account WHERE id = 1 FOR UPDATE;      -- 当前读
COMMIT;
```

配合会话 B 在两次读之间执行 `UPDATE account SET balance = 900.00 WHERE id=1; COMMIT;`

**预期观察**：快照读显示 1000.00（read view 冻结），当前读 `FOR UPDATE` 显示 900.00（读最新版本并加锁）。会话 A 持有 `FOR UPDATE` 期间，会话 B 的 UPDATE 会被阻塞。

**证明的结论**：快照读与当前读走完全不同的两条路径；当前读加锁、读最新，是写操作的基础。

### 组 4：RC 下的幻读 vs RR 下的间隙锁

**会话 A**：
```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT * FROM stock WHERE id > 1;    -- 3 行
-- 会话 B: INSERT INTO stock (id,name,quantity) VALUES (4,'商品D',100); COMMIT;
SELECT * FROM stock WHERE id > 1;    -- 4 行（RC 幻读）
COMMIT;
```

**会话 A**（RR，改用当前读）：
```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT * FROM stock WHERE id > 1 FOR UPDATE;   -- 当前读，持有间隙锁
-- 会话 B 的 INSERT INTO stock (id,name,quantity) VALUES (4,'商品D',100); → 被阻塞
COMMIT;
```

**预期观察**：RC 下第二次读多出一行（幻读）；RR 的 `FOR UPDATE` 让会话 B 的插入**挂起**（在会话 B 执行 `SHOW PROCESSLIST` 或直接等待超时能看到 `INSERT` 等待），会话 A 提交后 B 才成功。

> **注意隔离级别对间隙锁的影响**：按官方 §17.7.1，RC 下 **gap locking 对"搜索与索引扫描"是禁用的**（只保留给外键约束检查与重复键检查使用）。所以如果把上面第二段改成 `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;` 再跑 `SELECT ... FOR UPDATE`，**会话 B 的插入不会被阻塞**——RC 下挡住插入这件事根本不存在，幻读也就没法靠锁解决。**间隙锁是 RR 独有的那道防线。**

**证明的结论**：幻读的两种类型分别由 MVCC（快照读）和间隙锁（当前读）解决。

### 组 5：事务与锁的可见性排查

```sql
-- 会话 A 中开启一个未提交事务
BEGIN;
UPDATE account SET balance = balance - 100 WHERE id = 1;

-- 另一个连接执行：
SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_rows_locked, trx_rows_modified, trx_query
FROM information_schema.INNODB_TRX;

SELECT ENGINE_TRANSACTION_ID, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks;

SELECT trx_rseg_history_len FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len';
```

**预期观察**：`INNODB_TRX` 中出现 `trx_state='LOCKED'`、正在执行那条 UPDATE 的事务；`data_locks` 中出现 `LOCK_TYPE='RECORD'`、`LOCK_MODE='X,REC_NOT_GAP'` 的记录锁（因为 id 是主键，等值查询命中唯一记录，只锁记录不加间隙）；`trx_rseg_history_len` 数值增加。

**证明的结论**：行锁确实加在索引记录上；主键等值查询是**记录锁**（不加间隙），这是 RR 下主键更新很少死锁的原因。

### 组 6：SAVEPOINT 与长事务排查

```sql
-- SAVEPOINT 部分回滚
BEGIN;
INSERT INTO message_log (biz_id, payload) VALUES ('lab-biz-1', 'first');
SAVEPOINT sp1;
INSERT INTO message_log (biz_id, payload) VALUES ('lab-biz-2', 'second');
ROLLBACK TO SAVEPOINT sp1;
INSERT INTO message_log (biz_id, payload) VALUES ('lab-biz-3', 'third');
COMMIT;

SELECT biz_id, payload FROM message_log WHERE biz_id LIKE 'lab-biz-%' ORDER BY id;

-- 清理
DELETE FROM message_log WHERE biz_id LIKE 'lab-biz-%';

-- 长事务排查（需要另开一个会话保持长事务）
SELECT trx_id, trx_started,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS trx_seconds,
       trx_rows_locked, trx_rows_modified
FROM information_schema.INNODB_TRX
WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 5
ORDER BY trx_started;
```

**预期观察**：最终 `message_log` 中只有 `lab-biz-1` 和 `lab-biz-3`，`lab-biz-2` 被回滚——**事务最终仍然提交**，证明 `ROLLBACK TO SAVEPOINT` 不结束事务。长事务查询在另一个会话持有事务期间能看到该事务及其 `trx_seconds`。

**证明的结论**：Savepoint 是部分回滚；长事务可通过 `INNODB_TRX` + `trx_started` 精确定位。

## 5. 面试追问链

**Q: MVCC 的"多版本"是哪来的？为什么不需要额外的版本表？**

版本来自 undo log。每行记录里有隐藏列 `DB_ROW_PTR` 指向 undo 中的旧版本，undo 记录自身又有 `DB_ROW_PTR` 指向更早的版本，形成版本链。这样做的好处是：**历史版本天然按事务分序存放在一起**（undo 按事务分组），不需要维护一张"行 ID → 版本列表"的映射表，避免了大量随机 IO。代价是 undo 空间大、版本链遍历要沿链走。

**Q: read view 的 `max_trx_id` 为什么不是"当前已分配的最大 ID"？**

因为事务 ID 是**先分配后执行**的。当事务 T 分配到 ID=100 时，它可能还没开始执行、更没提交。如果 read view 记录"当前最大 ID=100"，就无法区分"ID=100 的事务在快照时已提交"和"刚分配还没提交"。所以 `max_trx_id` 取"**下一个将要分配的 ID**"，所有 ID >= max_trx_id 的事务在快照时必然还没开始，一定不可见；而 max_trx_id 之前的 ID 需要靠 `m_ids` 名单精确判断。

**Q: RC 和 RR 的 read view 到底差在哪？**

差在**创建时机和数量**：RC 每次执行快照读都创建新的 read view（所以能看到别人新提交的数据 → 不可重复读）；RR 只在**第一次快照读**时创建，之后整个事务复用（所以可重复读）。注意 RR 的 read view 是在**第一次读**时创建，不是 BEGIN 时创建——如果事务里只有写没有读，BEGIN 不会创建 read view。

**Q: RR 下幻读到底解决了吗？**

分两种。**快照读的幻读**由 MVCC 解决（read view 冻结，新插入的行对已有快照不可见）；**当前读的幻读**由间隙锁解决（`SELECT ... FOR UPDATE` 会锁住区间，阻止别人插入）。但要注意：RR 下的快照读**不阻止**别人插入，只是看不见。如果业务要求"我查完后插入的行我不能提交前看不到"，需要用当前读或加锁。

**Q: 为什么 MySQL 的 RR 能防止幻读，而很多数据库的 RR 不能？**

其它数据库（如 PostgreSQL、SQL Server）的 RR 通过**行版本链（MVCC）**实现，快照读不加锁，所以并发插入不会被阻止，幻读依然存在（PostgreSQL 甚至在 RR 下会报 `could not serialize access`）。MySQL 用**间隙锁**在物理层面阻止插入，这是更强的保证，代价是并发度和死锁风险。MySQL 的 RR 是"**快照读用 MVCC + 当前读用间隙锁**"的组合。

**Q: 什么是长事务？危害是什么？怎么发现？**

长事务 = 持续时间长的事务（常见阈值 60 秒）。危害：undo 无法 purge 导致表空间膨胀、锁长期不释放阻塞他人、主从延迟（大事务 binlog 回放慢）、回滚代价高。发现：`information_schema.INNODB_TRX` 按 `trx_started` 排序 + `TIMESTAMPDIFF`；配合 `performance_schema.data_locks` 看它锁了什么；undo 堆积看 `INNODB_METRICS` 里的 `trx_rseg_history_len`（**注意：9.2 的 `INNODB_TRX` 里没有这一列**，直接查会报 `ERROR 1054 Unknown column`）或 `SHOW ENGINE INNODB STATUS` 的 `History list length`。

**Q: `ROLLBACK` 和 `ROLLBACK TO SAVEPOINT` 有什么区别？**

`ROLLBACK` 结束整个事务、释放所有锁、事务从 ACTIVE 变为已回滚。`ROLLBACK TO SAVEPOINT` 只撤销该 savepoint 之后的操作，**事务仍在 ACTIVE 状态，锁不释放**，可以继续后续操作并最终 COMMIT。

**Q: ACID 中的一致性由谁保证？**

数据库保证的是**约束层面**的一致性（主键/唯一索引/外键/CHECK/NOT NULL）。**业务层面**的一致性（余额不为负、库存不为负、订单与支付状态匹配）必须由应用保证。MySQL 8.0 支持 CHECK 约束，但复杂业务规则仍推荐用**条件更新 + affected rows 判断**的方式在应用层做。

**Q: `innodb_flush_log_at_trx_commit=1` 和 `2` 的区别是什么？为什么很多人用 2？**

1 表示每次提交都写 redo 并 fsync 到磁盘，MySQL 崩溃不丢任何已提交事务；2 表示每次提交写进 OS 的 page cache，由操作系统每秒 fsync 一次，**MySQL 进程崩溃不丢数据，但操作系统崩溃/断电可能丢约 1 秒**。很多人用 2 是因为在有电池缓存（BBU/RAID 卡）的硬件上，OS 崩溃的窗口可接受，换来的是提交吞吐提升 2~3 倍。

**Q: 乐观锁和悲观锁在 InnoDB 里怎么落地？**

悲观锁 = `SELECT ... FOR UPDATE`（排他锁）或 `LOCK IN SHARE MODE`（共享锁），靠行锁实现，适合冲突频繁的场景。乐观锁 = 应用层维护版本号（`account` 表的 `version` 字段），`UPDATE ... WHERE id=? AND version=?`，检查 affected rows 为 0 则重试，适合冲突少的场景。**注意：乐观锁的重试必须有上限和退避，否则在热点行上会雪崩。**

## 6. 推导 / 手写题

### 题 1：手工推演 read view 可见性

**题目**：三个事务按时序执行（ID 分配顺序 = 开始顺序）：

```
T1 (id=101) BEGIN; UPDATE account SET balance=900 WHERE id=1;   -- 未提交
T2 (id=102) BEGIN; UPDATE account SET balance=800 WHERE id=1;   -- 未提交
T3 (id=103) BEGIN; SELECT balance FROM account WHERE id=1;      -- 快照读，创建 read view
T1 COMMIT;                                                    -- 之后 T1 提交
T3 SELECT balance FROM account WHERE id=1;                     -- 再次快照读
T2 COMMIT;
T3 SELECT balance FROM account WHERE id=1;                     -- 第三次快照读
```

T3 的 read view 在创建瞬间为：`m_ids=[101,102]`、`min_trx_id=101`、`max_trx_id=104`（下一个待分配 ID）、`creator_trx_id=103`。

问：T3 三次读到的 balance 分别是什么？

> **解题思路**
>
> 1. **建立版本链**：最新行 trx_id=102（value=800）→ undo 记录 trx_id=101（value=900）→ undo 记录 trx_id=<更早>（value=1000）。
> 2. **第一次读**：T3 的 read view {m_ids=[101,102], min=101, max=104, creator=103}。从最新版本开始判断 trx_id=102：
>    - 102 != 103（不是自己）
>    - 102 >= min(101) 且 102 < max(104) → 进入第 4 步
>    - 102 在 m_ids 中 → **不可见**
>    - 沿 DB_ROLL_PTR 找上一版本 trx_id=101：
>      - 101 在 m_ids 中 → **不可见**
>    - 再往前是更早的版本 trx_id=X（小于 101，或不在名单里）→ **可见**
>    - **第一次读到 1000.00**。
> 3. **第二次读（T1 已提交）**：read view **不变**（RR 复用）。trx_id=102 仍在 m_ids 中 → 不可见；trx_id=101 仍在 m_ids 中（名单是快照时刻的，不会因为 T1 提交而移除）→ 不可见。**仍然读到 1000.00**。这就是"可重复读"的实现机制。
> 4. **第三次读（T2 也已提交）**：read view 依然不变，m_ids 依然是 [101,102]。**仍然读到 1000.00**。
> 5. **结论**：RR 下 T3 整个事务看到的是一个**一致的快照**，与其它事务的提交时序无关。如果把 T3 改成 RC，第二次读会变成 900.00（T1 已提交，101 不在新的 m_ids 里），第三次读会变成 800.00。
> 6. **关键推论**：**m_ids 是快照时刻的静态名单**，这是"快照隔离"语义的精髓。

### 题 2：手写「转账」的正确实现（覆盖丢失更新与死锁）

**题目**：用 `account(id, name, balance, version)` 实现并发安全的转账，要求：不丢更新、不死锁、能防超额。

> **解题思路**
>
> **方案 A：悲观锁 + 固定加锁顺序**
> ```sql
> -- 事务中（两个 UPDATE 必须按 id 升序，避免交叉等待）
> BEGIN;
> SELECT balance FROM account WHERE id IN (1, 2) ORDER BY id FOR UPDATE;
> UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
> UPDATE account SET balance = balance + 100 WHERE id = 2;
> COMMIT;
> ```
> - `ORDER BY id FOR UPDATE` 保证两个事务以相同顺序获取锁，**打破死锁的循环等待条件**。
> - `balance >= 100` 保证不超额，且是**原子更新**（读改写在一条语句里完成）。
> - 若 `affected rows = 0`，说明余额不足，ROLLBACK。
>
> **方案 B：乐观锁（version 字段）**
> ```sql
> -- 读时带版本号
> SELECT balance, version FROM account WHERE id = 1;
> -- 更新时校验版本
> UPDATE account SET balance = balance - 100, version = version + 1
> WHERE id = 1 AND version = ? AND balance >= 100;
> -- affected rows = 0 → 版本冲突或余额不足 → 重试（有限次 + 退避）
> ```
> - 适合冲突率低的场景；冲突率高时重试会放大负载。
>
> **方案 C：单条 UPDATE + 幂等键（生产推荐）**
> ```sql
> -- 用 message_log 的唯一键做幂等，转移记录与业务在同一事务
> BEGIN;
> INSERT INTO message_log (biz_id, payload) VALUES ('transfer-xxx', '{"from":1,"to":2,"amt":100}');
> -- 若 affected rows = 0 → 重复请求，直接返回成功（幂等）
> UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
> UPDATE account SET balance = balance + 100 WHERE id = 2;
> COMMIT;
> ```
> - **幂等**用 `message_log.uk_biz` 唯一索引兜底，是分布式环境下防重复扣款的正解。
>
> **面试要点**：三个方案分别对应"悲观/乐观/幂等"三种工程思路；真实系统里通常是**组合**：本地事务用乐观锁或固定顺序，跨系统用幂等 + 消息表。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| RR 下的幻读 | "RR 下完全不会幻读" | 分两种：快照读幻读由 MVCC（read view 冻结）解决；当前读幻读由**间隙锁**解决 | |
| 幻读的解决手段 | "RR 靠 MVCC 解决幻读" | MVCC 只能解决**快照读**的幻读；当前读的幻读靠**间隙锁**在物理上阻止插入 | |
| read view 创建时机 | "BEGIN 时就创建 read view" | 是在**第一次快照读**时创建；只写不读的 RR 事务不会创建 read view | |
| RC 的 read view | "RC 下只有一个 read view" | RC **每次快照读都新建** read view，RR 只建一次并复用 | |
| `max_trx_id` | "是当前已分配的最大事务 ID" | 是"**下一个将要分配**的 ID"；所有 >= 它的都是快照后的未来事务 | |
| 可见性算法 | "trx_id < max_trx_id 就可见" | 还必须判断 `m_ids` 名单；小于 min 才直接可见，介于两者之间看名单 | |
| 当前读 | "当前读就是加锁的普通 SELECT" | 当前读**读最新已提交版本**并加锁（FOR UPDATE / LOCK IN SHARE MODE / UPDATE / DELETE）；它不走版本链 | |
| 半快照 | "RR 下自己改的值自己一定读得到" | **自己改的值一定读得到**（官方 §17.7.2.3）；真正的异常是**混合态**——自己改过的行取最新值、没改过的行仍取旧快照；由此导致的"读-改-写"会丢更新，要用原子 UPDATE 或乐观锁 | |
| 间隙锁范围 | "间隙锁就是锁住空行" | 间隙锁锁的是**索引记录之间的间隙区间**，防止在区间内插入；没有对应行的间隙同样会被锁 | |
| 长事务 | "大事务就是数据量大的事务" | 长事务指**持续时间长**的事务（哪怕只改一行，但忘了提交）；危害在于 undo 无法 purge、锁不释放 | |
| undo 空间 | "提交后 undo 立即释放" | 提交后进入 history list，要等 purge 线程确认没有活跃 read view 需要它才释放 | |
| `ROLLBACK TO SAVEPOINT` | "等同于 ROLLBACK" | 它只撤销该点之后的操作，**事务仍在 ACTIVE，锁不释放** | |
| 隔离级别设置 | "`SET GLOBAL` 会影响所有会话" | `SET GLOBAL` 只影响**新连接**；已有会话要用 `SET SESSION` | |
| 原子性 | "DDL 也可以回滚" | MySQL 的 DDL 触发**隐式提交**，无法回滚；`TRUNCATE` 同理 | |
| ACID 的一致性 | "C 由 InnoDB 保证" | InnoDB 只保证约束层面的一致性；**业务一致性由应用层**（条件更新 + affected rows）保证 | |
| 锁与 MVCC | "MVCC 完全没有锁" | MVCC 只解决**读**；写写冲突仍然靠行锁（记录锁/间隙锁/临键锁） | |
| 幻读与不可重复读 | "不可重复读是行数变了" | 不可重复读是**同一行的内容**变了；幻读是**行数**变了 | |
| 提交性能 | "事务提交就是简单写一下" | 提交要经历 redo 刷盘 + binlog 刷盘（两阶段提交）+ 释放锁，受 `innodb_flush_log_at_trx_commit` 与 `sync_binlog` 影响 | |
| 回滚性能 | "回滚和提交一样快" | 回滚是沿 undo 链逆序修改数据页，**随机 IO**，通常比提交慢一个数量级 | |
