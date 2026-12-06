# Lab 03：锁、间隙锁与死锁

## 一、这个实验要证明什么

1. **行锁是「互相等」而不是「互相不让」**：A 持锁、B 等待，B 会一直等到 A 提交/回滚或超时。
2. **间隙锁锁的是「区间」，不是「不存在的那一行」**：RR 下 `WHERE id BETWEEN 5 AND 8 FOR UPDATE` 会把区间整段锁住，区间内的 INSERT 被阻塞。**关键细节：最后一个区间的 next-key 锁会一路覆盖到 supremum，所以「区间外」的 id 同样会被挡住**（本实验 9.2 实测的锁集合就是这样）。
3. **间隙锁是否生效与隔离级别强相关**：RC 下基本不产生间隙锁，同样的语句不会挡住插入。
4. **死锁是「环形等待」**：两个事务以相反顺序争抢两行资源，必然形成环；InnoDB 检测到环后**主动回滚其中一个事务**（报 1213），而不是让双方无限等待。
5. **观察现场比背概念重要**：`INNODB_TRX`、`performance_schema.data_locks`、`data_lock_waits`、`SHOW ENGINE INNODB STATUS` 四件套能把「锁」从概念变成可观测对象。

> **共享环境注意**：本实验会写 `stock` 表（回滚即可），并可能临时改 `innodb_deadlock_detect`（**全局变量**，用完必须改回）。间隙锁会阻塞别的连接插入 `stock`，做完立刻做第 6 节的清理。

---

## 二、前置条件

### 2.1 环境与窗口

本实验**必须同时有 3 个互相独立的连接**。同一个窗口里反复执行命令**不算**——那还是同一条连接，
`BEGIN` 之后前一个事务还在，锁也会互相干扰，最典型的翻车是「以为在等锁，其实是自己的事务在等自己」。

**开三个窗口**（Windows）：

```powershell
# 方式一：开 3 个独立的 PowerShell 窗口（推荐，标签最清楚）
#   方式二：Windows Terminal 里按 Ctrl+Shift+T 开 3 个标签页
#   方式三：如果你用 Navicat / DBeaver，直接开 3 个查询连接标签页

# 每个窗口里都执行这一条（MySQL 客户端路径按你本机实际的改）
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

**确认确实是 3 个独立连接**（每个窗口各跑一次）：

```sql
SELECT CONNECTION_ID(), NOW();
```

三个窗口必须返回**三个不同的 `CONNECTION_ID`**。如果有两个一样，说明你复制命令时没换窗口。

| 窗口 | 角色 |
|---|---|
| **A** | 持锁方（先拿到锁的那个） |
| **B** | 等待方（被阻塞的那个） |
| **C** | 观察者（看 `INNODB_TRX` / `data_locks` / `data_lock_waits`） |

> ⚠️ **Windows 下别把参数写紧凑**：`mysql -h 127.0.0.1` 会被 PowerShell 在第一个小数点处拆断，
> 报 `ERROR 2005: Unknown MySQL server host '127'`。`-h` `-P` `-u` 与值之间**必须有空格**。
> 密码写 `'-proot123456'`（**单层**单引号），三引号写法在 PowerShell 下会静默多传一对单引号导致 `Access denied`。

### 2.2 基线数据与参数

**窗口 A**：

```sql
SELECT * FROM stock ORDER BY id;

SHOW VARIABLES LIKE 'innodb_lock_wait_timeout';
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
SHOW VARIABLES LIKE 'transaction_isolation';

SELECT VERSION();
```

**预期观察**：
- `stock` 三行：`(1,'商品A',100)`、`(2,'商品B',100)`、`(3,'商品C',100)`。
- `innodb_lock_wait_timeout = 10`（秒）——**本机实例在 `scripts/local/mysql-master.cnf` 里显式设成 10**；官方内建默认是 50。
- `innodb_deadlock_detect = ON`（有死锁检测）。
- `transaction_isolation = REPEATABLE-READ`。

### 2.3 版本适配提醒（MySQL 8.0）

- `information_schema.INNODB_LOCKS` / `INNODB_LOCK_WAITS` 在 **8.0 已被移除**，改用：
  - `performance_schema.data_locks`（谁持有什么锁、什么类型、GRANTED 还是 WAITING）
  - `performance_schema.data_lock_waits`（谁在等谁）
- `SHOW OPEN TABLES WHERE In_use` 是 5.7 的老办法，8.0 里看不到锁类型，只能看「表是否被用」。
- `performance_schema` 需要开启（compose 里已有 `--performance-schema=ON`）。若 `data_locks` 查不到任何行，先确认：
  ```sql
  SELECT * FROM performance_schema.setup_instruments WHERE NAME LIKE 'wait/lock/innodb%';
  ```

---

## 三、步骤

### 步骤 1：制造一次行锁等待

**操作命令**（窗口 A）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- 拿到 id=1 的 X 记录锁
SELECT * FROM stock WHERE id = 1;
```

**操作命令**（窗口 B）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- 阻塞！一直等
```

**操作命令**（窗口 C，观察者）：

```sql
SELECT trx_id, trx_state, trx_started, trx_wait_started,
       trx_requested_lock_id, trx_mysql_thread_id, trx_query
FROM information_schema.INNODB_TRX;

SELECT ENGINE_TRANSACTION_ID, THREAD_ID, OBJECT_SCHEMA, OBJECT_NAME, INDEX_NAME,
       LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'stock';

SELECT REQUESTING_ENGINE_TRANSACTION_ID, REQUESTING_ENGINE_LOCK_ID,
       BLOCKING_ENGINE_TRANSACTION_ID, BLOCKING_ENGINE_LOCK_ID,
       REQUESTING_THREAD_ID, BLOCKING_THREAD_ID
FROM performance_schema.data_lock_waits;
```

**预期观察**：
- `INNODB_TRX` 里出现两条事务：A 的 `trx_state = RUNNING`，B 的 `trx_state = LOCK WAIT` 且 `trx_wait_started` 有值。
- `data_locks` 里 `stock` 主键记录 `id=1` 有两条：一条 `LOCK_STATUS = GRANTED`（A，持 `X,REC_NOT_GAP`），一条 `LOCK_STATUS = WAITING`（B）。
- `data_lock_waits` 里能连出「B 在等 A」这一条边。

**这个观察证明了什么**：**行锁不是互斥后立刻失败，而是「排队等」**。这就是为什么生产上会出现「锁等待堆积」——不是死锁，只是等待队列越来越长。`LOCK_TYPE=RECORD` + `LOCK_MODE` 里的 `REC_NOT_GAP` 表示「只锁了这条已存在的记录，没有锁间隙」。

### 步骤 2：释放锁后，等待方立刻继续

**操作命令**（窗口 A）：

```sql
COMMIT;    -- 或 ROLLBACK
```

**操作命令**（窗口 B）：

```sql
-- 上一条 UPDATE 返回了 affected rows
SELECT * FROM stock WHERE id = 1;
COMMIT;
```

**预期观察**：B 的 UPDATE 在 A 提交的那一刻返回，B 拿到锁继续执行。

**这个观察证明了什么**：**锁的持有时间 = 事务的持续时间**。这就是「事务要短」的物理原因：不是道德问题，是等待时间问题。

### 步骤 3：锁等待超时（1205）——把等待变成失败

**操作命令**（窗口 B）：

```sql
SET SESSION innodb_lock_wait_timeout = 3;    -- 缩短到 3 秒
```

**操作命令**（窗口 A）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
```

**操作命令**（窗口 B）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
-- 预期：约 3 秒后报错
-- ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction
```

**操作命令**（窗口 A）：

```sql
COMMIT;
```

**预期观察**：B 在约 3 秒后拿到 `ERROR 1205`；**B 的事务并没有自动回滚**（除非你手动 `ROLLBACK`），只是那一条语句失败。这和 1213（死锁）的行为不同——**1213 会回滚整个事务，1205 只回滚语句**。

**这个观察证明了什么**：**超时是「活锁」的保护机制**——宁可让一个事务失败，也不能让所有事务无限排队。应用层必须把 1205 当作「可重试错误」处理，否则用户会看到「转圈超时」。

### 步骤 4：间隙锁——锁住「不存在的那一行」

> ⚠️ **前置检查**：本步骤开始前，**窗口 A 和 B 必须都没有未提交的事务**。
> 步骤 2 的 `COMMIT`、步骤 3 的 `COMMIT` 是本步骤唯一的解锁动作——
> 如果你跳过了步骤 2 或 3，A 手上还攥着 id=1 的 X 锁，
> B 在本步骤里的 `INSERT` 就会被**上一步遗留的锁**挡住，而不是被间隙锁挡住，
> 两种原因的现象几乎一样（都阻塞），但要证明的东西完全不同。
> 自检：在窗口 A 和 B 各跑一次 `SELECT * FROM information_schema.INNODB_TRX;`，
> **应该查不到任何行**；有行就先 `ROLLBACK`。

**操作命令**（窗口 A）：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;   -- 这段区间整段被锁
```

**操作命令**（窗口 B，先试 id=4——**你以为它在区间外，应该安全**）：

```sql
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (4, '商品E', 50);  -- id=4 看起来在区间外
-- 预期：阻塞（反直觉点！见下方预期观察）
```

**操作命令**（窗口 C，观察锁集合）：

```sql
SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'stock';
```

**操作命令**（窗口 A，释放）：

```sql
COMMIT;    -- 释放
```

**操作命令**（窗口 B，插入完成）：

```sql
-- 这次不阻塞了
COMMIT;
```

**操作命令**（窗口 A，重新加锁，为第二次尝试做准备）：

```sql
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;
-- 预期：此时 id=4 已经插进来了，这次锁住的是 (4,+∞]（LOCK_DATA 仍是 supremum pseudo-record）
```

**操作命令**（窗口 B，再试区间内的 id=6）：

```sql
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (6, '商品F', 50);  -- id=6 落在被锁的间隙里
-- 预期：同样阻塞
```

**操作命令**（窗口 A，再释放一次）：

```sql
COMMIT;
```

**操作命令**（窗口 B，收尾）：

```sql
COMMIT;
```

**预期观察**：
- `id=4` 的 INSERT **也被阻塞**；`id=6` 同样被阻塞。**「区间外就不受影响」是错的**——最后一个区间的 next-key 锁覆盖到了最大键之上的整个间隙。
- `data_locks` 里 `stock` 上只有**两条已授予（GRANTED）的锁**：一条 `LOCK_TYPE = TABLE` / `LOCK_MODE = IX`（表级意向锁），一条 `LOCK_TYPE = RECORD` / `LOCK_MODE = X`（next-key，**不带** `REC_NOT_GAP`）、`LOCK_DATA = 'supremum pseudo-record'`。
- 窗口 B 的等待锁表现为 `LOCK_TYPE = RECORD`、`LOCK_MODE = 'X,INSERT_INTENTION'`、`LOCK_STATUS = WAITING`——**插入意向锁的 `LOCK_TYPE` 仍然是 `RECORD`**。
- 第二次加锁时（`id=4` 已经插入后），`LOCK_DATA` 仍然是 `supremum pseudo-record`，但**被锁的间隙从 (3,+∞] 变成了 (4,+∞]**——范围锁的边界永远贴着「当前最大键之上」。

> **这条结论的证据强度**：「锁集合 = 一条 TABLE IX + 一条 RECORD X（`supremum pseudo-record`）」是 9.2 实测；「因此 id=4 的 INSERT 也会被挡住」是**依据锁集合实测 + 官方间隙锁定义推导**的结论（官方手册：最后一个区间的 next-key 锁会锁住最大索引值之上的间隙与 supremum 记录），**没有做写操作实测**。请你在本机实跑一次确认；若你的环境里 id=4 插入成功，请检查 `stock` 表是否已存在 id>3 的行，并把差异记进结论表。

**这个观察证明了什么**：**间隙锁锁的是「区间」而不是「某一行」**。`id=6` 这行**根本不存在**，但没有它能插进去——因为插进去会破坏 A 依赖的「区间内无新行」这个假设。这正是 RR 下防止幻读的第二道防线（第一道是 MVCC 快照）。**更进一步：next-key 锁在最后一个区间上会一路延伸到 supremum**，所以 `BETWEEN 5 AND 8` 实际锁住的是 **(3, +∞]**——从表里的最大 id=3 往上，全被封住了。想缩小影响面，就得改用**唯一键等值**（`= id`），而不是范围条件。

### 步骤 5：RC 下同样的语句不挡插入——间隙锁与隔离级别的关系

**操作命令**（窗口 A）：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;
```

**操作命令**（窗口 B）：

```sql
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (6, '商品F', 50);
-- 预期：立刻成功，不被阻塞（RC 下基本不产生间隙锁）
COMMIT;
```

**操作命令**（窗口 A）：

```sql
COMMIT;
```

**预期观察**：同样的语句，RC 下 INSERT **没有被阻塞**。

**这个观察证明了什么**：**间隙锁是 RR 的产物**，因为只有 RR 需要「区间内不能有新行」来保证可重复读。RC 的语义是「每次读都看最新」，天然允许区间内出现新行，所以不需要间隙锁。**锁的范围不是由 SQL 语句决定的，是由隔离级别决定的**。

### 步骤 6：造一个真实死锁——反序争抢两行

**操作命令**（窗口 A）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- A 持有 id=1
```

**操作命令**（窗口 B）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;   -- B 持有 id=2
```

**操作命令**（窗口 A）：

```sql
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;   -- A 要 id=2 → 等待 B
-- 此刻 A 阻塞在窗口里
```

**操作命令**（窗口 B）：

```sql
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- B 要 id=1 → 形成环 → 死锁！
-- 预期（其中一个窗口）：
-- ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction
```

**预期观察**：A、B 中**恰好一个**报错 1213；另一个的 UPDATE 立刻成功。

**这个观察证明了什么**：**死锁 = 环形等待**。A 等 B 持有的 id=2，B 等 A 持有的 id=1，环闭上了。InnoDB 有死锁检测（`innodb_deadlock_detect=ON`），检测到环后**主动挑一个「受害者」回滚**，让另一个能继续。**死锁不是「双方都卡死」，而是「主动牺牲一个」**。

### 步骤 7：定位死锁现场——`SHOW ENGINE INNODB STATUS`

**操作命令**（窗口 C，死锁发生后立刻执行）：

```sql
SHOW ENGINE INNODB STATUS\G
```

**预期观察**：输出里出现 `LATEST DETECTED DEADLOCK` 段落，包含：
- `*** (1) TRANSACTION:` / `*** (2) TRANSACTION:` 两段；
- 明确标出 **`WE ROLL BACK TRANSACTION (2)`**（哪个事务是受害者）；
- 每段里的 `*** (1) HOLDS THE LOCK(S) OF ...` / `*** (1) WAITING FOR ...`；
- `RECORD LOCKS` / `LOCK WAIT` 小节里具体是哪张表哪一行；
- **两个事务各自的原始 SQL 语句**（就是那两条 `UPDATE stock ...`）。

**这个观察证明了什么**：**死锁是可以被完整还原的**。 InnoDB 把「谁持有什么、谁在等什么、双方各自的 SQL」都记录了下来。生产上抓死锁，第一件事就是 `SHOW ENGINE INNODB STATUS\G`（只保留最近一次）。**注意：该段落会被下一次死锁覆盖，所以要第一时间抓。**

### 步骤 8：确认谁被回滚了

**操作命令**（窗口 A 和 B 各执行一次，报错的那个窗口）：

```sql
ROLLBACK;
SELECT * FROM stock WHERE id IN (1, 2) ORDER BY id;
```

**操作命令**（窗口 C）：

```sql
SELECT * FROM information_schema.INNODB_TRX\G
```

**预期观察**：
- 被回滚的事务在 `INNODB_TRX` 里**消失**（整事务回滚），幸存者还在直到提交。
- `stock` 的 `quantity` 最终只体现了**幸存者**的改动。

**这个观察证明了什么**：**1213 = 整个事务回滚**（不是只回滚那条语句）。这和 1205（只回滚语句、事务还活着）形成了鲜明对比——**面试时如果说错这一点，很容易被追问翻车**。

### 步骤 9：把死锁「挂住」，观察完整的等待环

> 目的：死锁在检测到的那一瞬间就解开了，窗口 C 往往来不及查。关掉死锁检测，让等待「冻住」，就能看清等待图。

**操作命令**（窗口 C，注意这是全局变量，影响整个实例）：

```sql
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
SET GLOBAL innodb_deadlock_detect = OFF;
```

**操作命令**（窗口 A）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
```

**操作命令**（窗口 B）：

```sql
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;
```

**操作命令**（窗口 A）：

```sql
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;   -- 等待 B
```

**操作命令**（窗口 B）：

```sql
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- 等待 A → 成环，但不再被检测
```

**操作命令**（窗口 C，观察者）：

```sql
SELECT REQUESTING_ENGINE_TRANSACTION_ID, BLOCKING_ENGINE_TRANSACTION_ID,
       REQUESTING_THREAD_ID, BLOCKING_THREAD_ID
FROM performance_schema.data_lock_waits;

SELECT ENGINE_TRANSACTION_ID, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'stock';

SELECT trx_id, trx_state, trx_wait_started, trx_query
FROM information_schema.INNODB_TRX;
```

**预期观察**：`data_lock_waits` 里能同时看到**两条方向相反的等待边**（A 等 B、B 等 A）——这就是环。`INNODB_TRX` 里两个事务都是 `LOCK WAIT`。

**操作命令**（窗口 A 和 B）：

```sql
ROLLBACK;
```

**操作命令**（窗口 C，**立刻恢复**）：

```sql
SET GLOBAL innodb_deadlock_detect = ON;
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
```

**这个观察证明了什么**：**死锁检测是在「有人喊疼」的时候才生效的**。关掉它，死锁不会消失，只是从「快速失败」变成「慢慢超时」（两个窗口最终会各拿一个 1205）。**这是排障时非常实用的一招：关掉检测，你才能在 `data_lock_waits` 里看清完整的事务等待图。**

### 步骤 10：锁类型速查——把 `data_locks` 读明白

**操作命令**（窗口 C，在任何等待发生时执行）：

```sql
SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
ORDER BY OBJECT_NAME, LOCK_DATA;
```

**预期观察 / 速查表**：

> ⚠️ **`LOCK_TYPE` 的合法取值只有 `RECORD / TABLE / PAGES / TABLESPACE / FILE`——没有 `GAP`，也没有 `INSERT_INTENTION`。**
> 间隙锁与插入意向锁在 `data_locks` 里**都表现为 `LOCK_TYPE = RECORD`**，要靠 **`LOCK_MODE`** 区分锁的种类：
> `X,REC_NOT_GAP` = 纯记录锁｜`X` = next-key 锁（记录 + 前面的间隙）｜`X,GAP` = 纯间隙锁｜`X,INSERT_INTENTION` = 插入意向锁。

| `LOCK_TYPE` | `LOCK_MODE` | 含义 | 典型场景 |
|---|---|---|---|
| `RECORD` | `X,REC_NOT_GAP` | 纯记录锁（只锁这一行，不含前后间隙） | `UPDATE ... WHERE id=1` |
| `RECORD` | `X` | next-key 锁（记录 + 前面的间隙） | RR 下范围 `FOR UPDATE` |
| `RECORD` | `X,GAP` | 纯间隙锁（只锁间隙，不含记录本身） | RR 下锁定不存在的行 |
| `RECORD` | `X,INSERT_INTENTION` | 插入意向锁 | INSERT 等待 next-key 锁时 |
| `TABLE` | `X` / `IX` | 表级锁 / 表级意向锁 | 未走索引的 UPDATE |

**这个观察证明了什么**：**锁是有层次的**——意向锁 → 表锁 → 记录锁 / 间隙锁 / next-key 锁。「未走索引的 UPDATE 会锁全表」这条老经验，在 `data_locks` 里就是一条 `TABLE` 锁记录。**而「间隙锁在 `LOCK_TYPE` 里有个独立取值」是常见误记**——它和普通记录锁长得一样，只能靠 `LOCK_MODE` 分辨。

### 步骤 11：整理「如何避免死锁」的可操作结论

用前面 9 个步骤的实测结果，逐条对照验证：

| 手段 | 原理 | 本实验里怎么验证 |
|---|---|---|
| **统一加锁顺序** | 消除「环形等待」 | 步骤 6 里把 A 的 `id=1 → id=2` 改成和 B 一样的 `id=1 → id=2`，死锁消失（B 会一直等到 A 提交，而不是报 1213） |
| **缩短事务** | 缩短持锁时间 = 缩短等待 | 步骤 1/2：A 立刻 `COMMIT`，B 几乎无感 |
| **让 WHERE 命中索引** | 缩小加锁范围，避免全表锁 | 步骤 10 的 `TABLE` 锁 vs `RECORD` 锁对比 |
| **用唯一键等值，不用范围** | 避免间隙锁 | 步骤 4（`BETWEEN`）vs 步骤 1（`= id`） |
| **大批量拆小批** | 缩小锁集合，减冲突面 | 把一次 `WHERE id BETWEEN 1 AND 1000 FOR UPDATE` 拆成 10 次 100 行 |
| **捕获 1213/1205 并重试** | 死锁不可避免时靠重试收敛 | 步骤 6/3 的错误码 |
| **必要时用 `NOWAIT` / `SKIP LOCKED`** | 不等待 / 跳过已锁行 | `SELECT ... FOR UPDATE NOWAIT`、`SELECT ... FOR UPDATE SKIP LOCKED`（MySQL 8.0 支持） |

**预期观察**：按「统一加锁顺序」重做步骤 6，两个窗口都不再报 1213。

**这个观察证明了什么**：**死锁是可以设计出来的，也可以设计掉的**。业务代码里只要保证「多资源访问的顺序全局一致」，环形等待就不可能形成——这是**唯一从根上消除死锁的手段**，其余都是缓解措施。

### 步骤 12：可选扩展——`NOWAIT` 与 `SKIP LOCKED`

**操作命令**（窗口 A 先持锁，窗口 B 再试）：

```sql
-- 窗口 A
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- 窗口 B
BEGIN;
SELECT * FROM stock WHERE id = 1 FOR UPDATE NOWAIT;
-- 预期：立即报错
-- ERROR 3572 (HY000): Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.

-- 窗口 B：跳过被锁的行
SELECT id, quantity FROM stock WHERE id IN (1, 2, 3) FOR UPDATE SKIP LOCKED;
-- 预期：只返回 id=2、id=3，跳过被锁的 id=1
ROLLBACK;
```

**操作命令**（窗口 A）：

```sql
COMMIT;
```

**预期观察**：`NOWAIT` 不等待直接失败；`SKIP LOCKED` 跳过被锁行返回其余行。

**这个观察证明了什么**：**「等锁」不是唯一的取数方式**。`SKIP LOCKED` 是「任务队列」类场景（多个消费者抢同一批任务）的标准解法——抢不到就换下一条，而不是排队死等。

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

1. 步骤 4 里，为什么 `id=4` 和 `id=6` **都**插不进去？用 B+ 树的「记录 + 间隙」结构画一下 `id BETWEEN 5 AND 8 FOR UPDATE` 到底锁住了哪些位置，为什么 `LOCK_DATA` 指向的是 `supremum pseudo-record` 而不是某个具体 id。
2. 为什么 `innodb_deadlock_detect = OFF` 之后死锁不会「永远卡住」？最终是靠什么机制解锁的？
3. InnoDB 是怎么判断「该牺牲哪个事务」的？如果被牺牲的事务里有 10 万条业务操作回滚代价很大，有什么手段可以降低这个风险？
4. 为什么 `SELECT ... FOR UPDATE` 加了索引之后锁的范围会变小？加索引前后 `data_locks` 里的锁记录数量分别是什么样？
5. 1213 和 1205 的回滚粒度分别是什么？为什么这个区别对应用层重试逻辑很重要？
6. 锁等待链很长（`data_lock_waits` 里排队几十个）时，除了调大 `innodb_lock_wait_timeout`，你还能从哪些维度下手？
7. 如果业务里必须「先按 A 表的结果去锁 B 表」，怎么设计才能避免死锁？
8. MySQL 的 `SKIP LOCKED` 和 Redis 的分布式锁 / 消息队列的「抢占式消费」在思路上有什么共同点？各自的代价是什么？

---

## 六、清理

> 本实验写入了 `stock` 表、插入过测试行、可能改了全局变量 `innodb_deadlock_detect`、各窗口改了会话参数。**逐项恢复。**

```sql
-- 1) 三个窗口各执行一次：确认没有悬挂事务（有就 ROLLBACK）
SELECT trx_id, trx_state, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX;
-- ROLLBACK;

-- 2) 恢复全局死锁检测（窗口 C）—— 步骤 9 改过
SET GLOBAL innodb_deadlock_detect = ON;
SHOW VARIABLES LIKE 'innodb_deadlock_detect';

-- 3) 各窗口恢复会话参数
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION innodb_lock_wait_timeout = DEFAULT;

-- 4) 删除实验插入的测试行（步骤 4/5 插入的 id=4、id=6）
DELETE FROM stock WHERE id IN (4, 6);

-- 5) 复位被扣减的库存
UPDATE stock SET quantity = 100 WHERE id IN (1, 2, 3);

-- 6) 校验：应与实验开始时完全一致
SELECT * FROM stock ORDER BY id;
```

```bash
# 7) 确认没有残留的等待与活跃事务
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SELECT COUNT(*) AS active_trx FROM information_schema.INNODB_TRX; SELECT COUNT(*) AS pending_waits FROM performance_schema.data_lock_waits;"
```

**清理完成的判据**：`stock` 只有 id=1、2、3 三行且 `quantity` 全为 100；`innodb_deadlock_detect` 为 `ON`；`active_trx = 0`；`pending_waits = 0`。
