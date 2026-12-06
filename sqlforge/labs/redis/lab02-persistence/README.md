# Lab 02：RDB / AOF 持久化对比与故障恢复

> 目标：搞清 RDB 与 AOF 各自的取舍，并且**亲手验证"进程重启后数据还在不在"**。
> 环境：Redis 7.4，主库 `127.0.0.1:6380`，从库 `127.0.0.1:6381`，AOF + RDB 双开。

---

## 一、这个实验要证明什么

| 编号 | 论断 | 验证手段 |
|---|---|---|
| P1 | RDB 是**某一时刻的快照**（二进制、压缩、体积小、恢复慢）；AOF 是**写命令日志**（文本/追加、体积大、恢复快、可读） | 文件大小 + `redis-check-rdb` / `redis-check-aof` 输出 |
| P2 | AOF 从 7.0 起是**多段式**（manifest + base.rdb + incr.aof），base 用 RDB 格式做 preamble，兼顾体积和恢复速度 | `appendonlydir/` 目录结构 |
| P3 | `appendfsync` 三档的**写吞吐差距是数量级的**：`always` 每次写都 fsync | `redis-benchmark` 三档实测 |
| P4 | **进程被杀 ≠ 断电**：进程被杀时 OS 页缓存还在，`everysec`/`no` 的数据通常也还在；断电时只有 fsync 过的数据在 | 步骤 8 的两种杀法对比 |
| P5 | `everysec` 的真实风险是**机器断电最多丢 1 秒**，不是"每次写都丢" | 步骤 4 + 步骤 8 |
| P6 | AOF 重写会**压缩历史命令**，但重写期间的新写入仍会被记录（不丢） | `aof_base_size` / `aof_current_size` 对比 |
| P7 | 从库重启后数据仍在，但**不是因为从库的持久化文件**，而是因为主库会重新同步 | `INFO replication` + 重启后 `DBSIZE` |

---

## 二、前置条件（含常用命令速查）

### 2.1 连接与"这台实例是怎么起来的"

| 部署方式 | 主库 | 从库 | 重启方式 |
|---|---|---|---|
| **本项目实验实例（默认）** | `127.0.0.1:6380`，配置 `scripts/local/redis-master.conf` | `127.0.0.1:6381`，配置 `scripts/local/redis-replica.conf` | `pwsh -File scripts/start-local.ps1` |
| Docker（本仓库 `docker-compose.yml`，备用） | `127.0.0.1:6380` / 容器 `sqlforge-redis` | `127.0.0.1:6381` / 容器 `sqlforge-redis-replica` | `docker compose restart redis` |

> 本实验实例由 `scripts/start-local.ps1` 启动，数据目录在 `sqlforge/.runtime/redis`（从库是 `sqlforge/.runtime/redis-replica`），
> 与你本机 3306/6379 上的其它 MySQL/Redis 实例完全隔离。

**先确认当前实例属于哪种**：

```powershell
redis-cli -h 127.0.0.1 -p 6380 INFO server | Select-String 'process_id|config_file|executable'
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | Select-Object -First 5
```

> ⚠️ **本实验会重启实例**。重启前务必确认：
> 1. 你知道**重启命令**是什么（见上表）；本项目实例请用 `pwsh -File scripts/start-local.ps1`；
> 2. 你知道重启后 **配置文件不会变**（`dir`、`appenddirname`、`appendfilename` 必须一致，否则 Redis 会当成"全新实例"，数据"消失"——这是最常见的"我明明开了 AOF 数据却没了"的原因）；
> 3. **不要在有其它重要数据的实例上做**。本实验请用 sqlforge 的实例（`dir` 指向 `sqlforge/.runtime/redis`）。

### 2.2 常用命令速查

| 命令 | 用途 |
|---|---|
| `CONFIG GET save` | RDB 快照策略，如 `save "3600 1 300 100 60 10000"` |
| `CONFIG GET appendonly appendfsync appendfilename appenddirname dbfilename dir` | AOF 相关配置 |
| `INFO persistence` | 持久化全景（rdb_* / aof_* 一堆计数） |
| `BGSAVE` | 手动触发 RDB 快照（后台） |
| `BGREWRITEAOF` | 手动触发 AOF 重写（后台） |
| `LASTSAVE` | 上次 RDB 保存的 Unix 时间戳 |
| `redis-check-rdb dump.rdb` | 校验 RDB 文件 |
| `redis-check-aof --fix <file>` | 校验/修复 AOF（7.0+ 传 manifest） |

---

## 三、步骤

### 步骤 1：配置全景（先看清你手里是什么牌）

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET save
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendonly appendfsync appendfilename appenddirname
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET dbfilename dir maxmemory maxmemory-policy
redis-cli -h 127.0.0.1 -p 6380 INFO persistence
```

**预期观察**（本实验环境 `scripts/init-redis.conf`）：

```
save
"3600 1 300 100 60 10000"
appendonly
yes
appendfsync
everysec
appenddirname
appendonlydir
dbfilename
dump.rdb
maxmemory-policy
allkeys-lru
```

> `maxmemory` 在 sqlforge 容器里是 `128mb`；本机原生实例可能是 `256mb`，**以 `CONFIG GET maxmemory` 的实测值为准**。
> `maxmemory-policy` 同理：sqlforge 容器是 `allkeys-lru`，本机原生实例可能是 `volatile-lru`。**请把步骤 1 读到的原值记下来**，清理段按原值还原。

`INFO persistence` 里重点看这几个：

```
rdb_changes_since_last_save:0      # 自上次快照以来改了多久（>阈值就该触发自动 BGSAVE）
rdb_bgsave_in_progress:0           # 1 = 正在做快照
rdb_last_save_time:1796519877      # = LASTSAVE
rdb_last_bgsave_status:ok          # 上次快照是否成功（err 就是失败了）
aof_enabled:1
aof_rewrite_in_progress:0
aof_base_size:135                  # AOF 基础段（base）大小
aof_current_size:191               # 当前 AOF 总大小（含增量段）
aof_last_write_status:ok
```

**证明了什么**：RDB 与 AOF **同时开启**时，两份文件都在写，磁盘占用是两倍。这就是"为什么线上 Redis 机器磁盘告警"的常见原因——很多人只算了其中一份。

---

### 步骤 2：写入数据，观察 AOF 实时增长

```bash
redis-cli -h 127.0.0.1 -p 6380 SET lab:persist:k1 v1
redis-cli -h 127.0.0.1 -p 6380 RPUSH lab:persist:list a b c
redis-cli -h 127.0.0.1 -p 6380 INCR lab:persist:counter
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_current_size|aof_base_size'
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
```

**预期观察**：`aof_current_size` 随写入增长，`aof_base_size` 不变。

**证明了什么**：AOF 是**追加写**，每条写命令都会进 AOF；`aof_base_size`（基础段）只有重写时才变。

---

### 步骤 3：手动 BGSAVE，观察 RDB 快照

```bash
redis-cli -h 127.0.0.1 -p 6380 LASTSAVE                      # 记下旧值
redis-cli -h 127.0.0.1 -p 6380 BGSAVE
# 立刻查（快照是后台做的，可能还在跑）
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'rdb_bgsave_in_progress|rdb_current_bgsave_time_sec'
sleep 1
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'rdb_bgsave_in_progress|rdb_last_bgsave_status|rdb_last_save_time|rdb_changes_since_last_save'
redis-cli -h 127.0.0.1 -p 6380 LASTSAVE                      # 预期：变成了新的时间戳
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
```

**预期观察**：`rdb_bgsave_in_progress` 先是 1 后是 0；`rdb_last_bgsave_status:ok`；`LASTSAVE` 变成新时间戳；`rdb_changes_since_last_save` 归 0。

**证明了什么**：
1. `BGSAVE` 是**后台**的（fork 子进程做 COW 写时复制），**不阻塞主线程**——这也是 `BGSAVE` 而不是 `SAVE` 的意义（`SAVE` 会阻塞整个实例）。
2. `LASTSAVE` 是 RDB 快照时刻；AOF 开启时它**不代表"数据最新时刻"**。判断"最近的数据能不能恢复"要看 AOF，不要看 `LASTSAVE`。
3. RDB 是**时间点快照**：BGSAVE 那一瞬间的数据被固化，之后的写入不在这个 RDB 里（但在 AOF 里）。

---

### 步骤 4：`appendfsync` 三档的写入延迟差（本实验的核心数据）

```bash
# 每一档都跑一次同样的压测，注意 appendfsync 是运行时配置
for p in always everysec no; do
  redis-cli -h 127.0.0.1 -p 6380 CONFIG SET appendfsync $p
  redis-benchmark -h 127.0.0.1 -p 6380 -t set -n 30000 -c 20 -q | grep 'requests per second'
done
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET appendfsync everysec   # 立刻改回
```

```powershell
# PowerShell 等价写法（`grep` 换成 Select-String）
foreach ($p in @('always','everysec','no')) {
  & 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 CONFIG SET appendfsync $p
  & 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-benchmark.exe' -h 127.0.0.1 -p 6380 -t set -n 30000 -c 20 -q |
    Select-String 'requests per second'
}
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 CONFIG SET appendfsync everysec
```

> **为什么 `grep 'requests per second'` 能只留一行**：Redis 7.4 的 `-q` 会为每个测试打 5 行
> `rps=... avg_msec=...` 进度行，但**只有最后一行**是 `SET: N requests per second, p50=X msec`
> 这种老格式。所以这个过滤条件在 7.x 上正好留下你要的汇总行。（6.x 的 `-q` 只有一行，也照样匹配。）

> ⚠️ **本步骤直接压主库 6380**：这与 lab01 步骤 11「绝不能压 6380」并不矛盾——两者目的不同。
> lab01 是**纯吞吐对比**（`-n 100000`，噪声大），必须另起实例；
> 本步骤要的是**同一台机器上三档 fsync 的相对差值**，重点是 `always` 明显慢，
> 打主库反而更真实（从库只读根本压不出写入）。
> 代价是：① 会给 6381 推一段复制流；② `redis-benchmark` 的 SET 测试会留下一个
> `key:__rand_int__` 键——清理段第 3 步已包含删除它。
> **不要**把 `-n` 调到十万级，6380 的 `maxmemory` 只有 128mb。

**预期观察**（Redis 7.4.2 / Windows 本机实测，Linux 上 `always` 会更慢）：

| `appendfsync` | 写吞吐 | p50 延迟 | 断电最多丢 |
|---|---|---|---|
| `always` | **~4.5k rps** | ~4.1 ms | 几乎不丢 |
| `everysec` | **~8.8k rps** | ~1.7 ms | 最多 1 秒 |
| `no` | **~10.2k rps** | ~1.5 ms | 最多 30 秒（看 OS 刷盘节奏） |

**证明了什么**：
1. `always` 慢一倍多，因为**每条写命令都同步 fsync 到磁盘**（磁盘的持久化写延迟直接串在了请求链路上）。
2. `everysec` 是**后台线程每秒 fsync 一次**，写命令只需要写进 OS 页缓存，所以快；代价是断电时最多丢 1 秒。
3. `no` 更快一点（连"每秒一次"都省了），但丢数据的窗口最大。
4. **关键澄清**：这三档的差别只在**掉电/内核崩溃**时体现。**进程被 kill 时数据通常还在**（页缓存属于 OS，进程死了它还在）。见步骤 8。

---

### 步骤 5：AOF 重写（BGREWRITEAOF）前后的大小变化

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_base_size|aof_current_size|aof_rewrites'
redis-cli -h 127.0.0.1 -p 6380 BGREWRITEAOF
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_rewrite_in_progress|aof_rewrites'
sleep 2
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'aof_base_size|aof_current_size|aof_last_bgrewrite_status|aof_rewrites|aof_last_rewrite_time_sec'
```

**预期观察**：重写后 `aof_rewrites` +1、`aof_last_bgrewrite_status:ok`；`aof_current_size` 通常**变小**（历史命令被压缩成快照）。

**证明了什么**：AOF 不断追加会无限膨胀（每条 `SET` 都留一条命令，哪怕被覆盖了 1000 次）。重写 = 把当前数据集重新写成一份紧凑快照。
**注意**：重写期间的新写入**不会丢**——它们进的是新的 incr 段。这也解释了为什么 `aof_current_size`（总量）= base + incr，而 base 才是"压缩过"的。

---

### 步骤 6：看清 AOF 的文件结构（7.0 多段式）

先找到 `dir` 和 AOF 目录：

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET dir appenddirname appendfilename dbfilename
```

**Windows（原生实例）** 文件位置形如：

```
<dir>\dump.rdb                                  ← RDB 快照
<dir>\appendonlydir\
    ├── appendonly.aof.manifest                 ← 清单：列出下面哪些段有效
    ├── appendonly.aof.2.base.rdb               ← 基础段（RDB 格式！多段 AOF 的 base 用 RDB preamble）
    └── appendonly.aof.2.incr.aof               ← 增量段（追加的写命令）
```

`appendonly.aof.manifest` 的内容（实测）：

```
file appendonly.aof.2.base.rdb seq 2 type b
file appendonly.aof.2.incr.aof seq 2 type i
```

**本项目实例（默认）**：

```powershell
# 看 appendonlydir 的实际内容（本机实例的 dir 指向 sqlforge/.runtime\redis）
Get-ChildItem .runtime\redis\appendonlydir
Get-Content .runtime\redis\appendonlydir\appendonly.aof.manifest
```

**Docker 部署（备用）**则要进容器看：

```bash
docker compose exec redis ls -l /data/appendonlydir
docker compose exec redis cat /data/appendonlydir/appendonly.aof.manifest
```

**证明了什么**：
1. Redis 7 的 AOF **不是单个文件**了，是 manifest + base + incr 的多段结构。
2. base 段用 **RDB 格式**（`aof_use_rdb_preamble yes`，7.0 起默认开）——这是"多段 AOF"体积接近 RDB 的原因，也是 AOF 恢复比"逐条重放 10 亿条命令"快得多的原因。
3. `.1.` / `.2.` 的序号是**代（generation）**：每次重写序号 +1，旧段被删除。看到目录里有 `.1.` 和 `.2.` 说明重写过。

---

### 步骤 7：`redis-check-rdb` / `redis-check-aof` 校验文件

```bash
# 把路径替换成步骤 6 里 CONFIG GET dir 读到的实际路径
# RDB 校验
redis-check-rdb.exe "<dir>\dump.rdb"
# AOF 校验（7.0+ 传 manifest，会自动校验 base + incr 全套）
redis-check-aof.exe "<dir>\appendonlydir\appendonly.aof.manifest"
```

> Windows 全路径：`E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-check-rdb.exe`。
> Linux 上这两个就是 `redis-check-rdb` / `redis-check-aof`（同一个二进制的多用途入口）。

**预期观察**（实测输出节选）：

```
[offset 0] Checking RDB file ...\dump.rdb
[offset 26] AUX FIELD redis-ver = '7.4.2'
[offset 135] Checksum OK
[offset 135] \o/ RDB looks OK! \o/
[info] 4 keys read
```

```
Start checking Multi Part AOF
Start to check BASE AOF (RDB format).
[offset 135] \o/ RDB looks OK! \o/
AOF analyzed: filename=appendonly.aof.2.base.rdb, size=135, ok_up_to=135, ok_up_to_line=1, diff=0
BASE AOF appendonly.aof.2.base.rdb is valid
AOF analyzed: filename=appendonly.aof.2.incr.aof, size=56, ok_up_to=56, ok_up_to_line=13, diff=0
INCR AOF appendonly.aof.2.incr.aof is valid
All AOF files and manifest are valid
```

**证明了什么**：
1. `redis-check-rdb` 会读出**键的数量**、过期键数量，并校验 checksum——**这是判断"快照里到底有什么"的唯一手段**。
2. `redis-check-aof` 对 manifest 会**逐段校验**并报出 `ok_up_to`（到第几个字节是好的）。如果 AOF 被截断（掉电写坏），它会指出坏在哪个偏移。
3. `--fix` 参数可以截断掉坏的部分（会丢数据，慎用）：

```bash
redis-check-aof.exe --fix "<dir>\appendonlydir\appendonly.aof.manifest"
```

> ⚠️ `--fix` 会**修改文件**。先复制一份再操作。

---

### 步骤 8：模拟"进程被杀后重启"

#### 8.1 先记录基准

```bash
redis-cli -h 127.0.0.1 -p 6380 SET lab:persist:crash "written-before-kill-$(date +%s)"
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
redis-cli -h 127.0.0.1 -p 6380 INFO server | grep process_id
```

```powershell
# PowerShell 等价写法（`$(date +%s)` 是 bash 语法，PowerShell 里会直接报错）
$stamp = [int][double]::Parse((Get-Date -UFormat %s))
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 SET lab:persist:crash "written-before-kill-$stamp"
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 DBSIZE
& 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 INFO server | Select-String process_id
```

> `Get-Date -UFormat %s` 返回的是 **UTC** 的 Unix 秒（实测与 `[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`
> 折算后一致），**不是**本机时区。
> 写法上有个坑：PowerShell 7 返回 `1796554657`（整数），Windows PowerShell 5.1 返回
> `1796583457.85916`（带小数）——所以**一定要用 `[int][double]::Parse(...)` 包一层**，
> 否则 5.1 下会把这个带小数的字符串原样写进 Redis key 的值里。
> 要毫秒级 Unix 时间戳用：`[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`。

#### 8.2 杀掉进程

**本项目实例（默认）**：

```powershell
# 先确认目标进程（按启动参数精确匹配，不会误杀你本机其它 Redis）
Get-CimInstance Win32_Process -Filter "Name='redis-server.exe'" |
  Select-Object ProcessId, CommandLine
# 强杀主库（模拟掉电/崩溃，不给退出钩子）
Get-CimInstance Win32_Process -Filter "Name='redis-server.exe'" |
  Where-Object { $_.CommandLine -like "*redis-master.conf*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

**Docker 部署（备用，最干净）**：

```bash
docker compose kill redis          # 等价于 SIGKILL，不给优雅关闭机会
docker compose ps                  # 预期：redis 容器 Exited
```

> ⚠️ `docker compose kill` 杀的是**容器里的进程**；因为配了 `restart: unless-stopped`，Docker 可能自动把它拉起来 → 那就看不到"停机"了。必要时先 `docker compose stop redis`。

#### 8.3 重启并验证

```powershell
# 重启（会按 scripts/local/redis-master.conf 重新拉起，dir / appenddirname 保持不变）
pwsh -File scripts/start-local.ps1
```

```bash
# 重启后验证
redis-cli -h 127.0.0.1 -p 6380 PING
redis-cli -h 127.0.0.1 -p 6380 DBSIZE
redis-cli -h 127.0.0.1 -p 6380 GET lab:persist:crash
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'loading|rdb_last_bgsave_status|aof_last_write_status|aof_rewrite_in_progress'
```

**预期观察**：
- `DBSIZE` 回到杀之前的数量，`GET lab:persist:crash` 有值；
- `INFO persistence` 里 `loading:0`（加载完成），`aof_last_write_status:ok`；
- 启动日志里能看到 `DB loaded from append only file` 或 `DB loaded from disk`（本机实例看 `.runtime\redis\redis.log`；Docker 版用 `docker compose logs redis`）。

**证明了什么**：
1. **进程被杀 ≠ 数据丢失**。因为 `everysec` 只是"每秒 fsync 一次"，而不是"每条写都 fsync"。进程被 kill 时，**OS 页缓存里的数据还在**，Redis 重启后照样能恢复。
2. 真正会丢数据的场景是**机器断电 / 内核 panic / 容器所在宿主机崩溃**——这时只有 fsync 到盘上的数据还在。
3. 所以"我们开了 AOF 所以不会丢数据"是**不严谨**的说法，面试时要能说清：**AOF everysec 的承诺是"最多丢 1 秒"，前提是机器不断电**。

#### 8.4 想亲眼看到"丢 1 秒"？（进阶）

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET appendfsync everysec
# 写入一批数据后，在 fsync 还没来的那 1 秒窗口内 kill 进程 → 大概率丢失
```

> 进程 kill 不一定丢（上文已解释）。要**稳定复现丢失**，需要模拟掉电（写一个脏的 AOF 尾部）或用 `redis-check-aof` 手动截断文件。实验室环境下，**理解边界比复现更值钱**。

---

### 步骤 9：主从场景下的持久化行为

```bash
# 1) 主从关系
redis-cli -h 127.0.0.1 -p 6380 INFO replication | grep -E 'role|connected_slaves'
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E 'role|master_host|master_port|master_link_status|master_sync_in_progress|slave_repl_offset'
```

**预期观察**：主库 `role:master` + `connected_slaves:1`；从库 `role:slave`、`master_link_status:up`、`master_sync_in_progress:0`。

```bash
# 2) 写数据，确认已同步到从库
redis-cli -h 127.0.0.1 -p 6380 SET lab:persist:repl hello
sleep 1
redis-cli -h 127.0.0.1 -p 6381 GET lab:persist:repl      # 预期：hello
redis-cli -h 127.0.0.1 -p 6381 DBSIZE

# 3) 重启从库（从库重启不影响主库对外服务）
#    Docker: docker compose restart redis-replica
#    Windows: taskkill /F /PID <从库 pid> 然后用同样参数拉起
redis-cli -h 127.0.0.1 -p 6381 DBSIZE                     # 预期：数据还在
redis-cli -h 127.0.0.1 -p 6381 GET lab:persist:repl
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E 'master_link_status|master_sync_in_progress'
```

**预期观察**：从库重启后数据**仍然在**；`master_link_status` 从 `down` 恢复为 `up`，重启瞬间 `master_sync_in_progress` 可能为 1（全量同步中）。

**证明了什么**（这是最容易说错的一题）：
1. 从库重启后数据还在，**有两个原因，别只说一个**：
   - ① 从库自己的持久化文件（AOF/RDB）里有这些数据 → 启动时本地加载；
   - ② 更根本的：主库还在，从库会以主库为准重新同步（partial resync 能续上就增量同步，否则 full resync 全量拉）。
   如果你只说"因为开了 AOF"，面试官追问"那从库挂了 10 分钟，期间主库新增的数据怎么来的？"就答不上来了。
2. **从库的持久化主要是"加速恢复 + 不给主库制造复制断点压力"**，数据一致性的最终保证来自主库，不是从库的磁盘文件。
3. 主库挂了 vs 从库挂了是两种故障：
   - 主库挂了 → 要靠从库 `REPLICAOF NO ONE` 提升为主库（有数据丢失窗口，取决于 `min-replicas-to-write` / `min-replicas-max-lag` 配置）；
   - 从库挂了 → 主库照常服务，从库恢复后重新同步即可。

---

### 步骤 10：换个姿势验证 AOF 与 RDB 的"恢复速度差"

```bash
# 造一批数据，然后比较两种持久化产物的大小
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:*' | wc -l
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET dir
# 对比 dump.rdb 和 appendonlydir 下各文件的大小
```

**预期观察**：RDB（`dump.rdb`）通常**明显小于** AOF 总量；AOF 基础段虽然也是 RDB 格式，但**增量段会随着写入持续变大**。

**证明了什么**：RDB 和 AOF 的取舍是清晰的：

| | RDB | AOF |
|---|---|---|
| 内容 | 某一时刻的**数据快照** | **写命令日志**（7.0 起 base 是快照 + incr 是命令） |
| 体积 | 小（压缩 + 紧凑格式） | 较大，且随写入增长（重写后回收） |
| 写入开销 | 写多时 fork + COW 有毛刺 | 追加写，几乎无阻塞 |
| 恢复速度 | 慢（要重建整个数据集） | 快（重放命令 / 加载 base） |
| 数据丢失 | 最多丢一个快照周期 | `everysec` 最多 1 秒 |
| 可读性 | 二进制，不可读 | 文本命令，可读（incr 段） |

---

## 四、结论（留空表格，自己填）

| 编号 | 我观察到的现象（写具体数值/输出） | 它证明了什么 | 与预期一致？ |
|---|---|---|---|
| P1 | | | |
| P2 | | | |
| P3 | | | |
| P4 | | | |
| P5 | | | |
| P6 | | | |
| P7 | | | |

---

## 五、延伸追问

1. **`appendfsync always` 会不会让"写命令"变慢到不可接受？** 什么业务能接受？（答：always 把 fsync 延迟串进请求 P99；金融/订单写入可以接受，业务缓存不能接受；引出"Redis 官方推荐 everysec"的默认理由）
2. **AOF 重写期间写入的数据会丢吗？** 为什么？（答：不会，重写写的是新 base 段，期间的新命令进 incr 段；引出"重写期间的内存占用 = 老 base + 新 base + COW"）
3. **为什么 7.0 把 AOF 的 base 段改成 RDB 格式？**（答：RDB 格式加载快、体积小；引出 `aof_use_rdb_preamble`）
4. **RDB 的 fork + COW 在什么时候会出问题？**（答：数据大 + 写入频繁 → COW 写放大 + 内存翻倍；引出 `save ""` 关闭自动快照只手动 BGSAVE、或用 `repl-diskless-sync` 的思路）
5. **主从都开 AOF 有什么意义？**（答：从库重启快、少触发全量同步；引出"从库持久化失败不影响主库"）
6. **如果磁盘满了，Redis 会怎样？** 开启 AOF 时写命令会返回错误吗？（答：`aof_last_write_status:err`，写命令报错；引出"磁盘水位监控"）
7. **`CONFIG SET appendonly yes` 之后数据立刻就持久化了吗？**（答：会先做一次 rewrite 生成 base 段，这期间写入正常；引出 `aof_rewrite_in_progress`）

---

## 六、清理

```bash
# 1) 恢复 appendfsync（本实验改过 always / no）
#    还原步骤 1 记录的原值；sqlforge 标准环境的原值就是 everysec
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendfsync
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET appendfsync <步骤1记录的原值>
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET appendfsync        # 预期：等于步骤 1 的原值（sqlforge = everysec）

# 2) 恢复淘汰策略（如果其它实验改过）
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy <步骤1记录的原值>
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy   # 预期：等于步骤 1 的原值（sqlforge = allkeys-lru）

# 3) 删除本实验的 key（SCAN 渐进遍历，不要用 KEYS）
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:persist:*' | xargs -r redis-cli -h 127.0.0.1 -p 6380 DEL
redis-cli -h 127.0.0.1 -p 6380 --scan --pattern 'lab:persist:*'   # 预期：无输出

# 3b) 删掉步骤 4 redis-benchmark 留下的随机键（SET 测试固定用这个 key 名）
redis-cli -h 127.0.0.1 -p 6380 DEL key:__rand_int__

# 4) 确认实例健康（尤其如果中途重启过）
redis-cli -h 127.0.0.1 -p 6380 PING
redis-cli -h 127.0.0.1 -p 6380 INFO persistence | grep -E 'loading|rdb_last_bgsave_status|aof_last_write_status'
redis-cli -h 127.0.0.1 -p 6380 INFO replication | grep -E 'role|connected_slaves'
redis-cli -h 127.0.0.1 -p 6381 INFO replication | grep -E 'role|master_link_status'
```

> `CONFIG SET` 只改运行时配置，**实例重启后会回到配置文件里的值**（`everysec` / `allkeys-lru`）——这正是我们要的默认状态。
> 如果你在步骤 8 里重启过实例，确认重启用的是**同一份配置文件**（`dir` / `appenddirname` / `appendfilename` 一致），否则 Redis 会加载不到旧数据。
