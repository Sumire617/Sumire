# Lab 02：隔离级别与 MVCC 实测

## 一、这个实验要证明什么

1. **四种隔离级别解决的是四个不同的问题**：RU 什么都不防；RC 防脏读；RR 防脏读 + 不可重复读；RR 的当前读靠 next-key lock 挡幻影行。
2. **MVCC 的快照是「事务级」的**：RR 下快照在第一次快照读时固定，后续再读还是旧版本；RC 下每次快照读都重新生成快照。
3. **快照读与当前读读的是两个世界**：普通 `SELECT` 走 undo 链读历史版本；`SELECT ... FOR UPDATE` / `UPDATE` 读最新已提交版本并加锁。
4. **RR 并不能彻底消灭幻读**：快照读看不见新插入的行，但当前读（`UPDATE` / `FOR UPDATE`）看得见——这才是「RR 到底解不解决幻读」的正确答案。
5. **事务永远看得见自己的修改**：这一点会推翻很多人对「快照」的字面理解。

> 本实验全部用 `SET SESSION TRANSACTION ISOLATION LEVEL ...`，**不修改全局配置**（`SET GLOBAL` 会影响其它连接，是共享环境里的忌讳）。

---

## 二、前置条件

### 2.1 环境与窗口

本实验**必须同时有 3 个互相独立的连接**（同一个会话里无法观察并发等待关系）。

**开三个窗口**（Windows）：

```powershell
# 方式一：开 3 个独立的 PowerShell 窗口（推荐，标签最清楚）
#   方式二：Windows Terminal 里按 Ctrl+Shift+T 开 3 个标签页
#   方式三：Navicat / DBeaver 直接开 3 个查询连接标签页

# 每个窗口里都执行这一条（MySQL 客户端路径按你本机实际的改）
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

**确认确实是 3 个独立连接**（每个窗口各跑一次）：

```sql
SELECT CONNECTION_ID(), NOW();
```

三个窗口必须返回**三个不同的 `CONNECTION_ID`**。

| 窗口 | 角色 | 说明 |
|---|---|---|
| **A** | 写事务 / 加锁方 | 负责 `BEGIN`、写数据、提交或回滚 |
| **B** | 读事务 / 被阻塞方 | 负责观察读到的值、被阻塞 |
| **C** | 观察者（第三方） | 用 `INNODB_TRX` / `performance_schema` 看全局状态，不参与写 |

> ⚠️ **Windows 下别把参数写紧凑**：`mysql -h 127.0.0.1` 会被 PowerShell 在第一个小数点处拆断，
> 报 `ERROR 2005: Unknown MySQL server host '127'`。`-h` `-P` `-u` 与值之间**必须有空格**。
> 密码写 `'-proot123456'`（**单层**单引号），三引号写法在 PowerShell 下会静默多传一对单引号导致 `Access denied`。

### 2.2 基线数据

**窗口 A**：

```sql
SELECT * FROM account;
```

**预期观察**：两行——`(1, 'A', 1000.00, 0)`、`(2, 'B', 1000.00, 0)`。

### 2.3 两条必须记住的规则

1. **隔离级别要在 `BEGIN` 之前设置**。事务进行中改隔离级别会报：
   `ERROR 1568 (25001): Transaction characteristics can't be changed while a transaction is in progress.`
2. **先 `COMMIT`/`ROLLBACK`，再开下一个事务**。本实验所有事务都显式结束，避免连接被长期占用。

### 2.4 每次实验前的「复位」片段

为了后面的预期值是确定性的，每个场景开始前先在**窗口 A**（自动提交）执行：

```sql
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
```

---

## 三、步骤

### 步骤 1：确认三个窗口的隔离级别

**操作命令**（A / B / C 各执行一次）：

```sql
SELECT @@transaction_isolation;
SELECT @@global.transaction_isolation;
```

**预期观察**：`@@transaction_isolation` = `REPEATABLE-READ`（MySQL 默认），`@@global.transaction_isolation` 也是 `REPEATABLE-READ`。

**这个观察证明了什么**：会话级变量覆盖全局变量，而**会话级是「连接」的属性**——同一个客户端里 `SET SESSION` 只影响这个连接，不影响别人。这是「每个连接可以跑在不同隔离级别」的实现基础。

### 步骤 2：制造一个「未提交但可见」的状态

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);   -- 复位
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
BEGIN;
UPDATE account SET balance = 900.00 WHERE id = 1;
SELECT balance FROM account WHERE id = 1;   -- A 自己看：900.00
```

**注意**：此刻**不要**提交。

**操作命令**（窗口 C，观察者）：

```sql
SELECT * FROM information_schema.INNODB_TRX\G
```

**预期观察**：C 能看到一条活跃事务：`trx_state = RUNNING`、`trx_query` 显示那条 UPDATE、`trx_mysql_thread_id` 对应 A 的连接 id。窗口 B 此时查 `id=1` 会拿到 **900.00**。

**这个观察证明了什么**：未提交的数据在服务器内存里**真实存在**；`INNODB_TRX` 是观察事务生命周期的第一手窗口。

### 步骤 3：读未提交（RU）下的脏读

**操作命令**（窗口 B）：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 读到 900.00（A 还没提交！）
```

**操作命令**（窗口 A）：

```sql
ROLLBACK;                                     -- A 放弃这笔扣款
```

**操作命令**（窗口 B）：

```sql
SELECT balance FROM account WHERE id = 1;    -- 又变回 1000.00
COMMIT;
```

**预期观察**：B 第一次读到 `900.00`，A 回滚后再读变成 `1000.00`——**B 读到的那个值，从来没有存在过任何提交历史里**。

**这个观察证明了什么**：**脏读 = 读到了「即将被回滚」的数据**。RU 级别下服务端不做任何可见性过滤，脏读必然发生。

### 步骤 4：读已提交（RC）消除脏读

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00 WHERE id = 1;   -- 复位
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
UPDATE account SET balance = 900.00 WHERE id = 1;
-- 不提交
```

**操作命令**（窗口 B）：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 1000.00（看不到 900）
```

**操作命令**（窗口 A）：

```sql
COMMIT;
```

**操作命令**（窗口 B）：

```sql
SELECT balance FROM account WHERE id = 1;    -- 900.00（提交后才可见）
COMMIT;
```

**预期观察**：B 第一次读 `1000.00`，A 提交后读 `900.00`。

**这个观察证明了什么**：**RC 的可见性规则是「只读已提交版本」**。它不看「有没有提交」而看「**是不是我自己的事务**」——同事务内的修改永远可见。RU 与 RC 的差别，就是「要不要过滤掉别人未提交的数据」。

### 步骤 5：RC 下的不可重复读

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00 WHERE id = 1;   -- 复位
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 第 1 次读：1000.00
```

**操作命令**（窗口 B）：

```sql
UPDATE account SET balance = 950.00 WHERE id = 1;
COMMIT;                                       -- B 提交
```

**操作命令**（窗口 A）：

```sql
SELECT balance FROM account WHERE id = 1;    -- 第 2 次读：950.00 ← 和第 1 次不一样！
COMMIT;
```

**预期观察**：**同一个事务内，两次相同的 SELECT 返回了不同的值。**

**这个观察证明了什么**：**不可重复读 = 同一个事务内两次读同一行结果不同**。RC 每次快照读都生成新的 read view，所以第二次读到了 B 的新提交。**RC 保证的是「不脏读」，不是「结果稳定」**。

### 步骤 6：RR 消除不可重复读

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00 WHERE id = 1;   -- 复位
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 第 1 次读：1000.00（此时 read view 已固定）
```

**操作命令**（窗口 B）：

```sql
UPDATE account SET balance = 950.00 WHERE id = 1;
COMMIT;
```

**操作命令**（窗口 A）：

```sql
SELECT balance FROM account WHERE id = 1;    -- 第 2 次读：仍是 1000.00
COMMIT;
```

**预期观察**：两次读都是 `1000.00`。

**这个观察证明了什么**：**RR 的 read view 在事务的第一次快照读时创建，之后整个事务复用它**。B 的提交发生在 read view 之后，因此对 A 不可见。**可重复读的实现机制就是「快照只建一次」，不是「加锁」**。

### 步骤 7：RR 下快照读 vs 当前读

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 900.00 WHERE id = 1;   -- 复位（自动提交）
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;           -- ① 快照读：900.00
```

**操作命令**（窗口 B）：

```sql
UPDATE account SET balance = 7777.00 WHERE id = 1;
COMMIT;
```

**操作命令**（窗口 A）：

```sql
SELECT balance FROM account WHERE id = 1;           -- ② 快照读：仍是 900.00
SELECT balance FROM account WHERE id = 1 FOR UPDATE;-- ③ 当前读：7777.00  ← 变了
COMMIT;
SELECT balance FROM account WHERE id = 1;           -- ④ 新事务的普通读：7777.00
```

**预期观察**：① `900.00`、② `900.00`、③ `7777.00`、④ `7777.00`。**同一个事务里，② 和 ③ 读到的是不同的值。**

**这个观察证明了什么**：**快照读（consistent read）读 undo 链上的历史版本，不加锁；当前读（locking read / `FOR UPDATE` / `FOR SHARE` / `UPDATE` / `DELETE`）读最新已提交版本并加锁**。面试官问「RR 下为什么 `SELECT` 和 `SELECT ... FOR UPDATE` 结果不一样」，答案就在这里。

### 步骤 8：当前读参与写入——事务永远看得见自己的修改

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 900.00, version = 0 WHERE id IN (1, 2);   -- 复位
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;           -- 快照读：900.00
SELECT balance FROM account WHERE id = 2;           -- 快照读：900.00（另一行）
```

**操作命令**（窗口 B）：

```sql
UPDATE account SET balance = 7777.00 WHERE id = 1;
COMMIT;
```

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = balance + 1 WHERE id = 1;   -- 当前读 + 写
-- 预期：Rows matched: 1  Changed: 1  （读到的是 7777，写成 7778）

SELECT balance FROM account WHERE id = 1;           -- 7778.00 ← 自己的修改可见
SELECT balance FROM account WHERE id = 2;           -- 900.00  ← 没改过的行仍是旧快照
COMMIT;
```

**预期观察**：`id=1` 变成 `7778.00`（= 7777 + 1，说明 `UPDATE` 读到的是**最新已提交值 7777**，不是快照里的 900）；`id=1` 自己的 SELECT 显示 `7778`；`id=2` 仍显示快照里的 `900`。

**这个观察证明了什么**：**两条规则同时成立**——(a) 写操作是当前读，永远基于最新已提交版本；(b) 事务**永远看得见自己改过的行**，但看不见别人在 read view 之后提交的行（`id=2` 就是对照组）。这解释了「为什么 `UPDATE` 的结果和之前 `SELECT` 对不上」这类经典困惑。

### 步骤 9：RR 下的幻读——快照读看不见新插入的行

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;                    -- 确保干净
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1;          -- 2 行
SELECT * FROM account WHERE id >= 1;
```

**操作命令**（窗口 B）：

```sql
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
COMMIT;
```

**操作命令**（窗口 A）：

```sql
SELECT COUNT(*) FROM account WHERE id >= 1;          -- 仍然是 2 行（快照读看不到 id=3）
SELECT * FROM account WHERE id >= 1;                 -- 2 行
COMMIT;
```

**预期观察**：A 在整个事务里**始终只看到 2 行**，B 插入的第 3 行对 A 的快照读完全不存在。

**这个观察证明了什么**：快照读的数据集在 read view 创建时就固定了，**新插入的行不会进入已有快照**——这就是「快照读不幻读」。

### 步骤 10：RR 下的幻读——当前读看得见幻影行（关键一步）

> 承接步骤 9：把 A 的事务重新开一遍，这次先做一次**当前读**。

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1;          -- 2 行
```

**操作命令**（窗口 B）：

```sql
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
COMMIT;
```

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = balance + 1 WHERE id >= 1;
-- 预期：Rows matched: 3  Changed: 3   ← 3 行！比快照里的 2 行多一个幻影行

SELECT COUNT(*) FROM account WHERE id >= 1;          -- 3 行（看见自己写过的 3 行）
COMMIT;
```

**预期观察**：`UPDATE ... WHERE id >= 1` **匹配了 3 行**，而 A 先前 `SELECT` 只看到 2 行。第 3 行（id=3）是 B 在 A 的快照之后插入的「幻影行」。

**这个观察证明了什么**：**「RR 解决了幻读」是错的**。RR 只保证了**快照读**不幻读；**当前读（`UPDATE`/`FOR UPDATE`）会读最新版本，自然会看见幻影行**。真正防住幻影行插入的是**锁**（下一步），不是 MVCC。

### 步骤 11：RR 下用 next-key lock 真正挡住幻影行

**操作命令**（窗口 B，先把等待时间调短）：

```sql
SET SESSION innodb_lock_wait_timeout = 5;
```

**操作命令**（窗口 A）：

```sql
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1 FOR UPDATE;   -- 当前读 + 范围 next-key 锁
```

**操作命令**（窗口 B）：

```sql
BEGIN;
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
-- 预期：阻塞，等待 A 释放锁
-- 5 秒后（因为上面设了 innodb_lock_wait_timeout = 5）：
-- ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction
ROLLBACK;    -- 1205 只回滚了那条语句，事务本身还在，必须手动收尾
```

**操作命令**（窗口 C，观察锁）：

```sql
SELECT trx_id, trx_state, trx_wait_started, trx_requested_lock_id, trx_query
FROM information_schema.INNODB_TRX;

SELECT OBJECT_SCHEMA, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'account';
```

**操作命令**（窗口 A）：

```sql
COMMIT;    -- 释放 next-key 锁
```

**操作命令**（窗口 B）：

```sql
BEGIN;
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);  -- 这次不阻塞了
COMMIT;
```

**预期观察**：
- B 的 INSERT 被阻塞，最终报 `ERROR 1205 Lock wait timeout exceeded`。
- C 在 `data_locks` 里能看到 `LOCK_TYPE = RECORD`、`LOCK_MODE = 'X,REC_NOT_GAP'`（对已存在的行）与**范围边界的 next-key 锁**（同样是 `LOCK_TYPE = RECORD` + `LOCK_MODE = 'X'`，`LOCK_DATA` 指向区间边界；**最后一个区间的 next-key 锁会落到 `supremum pseudo-record`**）。**注意：间隙锁与插入意向锁的 `LOCK_TYPE` 也都是 `RECORD`，只能靠 `LOCK_MODE` 区分**（`X,GAP` / `X,INSERT_INTENTION`）。
- A 提交后，B 的 INSERT 立刻成功。

**这个观察证明了什么**：**RR 下阻止「幻影行插入」靠的是 next-key 锁（记录锁 + 间隙锁），不是 MVCC**。这也解释了为什么范围 `FOR UPDATE` 会严重降低并发——它锁住了整个区间。

### 步骤 12：观察者视角——全局事务视图

**操作命令**（窗口 C，在 A/B 都开着事务时执行）：

```sql
SELECT * FROM information_schema.INNODB_TRX\G

SELECT * FROM performance_schema.events_transactions_current\G

SHOW ENGINE INNODB STATUS\G
```

**预期观察**：
- `INNODB_TRX` 能看到每个活跃事务的 `trx_id`、`trx_state`（`RUNNING` / `LOCK WAIT`）、`trx_started`、`trx_mysql_thread_id`、`trx_isolation_level`。
- `events_transactions_current` 里能看到每个连接当前事务的 `TRX_STATE`、`TRX_AUTOCOMMIT`、`TRX_ISOLATION_LEVEL`。
- `SHOW ENGINE INNODB STATUS` 的 **TRANSACTIONS** 段列出活跃事务的 `TRX ID`、`UNDO RECORD`、`TRANSACTION STATE`；LOG 段还能看到 `History list length`（未 purge 的 undo 版本数）。

> 版本提示：MySQL 8.0.28 起 `performance_schema` 事务表拆成了 `STATE`（事务整体状态）与 `TRX_STATE`（事务内状态）两组列，不同小版本列名略有差异——**用 `SELECT * ... \G` 观察，别硬记列名**。

**这个观察证明了什么**：**read view 的字段（`m_up_limit_id` / `m_low_limit_id` / `m_creator_trx_id` / `m_ids`）在 MySQL 8.0 里没有直接的 SQL 接口**。你只能通过「行为」反推它——这正是步骤 5/6/9 的意义：**用可观察的现象倒推内部机制**，这才是真的懂了。

### 步骤 13：跨实例交叉验证（可选，需要从库已配好）

**前置**：

```bash
bash scripts/setup-mysql-replica.sh
```

**操作命令**：

```bash
# 主库
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SELECT * FROM account;"
# 从库（只读）
mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "SELECT * FROM account;"
```

**预期观察**：主库上未提交的值，从库**永远看不到**；主库提交后，从库经过复制延迟（通常毫秒级）也能看到。

**这个观察证明了什么**：**隔离级别是「单个实例内部」的并发控制机制；跨实例靠的是复制协议**，两者解决的是不同问题（实例内并发 vs 数据分发）。`super_read_only` 只保护从库不被误写，不提供任何隔离保证。

### 步骤 14：把四种隔离级别串成一张表

**操作命令**（在 A/B 窗口各做一遍下表的三行，记录实际读到的值）：

| 场景 | RU | RC | RR |
|---|---|---|---|
| 读未提交的值 | 读到 | 读不到 | 读不到 |
| 同一事务内两次读值不同 | 会 | 会 | 不会 |
| 快照读看不见后插入的行 | 会 | 会 | 不会 |
| 当前读看得见后插入的行 | 会 | 会 | 会 |
| 当前读被 next-key lock 阻塞 | — | 不会被间隙锁挡 | 会被挡 |

**预期观察**：表格与你的实测一致（每一格都亲手填过）。

**这个观察证明了什么**：**隔离级别不是「一个高低档位」，而是四组独立开关**。最容易被面试官追问的点是最后两行：**快照读不幻读、当前读会幻读、next-key lock 才真正挡住插入**。

---

## 四、结论（自己填，别抄我的）

| 观察到的现象 | 我原本以为 | 实际结论 | 是否推翻了我的认知 |
|---|---|---|---|
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |

---

## 五、延伸追问

1. MySQL 的 read view 有 4 个字段（`m_ids`、`m_low_limit_id`、`m_up_limit_id`、`m_creator_trx_id`）。**分别**用步骤 5、6、8 的实验反推其中一个字段的作用。
2. 为什么 `SELECT ... FOR UPDATE` 在 RR 下必须读「最新已提交版本」而不能读快照版本？如果它读快照版本，会产生什么业务 bug？
3. 步骤 10 里 `UPDATE ... WHERE id >= 1` 匹配了 3 行，但 A 之前的 `SELECT` 只看到 2 行。在**同一张表**上，如果 A 先执行 `SELECT ... FOR UPDATE` 再让 B 插入，结果会不同吗？为什么？
4. RC 下为什么不会「不可重复读」地影响 `SELECT COUNT(*)` 的结果？RC 下 `COUNT(*)` 算的是什么？
5. 业务系统里 `UPDATE account SET balance = balance - 100 WHERE id = 1` 这种扣减，如果隔离级别是 RC，并发下会少扣还是多扣？加锁语句（`FOR UPDATE`）放在哪个位置才能既防超扣又不降低吞吐？
6. 如果把隔离级别改成 `SERIALIZABLE`，步骤 5、9、10 的现象分别会变成什么样？会引入什么新问题（提示：锁的范围）？
7. 步骤 11 中 B 的 INSERT 超时失败后，A 提交了，B 重试插入成功。**如果 B 没有重试**，业务上会丢失什么？生产代码里应该怎么写这个重试逻辑？
8. `SET SESSION TRANSACTION ISOLATION LEVEL` 和 `SET GLOBAL transaction_isolation` 的区别是什么？为什么在共享环境里应该用前者？
9. MySQL 8.0 有没有 `NOWAIT` / `SKIP LOCKED`？它们能解决步骤 11 里的什么问题？用在什么业务场景下？

---

## 六、清理

> 本实验改过 `account` 表的数据、可能留下测试行 `id=3`、以及各窗口的会话隔离级别。

```sql
-- 1) 三个窗口各执行一次，确保没有悬挂事务（窗口 A/B/C 都要跑）
SELECT trx_id, trx_state, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX;
-- 若还有自己的活跃事务：
ROLLBACK;

-- 2) 各窗口恢复默认隔离级别与锁等待超时（会话级，关闭连接也会失效，但显式恢复更保险）
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION innodb_lock_wait_timeout = DEFAULT;

-- 3) 删除实验插入的测试行
DELETE FROM account WHERE id = 3;

-- 4) 复位 account 表到初始状态
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);

-- 5) 校验：应与实验开始时完全一致（2 行，1000.00，version 0）
SELECT * FROM account ORDER BY id;
```

```bash
# 6) 确认没有遗留的活跃事务（窗口 C）
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SELECT COUNT(*) AS active_trx FROM information_schema.INNODB_TRX;"
```

**清理完成的判据**：`account` 表只剩 id=1、2 两行，`balance=1000.00`，`version=0`；`INNODB_TRX` 查不到本实验留下的事务。
