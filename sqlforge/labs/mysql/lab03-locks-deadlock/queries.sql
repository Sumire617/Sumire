-- ============================================================================
-- Lab 03 · 锁、间隙锁与死锁
-- 库：dblab    服务端：MySQL 9.2（本机实例）；Docker 版为 8.0
--
-- ⚠️ 本文件含多窗口交替执行的片段，**不要整文件一键执行**。
--    按「步骤 N」复制对应窗口的片段手动执行（窗口 A / B / C 是三个独立连接）。
--    结尾的「清理段」可以整段执行。
--
-- ⚠️ 步骤 9 会临时修改全局变量 innodb_deadlock_detect，清理段里必须改回 ON。
-- ============================================================================

USE dblab;

-- ===== 步骤 0：基线（窗口 A） =====
SELECT * FROM stock ORDER BY id;
SHOW VARIABLES LIKE 'innodb_lock_wait_timeout';
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
SHOW VARIABLES LIKE 'transaction_isolation';
SELECT VERSION();

-- MySQL 8.0 里 INNODB_LOCKS / INNODB_LOCK_WAITS 已移除，改用 performance_schema
SELECT * FROM performance_schema.setup_instruments WHERE NAME LIKE 'wait/lock/innodb%';

-- ===== 步骤 1：制造一次行锁等待 =====

-- [窗口 A] 拿到 id=1 的 X 记录锁
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
SELECT * FROM stock WHERE id = 1;

-- [窗口 B] 阻塞
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 C] 观察者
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

-- ===== 步骤 2：释放锁，等待方继续 =====

-- [窗口 A]
COMMIT;

-- [窗口 B]
SELECT * FROM stock WHERE id = 1;
COMMIT;

-- ===== 步骤 3：锁等待超时 1205 =====

-- [窗口 B] 缩短等待时间
SET SESSION innodb_lock_wait_timeout = 3;

-- [窗口 A]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 B] 约 3 秒后 ERROR 1205 Lock wait timeout exceeded
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
ROLLBACK;   -- 1205 只回滚语句，事务本身还在，记得手动收尾

-- [窗口 A]
COMMIT;

-- ===== 步骤 4：间隙锁（RR）——锁住不存在的行 =====

-- [窗口 A]
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;

-- [窗口 B] id=4 看起来在区间外 —— 预期同样被阻塞：
--         最后一个区间的 next-key 锁覆盖到 supremum，锁住 (3, +∞]
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (4, '商品E', 50);

-- [窗口 C] 看锁集合：预期只有 TABLE IX + 一条 RECORD X（LOCK_DATA='supremum pseudo-record'）；
--           等待方的插入意向锁表现为 LOCK_TYPE=RECORD + LOCK_MODE='X,INSERT_INTENTION'
SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'stock';

-- [窗口 A] 释放
COMMIT;

-- [窗口 B] 这次不阻塞了
COMMIT;

-- [窗口 A] 重新加锁（id=4 已经插进来了，这次锁住的是 (4,+∞]）
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;

-- [窗口 B] 区间内的 id=6：预期同样被阻塞
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (6, '商品F', 50);

-- [窗口 A] 再释放一次
COMMIT;

-- [窗口 B] 收尾
COMMIT;

-- ===== 步骤 5：RC 下同样的语句不挡插入 =====

-- [窗口 A]
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT * FROM stock WHERE id BETWEEN 5 AND 8 FOR UPDATE;

-- [窗口 B] 预期：立刻成功
BEGIN;
INSERT INTO stock (id, name, quantity) VALUES (6, '商品F', 50);
COMMIT;

-- [窗口 A]
COMMIT;

-- ===== 步骤 6：真实死锁——反序争抢两行 =====

-- [窗口 A]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 B]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;

-- [窗口 A] 等 B 的 id=2
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;

-- [窗口 B] 等 A 的 id=1 → 成环 → 其中一方 ERROR 1213 Deadlock found
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- ===== 步骤 7：定位死锁现场 =====

-- [窗口 C] 死锁发生后立刻执行（该段落会被下一次死锁覆盖）
SHOW ENGINE INNODB STATUS\G

-- ===== 步骤 8：确认谁被回滚了 =====

-- [窗口 A / B] 报错的那个窗口
ROLLBACK;
SELECT * FROM stock WHERE id IN (1, 2) ORDER BY id;
-- 幸存的那个窗口
COMMIT;

-- [窗口 C]
SELECT * FROM information_schema.INNODB_TRX\G

-- ===== 步骤 9：关掉死锁检测，观察完整等待环（可选进阶） =====

-- [窗口 C] 全局变量，用完必须恢复
SHOW VARIABLES LIKE 'innodb_deadlock_detect';
SET GLOBAL innodb_deadlock_detect = OFF;

-- [窗口 A]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 B]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;

-- [窗口 A]
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;

-- [窗口 B]
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 C] 两条方向相反的等待边 = 环
SELECT REQUESTING_ENGINE_TRANSACTION_ID, BLOCKING_ENGINE_TRANSACTION_ID,
       REQUESTING_THREAD_ID, BLOCKING_THREAD_ID
FROM performance_schema.data_lock_waits;

SELECT ENGINE_TRANSACTION_ID, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'stock';

SELECT trx_id, trx_state, trx_wait_started, trx_query
FROM information_schema.INNODB_TRX;

-- [窗口 A / B] 收尾
ROLLBACK;

-- [窗口 C] 立刻恢复
SET GLOBAL innodb_deadlock_detect = ON;

-- ===== 步骤 10：锁类型速查（任何等待发生时在窗口 C 执行） =====
-- 注意：LOCK_TYPE 的合法取值只有 RECORD / TABLE / PAGES / TABLESPACE / FILE。
--       间隙锁与插入意向锁都是 LOCK_TYPE=RECORD，靠 LOCK_MODE 区分：
--       X,REC_NOT_GAP=纯记录锁  X=next-key锁  X,GAP=纯间隙锁  X,INSERT_INTENTION=插入意向锁
SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
ORDER BY OBJECT_NAME, LOCK_DATA;

-- ===== 步骤 11：避免死锁——统一加锁顺序后重做步骤 6（不再报 1213） =====

-- [窗口 A]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;   -- 与 B 同序

-- [窗口 B]（注意执行顺序：A 先拿 id=1，B 先等 id=1，B 再拿 id=2）
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;   -- 等 A
-- A 提交后继续
UPDATE stock SET quantity = quantity - 1 WHERE id = 2;

-- [窗口 A]
COMMIT;
-- [窗口 B]
COMMIT;

-- ===== 步骤 12：NOWAIT / SKIP LOCKED =====

-- [窗口 A]
BEGIN;
UPDATE stock SET quantity = quantity - 1 WHERE id = 1;

-- [窗口 B]
BEGIN;
SELECT * FROM stock WHERE id = 1 FOR UPDATE NOWAIT;
-- 预期：ERROR 3572 Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.
SELECT id, quantity FROM stock WHERE id IN (1, 2, 3) FOR UPDATE SKIP LOCKED;
-- 预期：只返回 id=2、id=3
ROLLBACK;

-- [窗口 A]
COMMIT;

-- ===== 清理段（必须执行；第 1、3 步需要在每个窗口各跑一次） =====

-- 1) 各窗口确认无悬挂事务；若有，ROLLBACK
SELECT trx_id, trx_state, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX;
-- ROLLBACK;

-- 2) 恢复全局死锁检测（窗口 C）
SET GLOBAL innodb_deadlock_detect = ON;
SHOW VARIABLES LIKE 'innodb_deadlock_detect';

-- 3) 各窗口恢复会话参数
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION innodb_lock_wait_timeout = DEFAULT;

-- 4) 删除实验插入的测试行
DELETE FROM stock WHERE id IN (4, 6);

-- 5) 复位库存
UPDATE stock SET quantity = 100 WHERE id IN (1, 2, 3);

-- 6) 校验
SELECT * FROM stock ORDER BY id;

-- 7) 确认没有残留等待与活跃事务
SELECT COUNT(*) AS active_trx FROM information_schema.INNODB_TRX;
SELECT COUNT(*) AS pending_waits FROM performance_schema.data_lock_waits;
