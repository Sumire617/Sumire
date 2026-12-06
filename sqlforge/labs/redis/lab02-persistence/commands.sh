#!/usr/bin/env bash
# ============================================================================
# Lab 02：RDB / AOF 持久化对比与故障恢复
# 用法：bash commands.sh          （Git Bash / WSL）
#
# ⚠️ 本实验会改运行时配置（appendfsync / maxmemory-policy），清理段会复原。
# ⚠️ 步骤 8、9 涉及**杀进程重启实例**，脚本里默认注释掉，需要你手动执行——
#    原因：重启命令取决于你的部署方式（Docker / Windows 服务 / 裸进程），
#    写死在脚本里容易误杀或起不来。
# ============================================================================
set -uo pipefail

# ---- 连接参数 -------------------------------------------------------------
# RCLI='E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-cli.exe -h 127.0.0.1 -p 6380'
RCLI="${RCLI:-redis-cli -h 127.0.0.1 -p 6380}"
RCLI_S="${RCLI_S:-redis-cli -h 127.0.0.1 -p 6381}"
BENCH="${BENCH:-redis-benchmark -h 127.0.0.1 -p 6380}"
KEY_PREFIX="lab:"

echo "==> 环境自检"
$RCLI PING
$RCLI INFO server | grep -E 'redis_version|process_id|config_file'
$RCLI INFO replication | grep -E 'role|connected_slaves'

# ===== 步骤 1：配置全景 =====
# 预期：save "3600 1 300 100 60 10000"；appendonly yes；appendfsync everysec；
#       appenddirname appendonlydir；dbfilename dump.rdb
# 记录原值（清理段要还原，避免把实例改成你没验证过的配置）
ORIG_FSYNC=$($RCLI CONFIG GET appendfsync | tail -n 1 | tr -d '\r')
ORIG_POLICY=$($RCLI CONFIG GET maxmemory-policy | tail -n 1 | tr -d '\r')
echo "原值 ORIG_FSYNC=$ORIG_FSYNC  ORIG_POLICY=$ORIG_POLICY   (sqlforge 标准环境：everysec / allkeys-lru)"
$RCLI CONFIG GET save
$RCLI CONFIG GET appendonly appendfsync appendfilename appenddirname
$RCLI CONFIG GET dbfilename dir maxmemory maxmemory-policy
$RCLI INFO persistence

# ===== 步骤 2：写入 -> AOF 实时增长 =====
# 预期：aof_current_size 增长，aof_base_size 不变
$RCLI SET "${KEY_PREFIX}persist:k1" v1
$RCLI RPUSH "${KEY_PREFIX}persist:list" a b c
$RCLI INCR "${KEY_PREFIX}persist:counter"
$RCLI INFO persistence | grep -E 'aof_current_size|aof_base_size'
$RCLI DBSIZE

# ===== 步骤 3：手动 BGSAVE =====
# 预期：rdb_bgsave_in_progress 先 1 后 0；rdb_last_bgsave_status ok；
#       LASTSAVE 变成新时间戳；rdb_changes_since_last_save 归 0
echo "LASTSAVE(before)=$($RCLI LASTSAVE)"
$RCLI BGSAVE
$RCLI INFO persistence | grep -E 'rdb_bgsave_in_progress|rdb_current_bgsave_time_sec'
sleep 1
$RCLI INFO persistence | grep -E 'rdb_bgsave_in_progress|rdb_last_bgsave_status|rdb_last_save_time|rdb_changes_since_last_save'
echo "LASTSAVE(after)=$($RCLI LASTSAVE)"

# ===== 步骤 4：appendfsync 三档写入延迟差 =====
# 预期（本机实测量级）：
#   always   ~4.5k rps  p50 ~4.1ms
#   everysec ~8.8k rps  p50 ~1.7ms
#   no       ~10.2k rps p50 ~1.5ms
# 每一档跑完立刻改回 everysec
for p in always everysec no; do
  $RCLI CONFIG SET appendfsync "$p"
  printf 'appendfsync=%-9s ' "$p"
  $BENCH -t set -n 30000 -c 20 -q 2>/dev/null | grep 'requests per second' | tail -1
done
$RCLI CONFIG SET appendfsync everysec
$RCLI CONFIG GET appendfsync          # 预期 everysec

# ===== 步骤 5：BGREWRITEAOF 前后大小变化 =====
# 预期：aof_rewrites +1；aof_last_bgrewrite_status ok；aof_current_size 通常变小
$RCLI INFO persistence | grep -E 'aof_base_size|aof_current_size|aof_rewrites'
$RCLI BGREWRITEAOF
$RCLI INFO persistence | grep -E 'aof_rewrite_in_progress|aof_rewrites'
sleep 2
$RCLI INFO persistence | grep -E 'aof_base_size|aof_current_size|aof_last_bgrewrite_status|aof_rewrites|aof_last_rewrite_time_sec'

# ===== 步骤 6：看清 AOF 文件结构（7.0 多段式）=====
# 预期：dir 下有 dump.rdb + appendonlydir/{manifest, *.base.rdb, *.incr.aof}
# 本机实例的 dir 指向 sqlforge/.runtime/redis，可直接看：
#   ls -l .runtime/redis/appendonlydir
#   cat .runtime/redis/appendonlydir/appendonly.aof.manifest
$RCLI CONFIG GET dir appenddirname appendfilename dbfilename
# Docker 部署看容器内路径：
#   docker compose exec redis ls -l /data/appendonlydir
#   docker compose exec redis cat /data/appendonlydir/appendonly.aof.manifest
# manifest 内容形如：
#   file appendonly.aof.2.base.rdb seq 2 type b
#   file appendonly.aof.2.incr.aof seq 2 type i

# ===== 步骤 7：redis-check-rdb / redis-check-aof 校验 =====
# 把下面的 <dir> 换成步骤 6 里 CONFIG GET dir 读到的实际路径
# Windows 全路径：E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-check-rdb.exe
# 预期（RDB）："[offset 135] \o/ RDB looks OK! \o/" + "[info] N keys read"
# 预期（AOF）："All AOF files and manifest are valid"
# redis-check-rdb.exe "<dir>/dump.rdb"
# redis-check-aof.exe "<dir>/appendonlydir/appendonly.aof.manifest"
# 修复（会改文件，先备份！）：
# redis-check-aof.exe --fix "<dir>/appendonlydir/appendonly.aof.manifest"

# ===== 步骤 8：模拟"进程被杀后重启"（手动执行，默认注释）=====
# 8.1 记录基准
# $RCLI SET "${KEY_PREFIX}persist:crash" "written-before-kill"
# $RCLI DBSIZE
# $RCLI INFO server | grep process_id
#
# 8.2 杀进程
#   本项目实例（推荐）：按启动参数精确匹配，不会误杀本机其它 Redis
#     powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='redis-server.exe'\" | Where-Object { $_.CommandLine -like '*redis-master.conf*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
#   Docker:  docker compose kill redis      （等价 SIGKILL；若被 restart 策略自动拉起，先 docker compose stop redis）
#
# 8.3 重启后验证
#   本项目实例：pwsh -File scripts/start-local.ps1
#              （会按 scripts/local/redis-master.conf 重新拉起，dir / appenddirname 保持不变）
#   Docker:  docker compose start redis
# $RCLI PING
# $RCLI DBSIZE                              # 预期：与杀之前一致
# $RCLI GET "${KEY_PREFIX}persist:crash"    # 预期：有值
# $RCLI INFO persistence | grep -E 'loading|rdb_last_bgsave_status|aof_last_write_status'
#   预期：loading:0；aof_last_write_status:ok
#   启动日志（本机实例）：grep -E 'loading|DB loaded' .runtime/redis/redis.log

# ===== 步骤 9：主从场景下的持久化（手动执行，默认注释）=====
# 9.1 看复制状态
# $RCLI INFO replication | grep -E 'role|connected_slaves'
# $RCLI_S INFO replication | grep -E 'role|master_host|master_link_status|master_sync_in_progress|slave_repl_offset'
#   预期：主 role:master connected_slaves:1；从 role:slave master_link_status:up
#
# 9.2 写数据并确认已同步
# $RCLI SET "${KEY_PREFIX}persist:repl" hello
# sleep 1
# $RCLI_S GET "${KEY_PREFIX}persist:repl"    # 预期：hello
# $RCLI_S DBSIZE
#
# 9.3 重启从库
#   本项目实例：先按 redis-replica.conf 匹配杀掉从库进程，再 pwsh -File scripts/start-local.ps1
#   Docker: docker compose restart redis-replica
# $RCLI_S DBSIZE                            # 预期：数据仍在
# $RCLI_S GET "${KEY_PREFIX}persist:repl"    # 预期：hello
# $RCLI_S INFO replication | grep -E 'master_link_status|master_sync_in_progress'
#   预期：master_link_status 从 down 恢复为 up；同步瞬间 master_sync_in_progress 可能为 1

# ===== 步骤 10：RDB 与 AOF 体积对比 =====
# 预期：dump.rdb 明显小于 AOF 总量；incr 段随写入持续变大
$RCLI --scan --pattern "${KEY_PREFIX}persist:*" | wc -l
$RCLI CONFIG GET dir
# 对比文件大小（按你的 dir 调整）：
#   ls -l <dir>/dump.rdb <dir>/appendonlydir/

# ===== 清理 =====
# 1) 恢复 appendfsync（本实验改过 always / no）
#    sqlforge 标准环境的原值就是 everysec；这里还原的是步骤 1 记录的 ORIG_FSYNC
$RCLI CONFIG SET appendfsync "$ORIG_FSYNC"
$RCLI CONFIG GET appendfsync              # 预期：等于 ORIG_FSYNC（sqlforge 环境 = everysec）

# 2) 恢复淘汰策略（sqlforge 标准环境 = allkeys-lru）
$RCLI CONFIG SET maxmemory-policy "$ORIG_POLICY"
$RCLI CONFIG GET maxmemory-policy         # 预期：等于 ORIG_POLICY（sqlforge 环境 = allkeys-lru）

# 3) 删除本实验的 key（SCAN 渐进遍历；KEYS * 会阻塞主线程）
$RCLI --scan --pattern "${KEY_PREFIX}persist:*" | xargs -r $RCLI DEL
$RCLI --scan --pattern "${KEY_PREFIX}persist:*"   # 预期：无输出

# 4) 确认实例健康
$RCLI PING
$RCLI INFO persistence | grep -E 'loading|rdb_last_bgsave_status|aof_last_write_status'
$RCLI INFO replication | grep -E 'role|connected_slaves'
$RCLI_S INFO replication | grep -E 'role|master_link_status'

echo "==> Lab 02 清理完成"
