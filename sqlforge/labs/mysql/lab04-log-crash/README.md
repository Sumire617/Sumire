# Lab 04：日志与崩溃恢复

## 一、这个实验要证明什么

1. **redo log 是「物理」日志**：记录「哪个数据页的第几个字节改成了什么」，用于崩溃后重做，保证**持久性**；binlog 是「逻辑」日志，记录「这行数据变成了什么」，用于复制和归档。
2. **binlog 由 server 层写、redo 由 InnoDB 层写**，两者必须对同一笔事务达成一致——这就是**两阶段提交（2PC）**存在的理由。
3. **两阶段提交用 XID 做交叉校验**：prepare 之后崩溃，InnoDB 恢复时去 binlog 里找同一个 XID；找到就提交，找不到就回滚。**redo 和 binlog 单独看都不足以决定事务命运。**
4. **崩溃恢复 = redo 重做已提交事务 + undo 回滚未提交事务**。未提交的数据不会因为进程被杀而"变成已提交"。
5. **binlog 可以被 PURGE，被 PURGE 的 binlog 无法恢复**——清理从库位点是风险控制的第一步。

> ⚠️ **本实验包含「杀掉 MySQL 进程」的操作。这是真实的高危动作。**
> 详细的操作边界、恢复步骤与风险提示见 **第二节 前置条件** 和 **步骤 9 / 步骤 10**。
> 建议第一次做时先通读第 5 步（2PC）与第 6 步（一致性校验），最后再考虑要不要真的杀进程。

---

## 二、前置条件

### 2.1 ⚠️ 崩溃模拟的风险提示（务必先读）

**本实验的步骤 9、10 会强制终止 MySQL 实例。执行前必须确认：**

| 检查项 | 怎么做 | 不满足怎么办 |
|---|---|---|
| 是不是共享/生产实例 | `SELECT @@hostname, @@port, @@datadir;` | **不要做**，只用 sqlforge 的 3307 实例（datadir 应为 `G:\Sumire\sqlforge\.runtime\mysql\data`） |
| 有没有别人在用 | `SHOW PROCESSLIST;` | 等空闲再做，或换时间 |
| 有没有未提交的重要事务 | `SELECT * FROM information_schema.INNODB_TRX;` | 先 `COMMIT` / `ROLLBACK` |
| 有没有正在跑的备份/批量任务 | 看 `SHOW FULL PROCESSLIST;` 与慢日志 | 等它跑完 |
| 数据能不能重来 | `pwsh -File scripts/start-local.ps1 -Reset` 可重建 | 可重建才敢做 |

**后果：**
- 所有连接会立刻断开，正在跑的事务全部丢失（**这是实验的一部分**）。
- MySQL 会自动做崩溃恢复，通常几十秒内恢复可用；但未提交事务一定回滚。
- 被强杀后 MySQL **不会自己起来**，需要你手动执行 `pwsh -File scripts/start-local.ps1`（第 10 步给了命令）。
- 本实验用的是 **sqlforge 专属的 3307 实例**（datadir 在 `sqlforge/.runtime/` 下），不会影响你本机 3306 上的 MySQL 服务；
  但如果命令指错了实例，它**会**被杀掉。执行前务必用上面的 `@@datadir` 再确认一次。

### 2.2 环境与版本

```bash
# 主库
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

```sql
SELECT VERSION();
SHOW VARIABLES LIKE 'log_bin%';
SHOW VARIABLES LIKE 'binlog_format';
SHOW VARIABLES LIKE 'sync_binlog';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
```

**预期观察**：
- `version` = 9.2.x（本机实例；Docker 版为 8.0.x）。
- `log_bin = ON`，`log_bin_basename = mysql-bin`，`log_bin_index = mysql-bin.index`。
- `binlog_format = ROW`。
- `sync_binlog = 1`。
- `innodb_flush_log_at_trx_commit = 1`（**每提交一次都把 redo 刷到磁盘**，最安全也最慢的配置）。

**这个观察证明了什么**：**durability 的两个开关**——`innodb_flush_log_at_trx_commit=1` 管 redo 落盘，`sync_binlog=1` 管 binlog 落盘。两个都是 1 才是「提交即持久」，这正是 2PC 需要两阶段都可靠的前提。

### 2.3 两种环境的命令对照

> **本项目默认环境是「本机实例」**（`scripts/start-local.ps1` 启的 3307 实例，MySQL 9.2）。
> Docker 版保留在第二列，供有镜像加速器的同学使用。

| 操作 | 本机实例（sqlforge，推荐） | Docker（compose 版，备用） |
|---|---|---|
| 连接 | `mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab` | 同左（compose 把容器 3306 映射到宿主机 3307） |
| 杀 mysqld | `Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" \| Where-Object { $_.CommandLine -like "*mysql-master.cnf*" } \| ForEach-Object { Stop-Process -Id $_.ProcessId -Force }` | `docker compose kill -s SIGKILL mysql` |
| 重新启动 | `pwsh -File scripts/start-local.ps1` | `docker compose up -d mysql` |
| 看错误日志 | `Get-Content .runtime\mysql\error.log -Tail 80` | `docker compose logs --tail 80 mysql` |
| 看 binlog 文件 | `dir .runtime\mysql\binlog\mysql-bin.*` | `docker compose exec mysql ls -l /var/lib/mysql/mysql-bin.*` |
| mysqlbinlog | `& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqlbinlog.exe' --base64-output=DECODE-ROWS -v .runtime\mysql\binlog\mysql-bin.000002` | `docker compose exec mysql mysqlbinlog --base64-output=DECODE-ROWS -v /var/lib/mysql/mysql-bin.000002` |
| 确认实例身份 | `SELECT @@port, @@datadir;` → 应为 `3307` 与 `G:\Sumire\sqlforge\.runtime\mysql\data` | `docker compose exec mysql mysql -u root -p... -e "SELECT @@port, @@datadir;"` |

> `mysql.exe` 不在 PATH 时用全路径：
> `& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab`

---

## 三、步骤

### 步骤 1：redo log 的当前状态——checkpoint 在哪

**操作命令**（窗口 A）：

```sql
SHOW ENGINE INNODB STATUS\G
```

**预期观察**（`LOG` 段）：

```
LOG
---
Log sequence number 0  123456789
Last checkpoint LSN 0  123450000
Latest checkpoint on 2026-12-06 09:10:00
Latest redo log file ...
Redo log file ...
```

同时：

```sql
SHOW VARIABLES LIKE 'innodb_redo_log_capacity';   -- 8.0.30+ 用这个（本机实例被显式设为 64M）
SHOW VARIABLES LIKE 'innodb_log_file_size';        -- 8.0.30 之前用这个
SHOW VARIABLES LIKE 'innodb_log_files_in_group';   -- 8.0.30 之前用这个
SHOW GLOBAL STATUS LIKE 'Innodb_os_log%';
```

**预期观察**：`innodb_redo_log_capacity = 67108864`（**64M**）；`Innodb_os_log_written` / `Innodb_os_log_fsyncs` 是累计的 redo 写入与刷盘次数。

> **版本差异（务必分清「环境值」和「官方默认」）**：这里的 **64M 是本实验环境显式设置的值**——`scripts/local/mysql-master.cnf` 里写了 `innodb-redo-log-capacity = 67108864`（故意调小，让 redo 轮转更快、实验里更容易看到 redo 文件切换与 checkpoint 推进）。**MySQL 8.0.30+ 的内建默认是 100M（`104857600`）**，以官方文档为准。

> 版本提示：**MySQL 8.0.30 起 redo log 从「固定大小的若干文件」改成「容量上限 + 循环文件」**，`innodb_log_file_size` / `innodb_log_files_in_group` 被废弃。`SHOW ENGINE INNODB STATUS` 的字段名也随版本变化，**以你实际输出为准**。

**这个观察证明了什么**：**LSN（Log Sequence Number）是 redo 里的全局递增日志坐标**。`Last checkpoint LSN` 是「已经安全落盘、可以不用回放的那一段」的边界。崩溃恢复要做的第一件事，就是**从 checkpoint 开始重放 redo**。redo 是**循环写入**的，满了就覆盖——所以 checkpoint 必须不断前进，否则旧日志被覆盖就恢复不了。

### 步骤 2：binlog 的文件与位置

**操作命令**（窗口 A）：

```sql
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;
SHOW VARIABLES LIKE 'log_bin_basename';
```

**预期观察**：
- `SHOW BINARY LOGS` 列出 `mysql-bin.000001`、`mysql-bin.000002`… 以及每个文件的大小（`File_size`）。
- `SHOW BINARY LOG STATUS` 返回一行：`File = mysql-bin.00000X`、`Position = 4xxxx`、`Binlog_Do_DB`/`Binlog_Ignore_DB`、`Executed_Gtid_Set`。

> **版本提示**：`SHOW MASTER STATUS` 在 MySQL 8.0 可用，**8.4 起被 `SHOW BINARY LOG STATUS` 取代，9.x 已移除旧写法**。本机实例是 9.2，用 `SHOW BINARY LOG STATUS`；旧写法会直接报 `ERROR 1064 ... near 'MASTER STATUS'`。compose 里用的是 8.0，那边只能用 `SHOW MASTER STATUS`。

**这个观察证明了什么**：**binlog 是按文件（`mysql-bin.000001`）+ 位点（`Position`）组织的追加日志**。`Position` 是「下一个事件要写在哪」。从库就是拿着这个位点去主库要数据流的——**binlog 的本质是复制协议的数据源**。

### 步骤 3：`FLUSH LOG` ——观察 binlog 切换

**操作命令**（窗口 A）：

```sql
-- 切换前
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

FLUSH LOG;

-- 切换后
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;
```

**预期观察**：
- 多出一个新的 binlog 文件（如 `mysql-bin.000003`），`SHOW BINARY LOG STATUS` 的 `File` 变成新文件，`Position` 回到很小的偏移（`154` 左右）。
- 旧文件不再增长。

**这个观察证明了什么**：`FLUSH LOG` 做两件事：**① 关闭当前 binlog，开一个新文件；② 强制 redo 做一次 checkpoint**。所以它常被用作「切一刀，方便按时间点恢复 / 清理 binlog」的操作。**这也是为什么它是一个有代价的操作**（会引发一次刷盘）。

### 步骤 4：`PURGE BINARY LOGS` ——作用与风险

> 🚨 **动手前必读（这是本实验唯一不可逆的操作）**
>
> `PURGE BINARY LOGS` **删掉的 binlog 无法恢复**。如果它删到了从库还没消费的日志，
> 复制会**当场断裂**（从库报 `Could not find first log file name in binary log index file`
> / `Got fatal error 1013`），只能重跑 `pwsh -File scripts/start-local.ps1` 重建复制。
>
> **执行顺序必须是：先查从库位点 → 确认从库已追上 → 再 PURGE。**
> 下面的「风险」小节讲得更细，但**别等读到那里再回头看**——命令就在风险说明的前面。

**操作命令**（窗口 A，先看位点）：

```sql
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;
```

**操作命令**（看看从库用到哪儿了——只读从库 3308）：

```bash
mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' -e "SHOW REPLICA STATUS\G"
```

**重点看从库的 `Relay_Source_Log_File` 与 `Exec_Source_Log_Pos`**。

> **版本提示**：8.0 的从库位点列叫 `Relay_Master_Log_File` / `Exec_Master_Log_Pos`；**8.4 起随「master → source」术语一起改名**，9.2 实测是 `Relay_Source_Log_File` / `Exec_Source_Log_Pos`（另外还有 `Source_Log_File` / `Read_Source_Log_Pos`）。照抄 8.0 的旧列名会报 `ERROR 1054 Unknown column`。

**操作命令**（窗口 A，**先确认从库已经追上**，再执行）：

```sql
-- 语法：PURGE BINARY LOGS TO '文件名'   —— 删除该文件之前的所有文件
PURGE BINARY LOGS TO 'mysql-bin.000002';
SHOW BINARY LOGS;
```

**预期观察**：`mysql-bin.000001` 从列表里消失；`mysql-bin.000002` 及之后的仍在。

**风险（必须理解）**：
1. **被 PURGE 的 binlog 无法恢复**。如果之后需要「恢复到某个时间点」，而那个时间点的 binlog 已经没了，就只能从备份 + binlog 一起恢复。
2. **主库删了从库还没消费的 binlog → 复制断裂**，从库报错：
   `Could not find first log file name in binary log index file` / `Got fatal error 1013: Trying to get binlog dump information`。
   **所以 `PURGE` 之前必须确认从库的位点。**
3. 不能 PURGE 当前正在写入的文件。

**这个观察证明了什么**：**binlog 的生命周期由「复制」决定，不由「磁盘」决定**。真正的安全清理方式不是手工 `PURGE`，而是设置 `expire_logs_days` / `binlog_expire_logs_seconds`，让 MySQL 自动按保留期清理——**但自动清理同样必须考虑从库延迟**（高延迟时应该设置 `binlog_expire_logs_seconds` 足够大，或用 `gtid_purged` 方式）。

### 步骤 5：用 `mysqlbinlog` 读 binlog 内容

**操作命令**（本机实例，binlog 就在 `.runtime\mysql\binlog\` 下）：

```powershell
# 看 binlog 文件
dir .runtime\mysql\binlog\mysql-bin.*

# 直接读（--base64-output=DECODE-ROWS -v 才能把 ROW 行事件翻译成伪 SQL）
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqlbinlog.exe' --base64-output=DECODE-ROWS -v .runtime\mysql\binlog\mysql-bin.000002
```

**操作命令**（不用拷文件，直接从服务端拉）：

```bash
mysqlbinlog --read-from-remote-server --host=127.0.0.1 --port=3307 --user=root --password=root123456 \
            --base64-output=DECODE-ROWS -v mysql-bin.000002
```

**操作命令**（Docker 版，备用）：

```bash
docker compose exec mysql ls -l /var/lib/mysql/mysql-bin.*
docker compose exec mysql mysqlbinlog --base64-output=DECODE-ROWS -v /var/lib/mysql/mysql-bin.000002
```

**预期观察**：输出里能看到：
- `# at 4xx` / `#2026-12-06 09:10:00 server id 1  end_log_pos 1234 CRC32 0x...` 这样的事件头；
- `BEGIN` / `COMMIT` 事件；
- `### INSERT INTO ...` / `### UPDATE ...` 的行事件（因为 `binlog_format=ROW`，ROW 格式下 `mysqlbinlog` 用 `--base64-output=DECODE-ROWS -v` 才能把行事件翻译成伪 SQL）。

**这个观察证明了什么**：**ROW 格式的 binlog 记的是「行镜像」而不是「SQL 文本」**。好处是主从不会因为 SQL 文本歧义/函数不确定性而分歧；代价是 binlog 体积大得多。这就是为什么很多系统会开 `binlog_row_image=FULL`→`MINIMAL`（只记被改的列 + 主键）。

### 步骤 6：undo log——回滚与 MVCC 的数据来源

**操作命令**（窗口 A）：

```sql
SHOW ENGINE INNODB STATUS\G     -- 看 LOG 段里的 "History list length"

SHOW VARIABLES LIKE 'innodb_undo%';
```

**预期观察**：
- `History list length` 是一个数字（未 purge 的 undo 版本数）。
- `innodb_max_undo_log_size` 默认 1073741824（**1G**）、`innodb_undo_log_truncate = ON`、`innodb_undo_log_encrypt = OFF`。

**操作命令**（窗口 A，制造一个长事务）：

```sql
BEGIN;
UPDATE account SET balance = balance + 1 WHERE id = 1;
-- 保持事务不提交
```

**操作命令**（窗口 C，观察者）：

```sql
SHOW ENGINE INNODB STATUS\G     -- History list length 变大了
```

**操作命令**（窗口 A）：

```sql
COMMIT;
```

**操作命令**（窗口 C，隔几秒再看）：

```sql
SHOW ENGINE INNODB STATUS\G     -- History list length 回落（purge 线程清理了不再需要的 undo）
```

**预期观察**：长事务期间 `History list length` 变大；提交后（以及 purge 线程跑过一轮后）回落。

**这个观察证明了什么**：**undo log 服务两件事：① 回滚；② 给 MVCC 提供历史版本**。长事务会**阻止 undo 被 purge**（老版本还被别人读着），导致 undo 表空间膨胀——这是生产上「`innodb_undo_log_size` 越涨越大」的根因之一，也是「不要开长事务」的技术理由。

### 步骤 7：两阶段提交（2PC）的显式演示——XA

**操作命令**（窗口 A）：

```sql
XA START 'lab04_xid1';
UPDATE account SET balance = 5000.00 WHERE id = 1;
XA END 'lab04_xid1';
XA PREPARE 'lab04_xid1';          -- 进入 PREPARED 状态
```

**操作命令**（窗口 C，观察者）：

```sql
XA RECOVER;                        -- 列出处于 PREPARED 的 xid
SELECT * FROM performance_schema.events_transactions_current\G
```

**预期观察**：`XA RECOVER` 返回一行 `lab04_xid1`（状态 PREPARED）；`events_transactions_current` 里能看到 `XA_STATE = PREPARED` 的事务。

**操作命令**（窗口 A）：

```sql
XA COMMIT 'lab04_xid1';
XA RECOVER;                        -- 现在应该是空
```

**预期观察**：事务提交成功，`XA RECOVER` 返回空集。

**这个观察证明了什么**：**2PC 的两个阶段是可见的、可观测的**：ACTIVE → PREPARED → COMMIT/ROLLBACK。**PREPARED 状态就是「我已经决定了，但还没算数」的中间态**。普通事务（autocommit 或 BEGIN/COMMIT）也走同一套 2PC，只是对用户不可见；XA 只是把它暴露出来给你看。

### 步骤 8：2PC 的四个崩溃场景——先在纸上推演

**操作命令**（窗口 A，先记下当前状态）：

```sql
SHOW BINARY LOG STATUS;
SHOW BINARY LOGS;
SELECT * FROM account ORDER BY id;
```

**推演表**（不用真的每个都杀一次进程，先理解机制）：

| 崩溃时机 | redo 里 | binlog 里 | 恢复动作 | 结果 |
|---|---|---|---|---|
| prepare 之前 | 无 prepare 记录 | 无 | 直接回滚 | 事务消失 |
| prepare 之后、binlog 落盘前 | `PREPARED` | 无 XID | **回滚** | 事务消失 |
| binlog 落盘后、commit 前 | `PREPARED` | 有 XID | **提交** | 事务保留 |
| commit 之后 | `COMMITTED` | 有 XID | 无需处理 | 事务保留 |

**这个观察证明了什么**：**中间两行是 2PC 存在的全部理由**。判断依据只有一个：**redo（PREPARED）和 binlog（XID）对不对得上**。对不上 → 回滚；对得上 → 提交。
- 如果没有 2PC（比如先写 binlog 再写 redo），第二个场景会出现「从库有了、主库没有」→ **主从数据永久不一致**。
- 这就是 **XID 交叉校验** 的作用：它是 redo 与 binlog 之间唯一的「共同语言」。

### 步骤 9：崩溃模拟（可选）——杀掉 mysqld，观察自动恢复

> ⚠️ **再次警告：这一步会强制终止 MySQL 实例，所有连接断开，未提交事务丢失。**
> **确认第 2.1 节的检查表全部通过再执行。** 本项目默认的本机实例（3307，datadir 在 `sqlforge/.runtime/` 下）
> 是专门为本实验准备的，可以放心做；**不要**把命令指向你本机 3306 上的 MySQL 服务。

**准备**（窗口 A）：

```sql
-- 复位基线
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
SELECT * FROM account ORDER BY id;
SHOW BINARY LOG STATUS;
```

**制造一笔未提交事务**（窗口 A，**不要提交**）：

```sql
BEGIN;
UPDATE account SET balance = 99999.00 WHERE id = 1;
SELECT * FROM account WHERE id = 1;    -- 99999.00
```

**制造一笔已提交事务**（窗口 A，另开一条事务提交）：

```sql
BEGIN;
UPDATE account SET balance = 8888.00 WHERE id = 2;
COMMIT;
```

**杀掉 mysqld**（在 PowerShell 终端，不在 mysql 客户端里）：

```powershell
# 只杀 sqlforge 的 3307 实例（按启动参数精确匹配，不会碰你本机 3306 的 MySQL 服务）
Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" |
  Where-Object { $_.CommandLine -like "*mysql-master.cnf*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

```bash
# Docker 版（备用）：SIGKILL 掉容器主进程（PID 1 就是 mysqld）
docker compose kill -s SIGKILL mysql
docker compose ps
```

**恢复服务**：

```powershell
# 本机实例：重新拉起（会自动完成健康检查与复制校验）
pwsh -File scripts/start-local.ps1
```

```bash
# Docker 版（备用）
docker compose up -d mysql
docker compose logs --tail 80 mysql
```

**观察恢复日志**（本机实例读错误日志文件）：

```powershell
Get-Content .runtime\mysql\error.log -Tail 100 | Select-String -Pattern "recovery|shutdown|rollback|redo|starting"
```

```bash
# Docker 版（备用）
docker compose logs mysql | grep -i -E "recovery|shutdown|rollback|redo|starting"
```

**预期观察**：日志里出现 InnoDB 恢复相关的提示（措辞随版本不同，典型有 `Database was not shutdown normally`、`Starting recovery`、`Rolling back and recovering`），最后是 `ready for connections`。

**验证数据（重启后重新连接）**：

```sql
SELECT * FROM account ORDER BY id;
SHOW BINARY LOG STATUS;
SHOW ENGINE INNODB STATUS\G
```

**预期观察**：
- `id=2` 的 `balance = 8888.00`（**已提交的数据保留**）；
- `id=1` 的 `balance = 1000.00`（**未提交的事务被自动回滚**）；
- `SHOW ENGINE INNODB STATUS` 的 LOG 段出现了一个新的 checkpoint。

**这个观察证明了什么**：**崩溃恢复 = redo 重做 + undo 回滚**。进程被杀时，「未提交」这个状态**只存在于内存里**，磁盘上的 undo 记录会告诉恢复器「这笔要撤」。**「提交」是唯一能跨崩溃存活的状态**——这正是 ACID 里 C（一致性）和 D（持久性）的物理基础。

### 步骤 10：`kill -9` 到底意味着什么——为什么不能用普通 kill

**对比表**（本机 Linux 上的行为；Windows 用 `taskkill /F` 对应）：

| 信号 | MySQL 能否捕获 | 行为 | 结果 |
|---|---|---|---|
| `kill -15`（SIGTERM）/ `mysqladmin shutdown` | 能 | MySQL 优雅关闭：刷 redo、刷 binlog、写「正常关闭」标记 | **不需要崩溃恢复** |
| `kill -9`（SIGKILL）/ `taskkill /F` | **不能** | 进程被立即杀死，不刷盘、不写关闭标记 | **重启时必须做崩溃恢复** |
| 机器断电 | — | 同上 | 同上 |

**操作命令**（可选，做一次优雅关闭对照）：

```powershell
# 本机实例：优雅关闭（走 mysqladmin，走的是正常关闭流程）
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqladmin.exe' --host=127.0.0.1 --port=3307 --user=root --password=root123456 shutdown
# 再拉起来
pwsh -File scripts/start-local.ps1
```

```bash
# Docker 版（备用）：容器收到 SIGTERM，mysql 会优雅退出
docker compose exec mysql mysqladmin -u root '-proot123456' shutdown
docker compose stop mysql
docker compose start mysql
```

**预期观察**：用 `stop` 而不是 `kill -s SIGKILL` 之后再看日志，**不会出现崩溃恢复相关的提示**。

**这个观察证明了什么**：**MySQL 判断「要不要恢复」的依据不是「进程是不是被杀」，而是「有没有留下完整的关闭标记」**。只要没有正常关闭标记，启动时一律按崩溃处理。这就是为什么 `kill -9` 比 `kill -15` 危险得多——**它把「有序收尾」变成了「事故现场」**。

### 步骤 11：崩溃后的一致性校验

**操作命令**（重启后，窗口 A）：

```sql
-- 1) 表级检查
CHECK TABLE account, users, orders;

-- 2) 数据对不对
SELECT * FROM account ORDER BY id;

-- 3) binlog 完整性 / 位置
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;

-- 4) redo / undo 状态
SHOW ENGINE INNODB STATUS\G
```

**操作命令**（命令行做全库检查）：

```powershell
# 本机实例
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysqlcheck.exe' --check --all-databases --host=127.0.0.1 --port=3307 --user=root --password=root123456
```

```bash
# Docker 版（备用）
docker compose exec mysql mysqlcheck --check --all-databases -u root '-proot123456'
```

**预期观察**：
- `CHECK TABLE` 每行显示 `status = OK`。
- `mysqlcheck` 对 `dblab` 的各表输出 `OK`。
- `SHOW BINARY LOG STATUS` 的 `Position` **不会比崩溃前倒退**（崩溃时未写完的那个事件会被截断，位点回到最后一个完整事件处）。

**这个观察证明了什么**：**崩溃后的一致性校验 = ① 表能打开且校验通过（`CHECK TABLE`/`mysqlcheck`）；② 数据符合提交语义（提交的在、未提交的不在）；③ binlog 位点不倒退**。这三条一起成立，才能说「redo + binlog 的一致性没问题」。

### 步骤 12：把 3 个日志的分工串成一句话

**操作命令**（窗口 A，最后看一眼全局）：

```sql
SHOW GLOBAL STATUS LIKE 'Innodb_os_log_written';
SHOW GLOBAL STATUS LIKE 'Innodb_os_log_fsyncs';
SHOW BINARY LOGS;
SHOW ENGINE INNODB STATUS\G
```

**预期观察**：三个视角同时可用——redo 的字节/刷盘计数、binlog 的文件列表、InnoDB 的 checkpoint。

**这个观察证明了什么**（这是本实验的核心结论）：

| 日志 | 层次 | 内容 | 作用 |
|---|---|---|---|
| **redo log** | InnoDB 层 | **物理**：记录页的物理修改（`页号 + 偏移 + 新值`） | 崩溃恢复、持久性 |
| **undo log** | InnoDB 层 | **逻辑**：记录「如何撤销这次修改」（旧版本镜像） | 事务回滚、MVCC 快照读 |
| **binlog** | Server 层 | **逻辑**：行事件（ROW 格式） | 复制、归档、时间点恢复 |

> **口径统一（这三条必须和 `notes/mysql/03-transaction-mvcc.md`、`notes/mysql/05-logs.md` 一致）**：**redo = 物理日志**（redo 的消费者只有 InnoDB 自己，恢复时要精确到字节）、**undo = 逻辑日志**（记录「如何撤销这次修改」，不是物理页镜像）、**binlog = Server 层逻辑日志**。说成「undo 是物理日志」是与本项目笔记直接矛盾的说法，面试时最容易被当场抓住。

**redo 和 binlog 必须对同一笔事务说同样的话**，这靠 **2PC + XID 校验**保证；**undo 保证「说错话时能撤回」**。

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

1. 为什么需要 2PC？**如果没有** 2PC（先写 binlog 再写 redo），步骤 8 表格的哪一行会出现「主从数据永久不一致」？具体是什么不一致？
2. `innodb_flush_log_at_trx_commit` 设为 0 或 2，和 `sync_binlog` 设为 0，分别会丢掉多少数据？（提示：分别算「崩溃」和「断电」两种场景）
3. redo log 是循环覆盖的。如果 checkpoint 长时间不推进（比如一个长事务一直不提交），会发生什么？MySQL 用什么机制兜底？
4. binlog 的 `Position` 和 `GTID` 两种复制位点方式各有什么优缺点？`enforce_gtid_consistency=ON` 强制的到底是什么？
5. `PURGE BINARY LOGS` 之后发现从复制断了，有哪些补救手段？为什么不能「把文件找回来」？
6. undo log 为什么既是回滚的基础又是 MVCC 的基础？两者用的是同一份数据吗？
7. 崩溃后 `SHOW BINARY LOG STATUS` 的 `Position` 有可能比崩溃前**更小**吗？什么情况下会？
8. 为什么 `mysqlbinlog` 读 ROW 格式的 binlog 必须加 `--base64-output=DECODE-ROWS`？不加会看到什么？
9. 双主（master-master）双向复制下，2PC 的 XID 校验要额外考虑什么？（提示：两个节点都要写 binlog）

---

## 六、清理

> 本实验改过 `account` 表数据、可能留下 XA PREPARED 事务、PURGE 过 binlog、杀过 MySQL 进程。

```sql
-- 1) 确认没有遗留的 XA PREPARED 事务；有就提交或回滚
XA RECOVER;
-- XA ROLLBACK 'lab04_xid1';

-- 2) 确认 MySQL 已经恢复运行（如果还连不上，先按步骤 10 的命令启动服务）
SELECT 1;

-- 3) 复位 account 表
UPDATE account SET balance = 1000.00, version = 0 WHERE id IN (1, 2);
SELECT * FROM account ORDER BY id;

-- 4) 校验表
CHECK TABLE account, users, orders;

-- 5) 查看当前 binlog 状态（确认服务正常写 binlog）
SHOW BINARY LOGS;
SHOW BINARY LOG STATUS;
```

```powershell
# 6) 确认实例状态正常（若之前被 kill 过）
pwsh -File scripts/start-local.ps1

# 7) 如果步骤 4 的 PURGE 导致从库复制断裂，重跑启动脚本即可重建复制
#    从库校验：
#    mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' -e "SHOW REPLICA STATUS\G"
```

**清理完成的判据**：`account` 只有 id=1、2 两行且 `balance=1000.00`、`version=0`；`XA RECOVER` 返回空集；`CHECK TABLE` 全部 `OK`；主从复制正常（`SHOW REPLICA STATUS` 里 `Replica_IO_Running: Yes`、`Replica_SQL_Running: Yes`）。

> ⚠️ **被 `PURGE BINARY LOGS` 删除的旧 binlog 无法恢复**，这是本实验唯一不可逆的副作用。如果步骤 4 影响到了从库复制，重跑 `pwsh -File scripts/start-local.ps1` 重建（Docker 版用 `bash scripts/setup-mysql-replica.sh`）。
