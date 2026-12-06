-- ============================================================================
-- Lab 02 · 隔离级别与 MVCC 实测
-- 库：dblab    服务端：MySQL 9.2（本机实例）；Docker 版为 8.0
--
-- ⚠️ 本文件含多窗口交替执行的片段，**不要整文件一键执行**。
--    按「步骤 N」复制对应窗口的片段手动执行（窗口 A / B / C 是三个独立连接）。
--    结尾的「清理段」可以整段执行。
--
-- 统一前置：每个窗口连接
--   mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab
--   PowerShell: & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab
-- ============================================================================

USE dblab;

-- ===== 步骤 1：确认隔离级别（三个窗口各执行一次） =====
SELECT @@transaction_isolation;
SELECT @@global.transaction_isolation;

-- ===== 步骤 2：制造「未提交但可见」的状态 =====

-- [窗口 A] 复位 + 开事务写入，不提交
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
BEGIN;
UPDATE account SET balance = 900.00 WHERE id = 1;
SELECT balance FROM account WHERE id = 1;

-- [窗口 C] 观察者：看活跃事务（此时不要执行任何 COMMIT/ROLLBACK）
SELECT * FROM information_schema.INNODB_TRX\G

-- ===== 步骤 3：RU 下的脏读 =====

-- [窗口 B]
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 脏读：读到 900.00

-- [窗口 A] 推翻它
ROLLBACK;

-- [窗口 B] 再读：已经变回 1000.00
SELECT balance FROM account WHERE id = 1;
COMMIT;

-- ===== 步骤 4：RC 消除脏读 =====

-- [窗口 A]
UPDATE account SET balance = 1000.00 WHERE id = 1;
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
UPDATE account SET balance = 900.00 WHERE id = 1;

-- [窗口 B]
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 1000.00：读不到未提交数据

-- [窗口 A]
COMMIT;

-- [窗口 B]
SELECT balance FROM account WHERE id = 1;    -- 900.00：提交后才可见
COMMIT;

-- ===== 步骤 5：RC 下的不可重复读 =====

-- [窗口 A]
UPDATE account SET balance = 1000.00 WHERE id = 1;
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 第 1 次读：1000.00

-- [窗口 B]
UPDATE account SET balance = 950.00 WHERE id = 1;
COMMIT;

-- [窗口 A]
SELECT balance FROM account WHERE id = 1;    -- 第 2 次读：950.00（不一致！）
COMMIT;

-- ===== 步骤 6：RR 消除不可重复读 =====

-- [窗口 A]
UPDATE account SET balance = 1000.00 WHERE id = 1;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;    -- 第 1 次读：1000.00（read view 已固定）

-- [窗口 B]
UPDATE account SET balance = 950.00 WHERE id = 1;
COMMIT;

-- [窗口 A]
SELECT balance FROM account WHERE id = 1;    -- 第 2 次读：仍是 1000.00
COMMIT;

-- ===== 步骤 7：RR 下快照读 vs 当前读 =====

-- [窗口 A]
UPDATE account SET balance = 900.00 WHERE id = 1;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;              -- ① 快照读：900.00

-- [窗口 B]
UPDATE account SET balance = 7777.00 WHERE id = 1;
COMMIT;

-- [窗口 A]
SELECT balance FROM account WHERE id = 1;              -- ② 快照读：仍 900.00
SELECT balance FROM account WHERE id = 1 FOR UPDATE;   -- ③ 当前读：7777.00
COMMIT;
SELECT balance FROM account WHERE id = 1;              -- ④ 新事务普通读：7777.00

-- ===== 步骤 8：当前读参与写入 + 事务永远看得见自己的修改 =====

-- [窗口 A]
UPDATE account SET balance = 900.00, version = 0 WHERE id IN (1, 2);
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT balance FROM account WHERE id = 1;              -- 快照读：900.00
SELECT balance FROM account WHERE id = 2;              -- 快照读：900.00（对照组）

-- [窗口 B]
UPDATE account SET balance = 7777.00 WHERE id = 1;
COMMIT;

-- [窗口 A]
UPDATE account SET balance = balance + 1 WHERE id = 1; -- 当前读+写：读到 7777，写成 7778
SELECT balance FROM account WHERE id = 1;              -- 7778.00（自己的修改可见）
SELECT balance FROM account WHERE id = 2;              -- 900.00（没改过的行仍是旧快照）
COMMIT;

-- ===== 步骤 9：RR 下的幻读（快照读看不见新插入的行） =====

-- [窗口 A]
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1;            -- 2 行
SELECT * FROM account WHERE id >= 1;

-- [窗口 B]
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
COMMIT;

-- [窗口 A]
SELECT COUNT(*) FROM account WHERE id >= 1;            -- 仍是 2 行
SELECT * FROM account WHERE id >= 1;                   -- 仍是 2 行
COMMIT;

-- ===== 步骤 10：RR 下的幻读（当前读看得见幻影行） =====

-- [窗口 A]
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1;            -- 2 行（快照）

-- [窗口 B]
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
COMMIT;

-- [窗口 A]
UPDATE account SET balance = balance + 1 WHERE id >= 1;  -- Rows matched: 3 Changed: 3
SELECT COUNT(*) FROM account WHERE id >= 1;              -- 3 行
COMMIT;

-- ===== 步骤 11：next-key lock 挡住幻影行插入 =====

-- [窗口 B] 先缩短等待时间
SET SESSION innodb_lock_wait_timeout = 5;

-- [窗口 A]
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
DELETE FROM account WHERE id = 3;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
BEGIN;
SELECT COUNT(*) FROM account WHERE id >= 1 FOR UPDATE;   -- 当前读 + 范围 next-key 锁

-- [窗口 B] 预期阻塞，5 秒后 ERROR 1205 Lock wait timeout exceeded
BEGIN;
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
ROLLBACK;   -- 1205 只回滚语句，事务本身还在，记得手动收尾

-- [窗口 C] 观察锁（此时 A 尚未提交）
SELECT trx_id, trx_state, trx_wait_started, trx_requested_lock_id, trx_query
FROM information_schema.INNODB_TRX;

SELECT OBJECT_SCHEMA, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_NAME = 'account';

-- [窗口 A] 释放锁
COMMIT;

-- [窗口 B] 重试，这次不再阻塞
BEGIN;
INSERT INTO account (id, name, balance, version) VALUES (3, 'C', 1000.00, 0);
COMMIT;

-- ===== 步骤 12：观察者视角——全局事务视图 =====

-- [窗口 C] 在 A/B 都开着事务时执行
SELECT * FROM information_schema.INNODB_TRX\G
SELECT * FROM performance_schema.events_transactions_current\G
SHOW ENGINE INNODB STATUS\G

-- ===== 步骤 13：跨实例交叉验证（可选，需要从库已配好） =====
--   bash scripts/setup-mysql-replica.sh
-- 主库
--   mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "SELECT * FROM account;"
-- 从库（只读）
--   mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' dblab -e "SELECT * FROM account;"

-- ===== 步骤 14：把四种隔离级别串成一张表（手工填写实测结果） =====
-- 用途：把前面 9 个场景的实测结果填进这张对照表，形成自己的「隔离级别说明书」
--
--   场景                        RU        RC        RR
--   读未提交的值               读到      读不到    读不到
--   同一事务内两次读值不同     会        会        不会
--   快照读看不见后插入的行       会        会        不会
--   当前读看得见后插入的行       会        会        会
--   当前读被 next-key lock 阻塞  --        不会被挡  会被挡
--
-- 提示：每一格都要自己动手验过才能填。

-- ===== 清理段（可以整段执行一次；第 1、2 步需要在每个窗口各跑一次） =====

-- 1) 各窗口确认无悬挂事务；若有，ROLLBACK
SELECT trx_id, trx_state, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX;
-- ROLLBACK;

-- 2) 各窗口恢复会话级参数
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SET SESSION innodb_lock_wait_timeout = DEFAULT;

-- 3) 删除实验插入的测试行
DELETE FROM account WHERE id = 3;

-- 4) 复位 account 表到初始状态
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);

-- 5) 校验：应只剩 id=1、2 两行，balance=1000.00，version=0
SELECT * FROM account ORDER BY id;

-- 6) 确认没有遗留活跃事务
SELECT COUNT(*) AS active_trx FROM information_schema.INNODB_TRX;
