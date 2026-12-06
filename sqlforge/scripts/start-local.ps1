<#
.SYNOPSIS
    启动 sqlforge 本机实验环境（MySQL 主从 + Redis 主从）。

.DESCRIPTION
    端口分配（刻意避开本机已有的 3306 MySQL 服务）：
      MySQL 主 3307 / MySQL 从 3308 / Redis 主 6380 / Redis 从 6381

    幂等：重复执行不会重复初始化；数据灌完后再次执行只做健康检查。

.EXAMPLE
    pwsh -File scripts/start-local.ps1
    pwsh -File scripts/start-local.ps1 -Reset        # 清空 .runtime 从头再来
    pwsh -File scripts/start-local.ps1 -SkipSeed    # 只建表不灌百万级数据
#>
[CmdletBinding()]
param(
    [switch]$Reset,
    [switch]$SkipSeed,
    [switch]$NoReplica
)

$ErrorActionPreference = 'Stop'

$Root     = Split-Path -Parent $PSScriptRoot
$Runtime  = Join-Path $Root '.runtime'
$LocalDir = Join-Path $Root 'scripts\local'

$MySQLHome = if ($env:DBLAB_MYSQL_HOME) { $env:DBLAB_MYSQL_HOME } else { 'E:\Navicat\mysql\mysql-9.2.0-winx64' }
$RedisHome = if ($env:DBLAB_REDIS_HOME) { $env:DBLAB_REDIS_HOME } else { 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service' }

$MySQLExe    = Join-Path $MySQLHome 'bin\mysql.exe'
$MySQLDaemon = Join-Path $MySQLHome 'bin\mysqld.exe'
$RedisExe    = Join-Path $RedisHome 'redis-server.exe'

foreach ($p in @($MySQLExe, $MySQLDaemon, $RedisExe)) {
    if (-not (Test-Path $p)) { throw "找不到可执行文件：$p （可用环境变量 DBLAB_MYSQL_HOME / DBLAB_REDIS_HOME 指定路径）" }
}

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    [OK] $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "    [!] $msg"  -ForegroundColor Yellow }

function Start-Detached {
    # 用 WMI 创建进程：完全不继承父进程的 stdout/stderr 句柄，
    # 否则在终端里跑本脚本时，外层 shell 会一直等不到管道 EOF（表现为脚本"卡住"）。
    param([string]$FilePath, [string]$Arguments, [string]$WorkingDirectory)
    $cmdLine = '"{0}" {1}' -f $FilePath, $Arguments
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine     = $cmdLine
        CurrentDirectory = $WorkingDirectory
    }
    if ($r.ReturnValue -ne 0) {
        throw "启动失败：$FilePath（Win32_Process.Create 返回 $($r.ReturnValue)）"
    }
    return $r.ProcessId
}

function Test-Port {
    param([int]$Port, [int]$TimeoutSec = 90)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $c = New-Object System.Net.Sockets.TcpClient
            $c.Connect('127.0.0.1', $Port)
            $c.Close()
            return $true
        } catch { Start-Sleep -Milliseconds 400 }
    }
    return $false
}

function Ensure-RootPassword {
    param([int]$Port = 3307)
    # 已有密码？
    & $MySQLExe '--host=127.0.0.1' "--port=$Port" '--user=root' '--password=root123456' '--execute=SELECT 1' 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { return }
    # 空密码（首次初始化）→ 设置成统一密码
    & $MySQLExe '--host=127.0.0.1' "--port=$Port" '--user=root' '--execute=SELECT 1' 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
        & $MySQLExe '--host=127.0.0.1' "--port=$Port" '--user=root' "--execute=ALTER USER 'root'@'localhost' IDENTIFIED BY 'root123456';" 2>&1 | Out-Null
        Write-Ok "端口 $Port 的 root 密码已设为 root123456"
        return
    }
    throw "无法登录 127.0.0.1:$Port 上的 root 账号"
}

function Invoke-MySql {
    param([string]$Sql, [int]$Port = 3307, [string]$User = 'root', [string]$Password = 'root123456')
    # 必须用长参数形式：PowerShell 会把紧凑写法 -h127.0.0.1 拆成 -h127，导致连不上
    $a = @('--default-character-set=utf8mb4', "--host=127.0.0.1", "--port=$Port", "--user=$User")
    if ($Password) { $a += "--password=$Password" }
    $a += @('--execute', $Sql)
    $out = & $MySQLExe @a 2>&1
    if ($LASTEXITCODE -ne 0) { throw "MySQL 执行失败: $Sql`n$out" }
    return $out
}

if ($Reset -and (Test-Path $Runtime)) {
    Write-Step "重置运行环境（删除 $Runtime）"
    & (Join-Path $PSScriptRoot 'stop-local.ps1') -Quiet
    Remove-Item -Recurse -Force $Runtime
}

Write-Step "准备运行目录"
$dirs = @(
    "$Runtime\mysql\data", "$Runtime\mysql\tmp", "$Runtime\mysql\binlog",
    "$Runtime\mysql-replica\data", "$Runtime\mysql-replica\tmp", "$Runtime\mysql-replica\binlog",
    "$Runtime\redis", "$Runtime\redis-replica"
)
foreach ($d in $dirs) { if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null } }
Write-Ok "运行目录就绪：$Runtime"

# ---------------------------------------------------------------- MySQL 主库
$masterCnf = Join-Path $LocalDir 'mysql-master.cnf'
if (Test-Port 3307 -TimeoutSec 2) {
    Write-Ok "MySQL 主库已在 3307 运行，跳过启动"
} else {
    if (-not (Test-Path "$Runtime\mysql\data\ibdata1")) {
        Write-Step "初始化 MySQL 数据目录（首次约 10~30 秒）"
        & $MySQLDaemon "--defaults-file=$masterCnf" --initialize-insecure --console 2>&1 | ForEach-Object { Write-Host "    $_" }
        if ($LASTEXITCODE -ne 0) { throw 'MySQL 初始化失败' }
        Write-Ok "数据目录初始化完成"
    }
    Write-Step "启动 MySQL 主库 (3307)"
    Start-Detached -FilePath $MySQLDaemon -Arguments "--defaults-file=$masterCnf" -WorkingDirectory $Runtime | Out-Null
    if (-not (Test-Port 3307 -TimeoutSec 120)) {
        Write-Warn2 "MySQL 主库 120 秒内未就绪，日志：$Runtime\mysql\error.log"
        throw 'MySQL 主库启动失败'
    }
    Write-Ok "MySQL 主库已就绪 (3307)"
}

# 首次启动时 root 密码为空，需要设置
Write-Step "确保 root 密码与实验数据"
Ensure-RootPassword -Port 3307

if (-not $SkipSeed) {
    Write-Step "执行初始化脚本（建表 + 百万级数据，首次约 30~90 秒）"
    $sqlPath = (Join-Path $Root 'scripts\init-mysql.sql') -replace '\\', '/'
    Invoke-MySql -Sql "source $sqlPath" | Out-Null
    Write-Ok "表结构与测试数据就绪"
} else {
    Write-Step "执行初始化脚本（跳过数据灌入）"
    $sqlPath = (Join-Path $Root 'scripts\init-mysql.sql') -replace '\\', '/'
    Invoke-MySql -Sql "source $sqlPath" | Out-Null
    Write-Ok "表结构就绪（无百万级数据）"
}

# ---------------------------------------------------------------- MySQL 从库
if (-not $NoReplica) {
    $replicaCnf = Join-Path $LocalDir 'mysql-replica.cnf'
    if (Test-Port 3308 -TimeoutSec 2) {
        Write-Ok "MySQL 从库已在 3308 运行"
    } else {
        if (-not (Test-Path "$Runtime\mysql-replica\data\ibdata1")) {
            Write-Step "初始化 MySQL 从库数据目录"
            & $MySQLDaemon "--defaults-file=$replicaCnf" --initialize-insecure --console 2>&1 | ForEach-Object { Write-Host "    $_" }
            if ($LASTEXITCODE -ne 0) { throw 'MySQL 从库初始化失败' }
        }
        Write-Step "启动 MySQL 从库 (3308)"
        Start-Detached -FilePath $MySQLDaemon -Arguments "--defaults-file=$replicaCnf" -WorkingDirectory $Runtime | Out-Null
        if (-not (Test-Port 3308 -TimeoutSec 120)) { throw 'MySQL 从库启动失败' }
        Write-Ok "MySQL 从库已就绪 (3308)"
    }
    Ensure-RootPassword -Port 3308

    Write-Step "配置主从复制（GTID + 自动定位）"
    Invoke-MySql -Port 3308 -Sql @"
STOP REPLICA;
RESET REPLICA ALL;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='127.0.0.1', SOURCE_PORT=3307,
  SOURCE_USER='repl', SOURCE_PASSWORD='repl123456',
  SOURCE_AUTO_POSITION=1, GET_SOURCE_PUBLIC_KEY=1;
START REPLICA;
"@ | Out-Null

    Start-Sleep -Seconds 2
    # 复制配好之后再上只读锁：super_read_only 会连 root 的写操作一起挡掉
    Invoke-MySql -Port 3308 -Sql "SET GLOBAL read_only=ON; SET GLOBAL super_read_only=ON;" | Out-Null

    $status = Invoke-MySql -Port 3308 -Sql "SHOW REPLICA STATUS\G"
    $io = ($status | Select-String 'Replica_IO_Running').ToString()
    $sql = ($status | Select-String 'Replica_SQL_Running').ToString()
    Write-Ok "复制状态 $io / $sql"
}

# ---------------------------------------------------------------- Redis
$redisMaster = 'redis-master.conf'
if (Test-Port 6380 -TimeoutSec 2) {
    Write-Ok "Redis 主库已在 6380 运行"
} else {
    Write-Step "启动 Redis 主库 (6380)"
    # 注意：Redis 是 msys2 构建，命令行上的绝对路径会被拼成 /cygdrive/<cwd>/<参数> 导致找不到文件。
    # 因此把工作目录设为配置文件所在目录，只传文件名。
    Start-Detached -FilePath $RedisExe -Arguments $redisMaster -WorkingDirectory $LocalDir | Out-Null
    if (-not (Test-Port 6380 -TimeoutSec 30)) {
        Write-Warn2 "Redis 主库启动失败，日志：$Runtime\redis\redis.log"
        throw 'Redis 主库启动失败'
    }
    Write-Ok "Redis 主库已就绪 (6380)"
}

if (-not $NoReplica) {
    $redisReplica = 'redis-replica.conf'
    if (Test-Port 6381 -TimeoutSec 2) {
        Write-Ok "Redis 从库已在 6381 运行"
    } else {
        Write-Step "启动 Redis 从库 (6381)"
        Start-Detached -FilePath $RedisExe -Arguments $redisReplica -WorkingDirectory $LocalDir | Out-Null
        if (-not (Test-Port 6381 -TimeoutSec 30)) { throw 'Redis 从库启动失败' }
        Write-Ok "Redis 从库已就绪 (6381)"
    }
}

Write-Host ""
Write-Host "环境就绪：" -ForegroundColor Green
Write-Host "  MySQL 主  mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab"
Write-Host "  MySQL 从  mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab"
Write-Host "  Redis 主  redis-cli -h 127.0.0.1 -p 6380"
Write-Host "  Redis 从  redis-cli -h 127.0.0.1 -p 6381"
Write-Host "  停止环境  pwsh -File scripts/stop-local.ps1"
