<#
.SYNOPSIS
    停止 sqlforge 实验环境。

.DESCRIPTION
    按 **监听端口** 精确匹配目标进程（3307/3308/6380/6381），
    并额外按 mysqld 的 --defaults-file 参数匹配。
    因此绝对不会碰到本机 3306 上的 MySQL 服务与 6379 上的 Redis。

.EXAMPLE
    pwsh -File scripts/stop-local.ps1
#>
[CmdletBinding()]
param([switch]$Quiet)

$ErrorActionPreference = 'Continue'

$Root    = Split-Path -Parent $PSScriptRoot
$Runtime = Join-Path $Root '.runtime'
$LocalDir = Join-Path $Root 'scripts\local'

function Write-Step($msg) { if (-not $Quiet) { Write-Host "==> $msg" -ForegroundColor Cyan } }

# 1) 按端口找目标进程
$TargetPorts = @(3307, 3308, 6380, 6381)
$pids = @()
try {
    $conns = Get-NetTCPConnection -State Listen -ErrorAction Stop |
             Where-Object { $_.LocalPort -in $TargetPorts }
    $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
} catch {
    Write-Step "无法读取端口占用（跳过端口匹配）"
}

# 2) 按 mysqld 启动参数补匹配（进程刚起、还没监听的场景）
foreach ($cnf in @('mysql-master.cnf', 'mysql-replica.cnf')) {
    $needle = (Join-Path $LocalDir $cnf)
    Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$needle*" } |
        ForEach-Object { $pids += $_.ProcessId }
}
$pids = $pids | Sort-Object -Unique

if (-not $pids) {
    Write-Step "没有找到 sqlforge 相关进程，环境已是停止状态"
    exit 0
}

foreach ($id in $pids) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    Write-Step "停止 $($proc.Name) (PID $id)"
    try {
        Stop-Process -Id $id -Force -ErrorAction Stop
    } catch {
        Write-Host "    [!] 停止失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

Start-Sleep -Seconds 2

# 3) 校验端口确实释放
$left = @()
try {
    $left = Get-NetTCPConnection -State Listen -ErrorAction Stop |
            Where-Object { $_.LocalPort -in $TargetPorts }
} catch { }

if ($left) {
    Write-Step "仍有端口被占用：$($left.LocalPort -join ', ')"
} else {
    Write-Step "已停止。数据仍保留在 $Runtime，重启后继续使用；彻底重置用 start-local.ps1 -Reset"
}
