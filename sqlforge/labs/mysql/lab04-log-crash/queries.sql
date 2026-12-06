-- ============================================================================
-- Lab 04 · 日志与崩溃恢复
-- 库：dblab    服务端：MySQL 9.2（本机实例）；Docker 版为 8.0
--
-- ⚠️ 本文件含「杀掉 MySQL 进程」的操作片段（步骤 9 / 步骤 10）。
--    脚本里只放了 SQL；杀进程的命令在 README 的步骤 9 / 步骤 10 里，
--    属于 shell / PowerShell 命令，请务必手动执行，不要整文件一键跑。
--
-- ⚠️ 步骤 4 的 PURGE BINARY LOGS 会永久删除旧 binlog，执行前先确认从库位点。
-- ============================================================================

USE dblab;

-- ===== 步骤 0：版本与持久化参数 =====
SELECT VERSION();
SHOW VARIABLES LIKE 'log_bin%';
SHOW VARIABLES LIKE 'binlog_format';
SHOW VARIABLES LIKE 'sync_binlog';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';

-- ===== 步骤 1：redo log 与 checkpoint =====
SHOW ENGINE INNODB STATUS\G

SHOW VARIABLES LIKE 'innodb_redo_log_capacity';   -- 8.0.30+（本机实例显式设为 64M；8.0.30+ 内建默认 100M）
SHOW VARIABLES LIKE 'innodb_log_file_size';        -- 8.0.30 之前
SHOW VARIABLES LIKE 'innodb_log_files_in_group';   -- 8.0.30 之前
SHOW GLOBAL STATUS LIKE 'Innodb_os_log%';

-- ===== 步骤 2：binlog 文件与位点 =====
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;         -- 8.4 起 SHOW BINARY LOG STATUS 取代 SHOW MASTER STATUS；9.x 已移除旧写法
SHOW VARIABLES LIKE 'log_bin_basename';

-- ===== 步骤 3：FLUSH LOG 观察 binlog 切换 =====
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

FLUSH LOG;

SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

-- ===== 步骤 4：PURGE BINARY LOGS（作用与风险） =====
-- ⚠️ 不可逆：被删的 binlog 无法恢复；从库没消费完就 purge 会导致复制断裂。
--    执行前务必先看从库位点：
--      mysql -h 127.0.0.1 -P 3308 -u root '''-proot123456''' -e "SHOW REPLICA STATUS\G"
--    重点看 Relay_Source_Log_File / Exec_Source_Log_Pos
--    （8.4 之前的旧列名是 Relay_Master_Log_File / Exec_Master_Log_Pos，9.x 已改名）
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

-- PURGE BINARY LOGS TO 'mysql-bin.000002';   -- 取消注释再执行；把文件名换成实际存在的
-- SHOW BINARY LOGS;

-- ===== 步骤 5：binlog 内容（命令行，见 README） =====
-- 本机实例（binlog 在 .runtime\mysql\binlog\ 下）：
--   dir .runtime\mysql\binlog\mysql-bin.*
--   & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqlbinlog.exe' --base64-output=DECODE-ROWS -v .runtime\mysql\binlog\mysql-bin.000002
-- 直接从服务端拉：
--   mysqlbinlog --read-from-remote-server --host=127.0.0.1 --port=3307 --user=root --password=root123456 --base64-output=DECODE-ROWS -v mysql-bin.000002
-- Docker 版（备用）：
--   docker compose exec mysql ls -l /var/lib/mysql/mysql-bin.*
--   docker compose exec mysql mysqlbinlog --base64-output=DECODE-ROWS -v /var/lib/mysql/mysql-bin.000002

-- ===== 步骤 6：undo log 与 History list length =====
SHOW ENGINE INNODB STATUS\G     -- LOG 段：History list length
SHOW VARIABLES LIKE 'innodb_undo%';

-- [窗口 A] 制造长事务
BEGIN;
UPDATE account SET balance = balance + 1 WHERE id = 1;

-- [窗口 C] 观察 History list length 变大
--   SHOW ENGINE INNODB STATUS\G

-- [窗口 A] 提交后，purge 线程会清理不再需要的 undo
COMMIT;

-- [窗口 C] 几秒后再看
--   SHOW ENGINE INNODB STATUS\G

-- ===== 步骤 7：两阶段提交（XA）显式演示 =====
XA START 'lab04_xid1';
UPDATE account SET balance = 5000.00 WHERE id = 1;
XA END 'lab04_xid1';
XA PREPARE 'lab04_xid1';

-- [窗口 C] 观察 PREPARED 状态
XA RECOVER;
SELECT * FROM performance_schema.events_transactions_current\G

-- [窗口 A] 提交
XA COMMIT 'lab04_xid1';
XA RECOVER;                    -- 应为空

-- ===== 步骤 8：2PC 崩溃场景推演（记录当前状态，勿跳过） =====
SHOW BINARY LOG STATUS;
SHOW BINARY LOGS;
SELECT * FROM account ORDER BY id;

-- ===== 步骤 9：崩溃模拟（⚠️ 高危，先读 README 第 2.1 节的风险检查表） =====
--    本节 SQL 分两段：崩溃前、崩溃后。中间的杀进程命令在 README 里。

-- ---------- 崩溃前（窗口 A） ----------
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
SELECT * FROM account ORDER BY id;
SHOW BINARY LOG STATUS;

-- 未提交事务（崩溃后应被回滚）
BEGIN;
UPDATE account SET balance = 99999.00 WHERE id = 1;
SELECT * FROM account WHERE id = 1;

-- 已提交事务（崩溃后应保留）
BEGIN;
UPDATE account SET balance = 8888.00 WHERE id = 2;
COMMIT;

-- ---------- 在终端执行（不是在这个客户端里） ----------
-- 本机实例（只杀 3307 这个实例，不会碰你本机 3306 的 MySQL 服务）：
--   Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" |
--     Where-Object { $_.CommandLine -like "*mysql-master.cnf*" } |
--     ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
--   pwsh -File scripts/start-local.ps1
--   Get-Content .runtime\mysql\error.log -Tail 100 | Select-String -Pattern "recovery|shutdown|rollback|redo|starting"
-- Docker 版（备用）：
--   docker compose kill -s SIGKILL mysql
--   docker compose logs mysql | grep -i -E "recovery|shutdown|rollback|redo|starting"
--   docker compose up -d mysql          # 若未自动拉起
-- Linux 参考：
--   kill -9 $(pgrep mysqld)

-- ---------- 崩溃后（重新连接后执行） ----------
SELECT * FROM account ORDER BY id;      -- id=2 应为 8888.00；id=1 应为 1000.00
SHOW BINARY LOG STATUS;
SHOW ENGINE INNODB STATUS\G

-- ===== 步骤 10：优雅关闭对照（可选） =====
-- 本机实例：
--   & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqladmin.exe' --host=127.0.0.1 --port=3307 --user=root --password=root123456 shutdown
--   pwsh -File scripts/start-local.ps1
--   （正常关闭 → 重启时不做崩溃恢复）
-- 对比：Get-Content .runtime\mysql\error.log -Tail 100 | Select-String -Pattern "recovery|shutdown"
-- Docker 版（备用）：docker compose stop mysql && docker compose start mysql

-- ===== 步骤 11：崩溃后的一致性校验 =====
CHECK TABLE account, users, orders;
SELECT * FROM account ORDER BY id;
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;
SHOW ENGINE INNODB STATUS\G

-- 命令行全库检查：
-- 本机实例:
--   & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqlcheck.exe' --check --all-databases --host=127.0.0.1 --port=3307 --user=root --password=root123456
-- Docker 版（备用）:
--   docker compose exec mysql mysqlcheck --check --all-databases -u root '''-proot123456'''

-- ===== 步骤 12：三个日志的全局视角 =====
SHOW GLOBAL STATUS LIKE 'Innodb_os_log_written';
SHOW GLOBAL STATUS LIKE 'Innodb_os_log_fsyncs';
SHOW BINARY LOGS;
SHOW ENGINE INNODB STATUS\G

-- ===== 清理段（必须执行） =====

-- 1) 确认没有遗留的 XA PREPARED 事务；有就提交或回滚
XA RECOVER;
-- XA ROLLBACK 'lab04_xid1';

-- 2) 确认 MySQL 已恢复运行
SELECT 1;

-- 3) 复位 account 表
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
SELECT * FROM account ORDER BY id;

-- 4) 校验表
CHECK TABLE account, users, orders;

-- 5) binlog 状态
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

-- 6) 若实例被 kill 过，确认已恢复
--   pwsh -File scripts/start-local.ps1
-- 7) 若步骤 4 的 PURGE 破坏了从库复制，重建（start-local.ps1 会自动重配复制）：
--   mysql -h 127.0.0.1 -P 3308 -u root ''''-proot123456'''' -e "SHOW REPLICA STATUS\G"
-- Docker 版（备用）：bash scripts/setup-mysql-replica.sh
