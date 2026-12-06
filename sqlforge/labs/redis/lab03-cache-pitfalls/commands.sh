#!/usr/bin/env bash
# ============================================================================
# Lab 03：缓存三大问题复现（穿透 / 击穿 / 雪崩）+ 缓存一致性
# 用法：bash commands.sh          （Git Bash / WSL）
#
# 说明：
#  - 所有模拟业务的 GET 都加 --no-raw，否则 redis-cli 打印的"(nil)"和空字符串
#    都是空行，无法区分"缓存未命中"和"缓存了空值"。
#  - MONITOR / --latency 是前台持续输出，脚本里不自动跑（请另开终端手动跑）。
# ============================================================================
set -uo pipefail

# ---- 连接参数 -------------------------------------------------------------
# RCLI='E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-cli.exe -h 127.0.0.1 -p 6380'
RCLI="${RCLI:-redis-cli -h 127.0.0.1 -p 6380}"
KEY_PREFIX="lab:"

echo "==> 环境自检"
$RCLI PING

# ---- 模拟业务逻辑：先查缓存，未命中就查 DB --------------------------------
# DB 用 echo 代替（真接 MySQL 就把 echo 换成 mysql 查询命令）
get_or_db() {
  local key="$1"
  local v
  v=$($RCLI --no-raw GET "$key" 2>/dev/null)
  if [ "$v" = "(nil)" ]; then
    echo "DB-HIT    key=$key   (缓存未命中 -> 打 DB)"
  else
    echo "CACHE-HIT key=$key   value=$v"
  fi
}

# ---- 工具：取当前统计值 ---------------------------------------------------
stat_get() { $RCLI INFO stats | tr -d '\r' | awk -F: "/^$1:/{print \$2}"; }
cmdstat_get_calls() { $RCLI INFO commandstats | tr -d '\r' | awk -F: '/^cmdstat_get:/{print $2}' | tr ',' '\n' | awk -F= '/^calls=/{print $2}'; }

# ===== 步骤 1：基线 + 打开仪表盘 =====
# 预期：cmdstat_get:calls=...（累积计数）；expired_keys=...（累积过期数）
$RCLI INFO stats | grep -E 'keyspace_hits|keyspace_misses|expired_keys'
$RCLI INFO commandstats | grep cmdstat_get
$RCLI INFO keyspace
$RCLI SLOWLOG GET 5
# 另开终端持续观察延迟（脚本里不跑）：
#   redis-cli -h 127.0.0.1 -p 6380 --latency
#   redis-cli -h 127.0.0.1 -p 6380 --latency-history
# 另开终端看命令流（会拖慢实例，慎用）：
#   redis-cli -h 127.0.0.1 -p 6380 MONITOR

# ===== 步骤 2：穿透复现（查不存在的 key）=====
# 预期：cmdstat_get:calls +100；keyspace_misses +100；EXISTS=0
$RCLI DEL "${KEY_PREFIX}cache:notexist"
echo "--- 基线 ---"
echo "cmdstat_get.calls=$(cmdstat_get_calls)  keyspace_misses=$(stat_get keyspace_misses)"
for i in $(seq 1 100); do get_or_db "${KEY_PREFIX}cache:notexist" > /dev/null; done
echo "--- 穿透 100 次之后 ---"
echo "cmdstat_get.calls=$(cmdstat_get_calls)  keyspace_misses=$(stat_get keyspace_misses)"
echo "EXISTS=$($RCLI EXISTS "${KEY_PREFIX}cache:notexist")   # 预期 0（缓存里根本没有它）"

# ===== 步骤 3：穿透解法一 —— 空值缓存（负缓存）=====
# 预期：GET 返回 ""（不是 (nil)）；TTL 1~60；keyspace_hits +100，misses 不再涨
$RCLI SET "${KEY_PREFIX}cache:notexist" "" EX 60
echo "GET -> [$($RCLI --no-raw GET "${KEY_PREFIX}cache:notexist")]   # 预期 []（空串，非 (nil)）"
echo "TTL -> $($RCLI TTL "${KEY_PREFIX}cache:notexist")"
before_hits=$(stat_get keyspace_hits)
for i in $(seq 1 100); do get_or_db "${KEY_PREFIX}cache:notexist" > /dev/null; done
echo "keyspace_hits: $before_hits -> $(stat_get keyspace_hits)   # 预期 +100"

# ===== 步骤 4：穿透解法二 —— 布隆过滤器模拟（SETBIT/GETBIT）=====
BLOOM_KEY="${KEY_PREFIX}cache:bloom"
BLOOM_BITS=100000
bloom_hash() { local h; h=$(printf '%s%s' "$1" "$2" | cksum | awk '{print $1}'); echo $(( h % BLOOM_BITS )); }
bloom_add()   { local item="$1" s; for s in 1 2 3; do $RCLI SETBIT "$BLOOM_KEY" "$(bloom_hash "$item" "$s")" 1 > /dev/null; done; }
bloom_maybe() { # 0=可能存在(要查DB)  1=一定不存在(直接拒绝)
  local item="$1" s
  for s in 1 2 3; do
    if [ "$($RCLI GETBIT "$BLOOM_KEY" "$(bloom_hash "$item" "$s")")" = "0" ]; then return 1; fi
  done
  return 0
}
# 把"DB 里真实存在的 id"加进过滤器
for i in $(seq 1 100); do bloom_add "user:$i"; done
echo "布隆过滤器字节数=$($RCLI STRLEN "$BLOOM_KEY")   # 预期 ~12500"
for id in user:1 user:50 user:100 user:9999 user:12345 nonexistent; do
  if bloom_maybe "$id"; then echo "$id -> 可能存在 -> 查 DB"; else echo "$id -> 一定不存在 -> 直接拒绝"; fi
done
# 预期：user:1/50/100 -> 可能存在；user:9999/user:12345/nonexistent -> 一定不存在

# ===== 步骤 5：击穿复现（热点 key 过期瞬间）=====
# 注意 TTL 要大于一批 100 次 redis-cli 往返的耗时（本机约 2 秒），否则第一批跑到一半 key 就过期了
# 预期：第一批 hits +100；第二批 hits=0 misses=100
$RCLI SET "${KEY_PREFIX}cache:hot" v1 EX 5
h0=$(stat_get keyspace_hits); m0=$(stat_get keyspace_misses)
for i in $(seq 1 100); do $RCLI GET "${KEY_PREFIX}cache:hot" > /dev/null; done
echo "批次1(未过期): hits=$(( $(stat_get keyspace_hits) - h0 ))  misses=$(( $(stat_get keyspace_misses) - m0 ))   # 预期 hits=100 misses=0"
sleep 5
echo "TTL -> $($RCLI TTL "${KEY_PREFIX}cache:hot")   # 预期 -2（已过期）"
h1=$(stat_get keyspace_hits); m1=$(stat_get keyspace_misses)
for i in $(seq 1 100); do $RCLI GET "${KEY_PREFIX}cache:hot" > /dev/null; done
echo "批次2(已过期): hits=$(( $(stat_get keyspace_hits) - h1 ))  misses=$(( $(stat_get keyspace_misses) - m1 ))   # 预期 hits=0 misses=100"

# ===== 步骤 6：击穿解法 A —— 互斥锁重建（Lua 原子脚本）=====
# KEYS[1]=缓存key KEYS[2]=锁key ARGV[1]=token ARGV[2]=TTL秒 ARGV[3]=重建值
# 返回 {状态,值}：1=命中 2=未命中且抢到锁(已重建) 3=未命中且没抢到锁
REBUILD_LUA='
local v = redis.call("GET", KEYS[1])
if v then
    return {1, v}
end
local lock = redis.call("SET", KEYS[2], ARGV[1], "NX", "PX", 5000)
if not lock then
    return {3, ""}
end
redis.call("SET", KEYS[1], ARGV[3], "EX", tonumber(ARGV[2]))
redis.call("DEL", KEYS[2])
return {2, ARGV[3]}
'
$RCLI DEL "${KEY_PREFIX}cache:hot" "${KEY_PREFIX}cache:lock"
echo "首次(未命中+抢到锁) -> $($RCLI EVAL "$REBUILD_LUA" 2 "${KEY_PREFIX}cache:hot" "${KEY_PREFIX}cache:lock" tok-1 300 rebuilt-value)"
# 预期：1) 2) rebuilt-value
echo "二次(命中)         -> $($RCLI EVAL "$REBUILD_LUA" 2 "${KEY_PREFIX}cache:hot" "${KEY_PREFIX}cache:lock" tok-2 300 rebuilt-value)"
# 预期：1) rebuilt-value
# 模拟"锁被别人占住"
$RCLI DEL "${KEY_PREFIX}cache:hot"
$RCLI SET "${KEY_PREFIX}cache:lock" other-owner NX PX 5000 > /dev/null
echo "锁被占用           -> $($RCLI EVAL "$REBUILD_LUA" 2 "${KEY_PREFIX}cache:hot" "${KEY_PREFIX}cache:lock" tok-3 300 rebuilt-value)"
# 预期：3) （空）—— 调用方应降级返回旧值

# ===== 步骤 7：击穿解法 B —— 逻辑过期（Lua）=====
# KEYS[1]=缓存hash（field: value / expire_at，expire_at=毫秒时间戳）
# 返回 {是否已逻辑过期(0/1), 值}
LOGICAL_LUA='
local value = redis.call("HGET", KEYS[1], "value")
if not value then
    return {0, ""}
end
local t = redis.call("TIME")
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expireAt = tonumber(redis.call("HGET", KEYS[1], "expire_at") or "0")
local expired = 0
if now >= expireAt then
    expired = 1
end
return {expired, value}
'
NOW=$(date +%s%3N)          # Git Bash 的 GNU date 支持 %3N；BSD date 请用 python3 -c 'import time;print(int(time.time()*1000))'
$RCLI DEL "${KEY_PREFIX}cache:logical"
$RCLI HSET "${KEY_PREFIX}cache:logical" value v1 expire_at $((NOW - 1000))
echo "已逻辑过期 -> $($RCLI EVAL "$LOGICAL_LUA" 1 "${KEY_PREFIX}cache:logical")"
# 预期：1) v1  （能读到旧值，但标记为已过期，可触发后台重建）
$RCLI HSET "${KEY_PREFIX}cache:logical" expire_at $((NOW + 60000))
echo "未过期     -> $($RCLI EVAL "$LOGICAL_LUA" 1 "${KEY_PREFIX}cache:logical")"
# 预期：0) v1

# ===== 步骤 8：雪崩复现（批量相同 TTL）=====
# 预期：INFO keyspace 里 expires=1000；过期后 expired_keys 一次性跳增 1000
$RCLI --scan --pattern "${KEY_PREFIX}cache:snow:*" | xargs -r $RCLI DEL
for i in $(seq 1 1000); do printf 'SET %s%s:%d v%d EX 60\r\n' "$KEY_PREFIX" "cache:snow" "$i" "$i"; done \
  | $RCLI --pipe > /dev/null
$RCLI INFO keyspace            # 预期：expires=1000
e0=$(stat_get expired_keys)
echo "expired_keys 基线=$e0   （等 60s 后再看，会一次性跳增 ~1000）"
# 观察延迟请另开终端提前跑：redis-cli -h 127.0.0.1 -p 6380 --latency-history

# ===== 步骤 9：雪崩解法 —— TTL 加随机抖动 =====
# 预期：同样 1000 个 key，但 TTL 分散在 60~70
$RCLI --scan --pattern "${KEY_PREFIX}cache:jitter:*" | xargs -r $RCLI DEL
for i in $(seq 1 1000); do
  ttl=$((60 + RANDOM % 11))
  printf 'SET %s%s:%d v%d EX %d\r\n' "$KEY_PREFIX" "cache:jitter" "$i" "$i" "$ttl"
done | $RCLI --pipe > /dev/null
$RCLI INFO keyspace            # 预期：expires=1000
# 看 TTL 是否分散
$RCLI --scan --pattern "${KEY_PREFIX}cache:jitter:*" | head -5 | while read -r k; do
  printf '%s TTL=%s\n' "$k" "$($RCLI TTL "$k")"
done
# 预期：TTL 各不相同（60~70），而不是全一样

# ===== 步骤 10：缓存一致性时序（推演 + 双删脚本）=====
# 见 README 的时序图。实操：先删缓存，再更新DB，延迟后再删一次
$RCLI SET "${KEY_PREFIX}cache:cons" old
echo "--- 方案B 危险窗口演示：删缓存后，别的线程把旧值写回来 ---"
$RCLI DEL "${KEY_PREFIX}cache:cons"
get_or_db "${KEY_PREFIX}cache:cons" > /dev/null     # 模拟读线程 miss -> 回源(拿到旧值) -> 写回缓存
$RCLI SET "${KEY_PREFIX}cache:cons" old               # 模拟读线程把旧值写回缓存
echo "缓存里的值 -> $($RCLI --no-raw GET "${KEY_PREFIX}cache:cons")   # 预期 old（旧值被写回）"
echo "延迟双删的落地命令："
echo "  DEL ${KEY_PREFIX}cache:cons"
echo "  <UPDATE DB ...>"
echo "  sleep 0.5"
echo "  DEL ${KEY_PREFIX}cache:cons"

# ===== 步骤 11：监控体检 =====
$RCLI INFO commandstats
$RCLI INFO stats | grep -E 'keyspace_hits|keyspace_misses|expired_keys|evicted_keys'
$RCLI SLOWLOG GET 10
$RCLI INFO keyspace

# ===== 清理 =====
$RCLI --scan --pattern "${KEY_PREFIX}cache:*" | xargs -r $RCLI DEL
$RCLI --scan --pattern "${KEY_PREFIX}cache:*"   # 预期：无输出
$RCLI DBSIZE
# 本实验不改运行时配置；若你为观察改过淘汰策略，请复原：
$RCLI CONFIG SET maxmemory-policy allkeys-lru
$RCLI CONFIG GET maxmemory-policy

echo "==> Lab 03 清理完成"
