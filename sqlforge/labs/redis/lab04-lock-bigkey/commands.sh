#!/usr/bin/env bash
# ============================================================================
# Lab 04：分布式锁与大 key 治理
# 用法：bash commands.sh          （Git Bash / WSL）
#
# ⚠️ 本实验会造大 key（约 2MB 内存）和改 slowlog 阈值，清理段会复原。
# ⚠️ 本环境 maxmemory=128mb + allkeys-lru：造大 key 可能挤掉别的 key，
#    造之前先记 DBSIZE，造完对一下。
# ============================================================================
set -uo pipefail

# ---- 连接参数 -------------------------------------------------------------
# RCLI='E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-cli.exe -h 127.0.0.1 -p 6380'
RCLI="${RCLI:-redis-cli -h 127.0.0.1 -p 6380}"
KEY_PREFIX="lab:"

echo "==> 环境自检"
$RCLI PING
echo "造 key 前 DBSIZE=$($RCLI DBSIZE)"

# ---- 工具：RESP 协议生成器（--pipe 只认 RESP）-----------------------------
resp_cmd() {
  local cmd="$1"; shift
  local args=("$@")
  printf '*%d\r\n' "$(( ${#args[@]} + 1 ))"
  printf '$%d\r\n%s\r\n' "${#cmd}" "$cmd"
  local a
  for a in "${args[@]}"; do printf '$%d\r\n%s\r\n' "${#a}" "$a"; done
}

# ---- Lua 脚本 --------------------------------------------------------------
# 安全释放锁：只有 token 匹配才删
UNLOCK_LUA='
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
end
return 0
'
# 看门狗续期：只有 token 匹配才延长 TTL
RENEW_LUA='
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
'
# fencing token：分配单调递增 token 并加锁
FENCE_LUA='
local token = redis.call("INCR", KEYS[1])
local value = tostring(token) .. ":" .. ARGV[1]
local ok = redis.call("SET", KEYS[2], value, "NX", "PX", tonumber(ARGV[2]))
if not ok then
    return {0, redis.call("GET", KEYS[2]) or ""}
end
return {1, value}
'
# 令牌桶限流
TOKEN_BUCKET_LUA='
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
if rate <= 0 then rate = 1 end
local bucket = redis.call("HMGET", KEYS[1], "tokens", "last")
local tokens = tonumber(bucket[1])
local last = tonumber(bucket[2])
if tokens == nil then tokens = capacity end
if last == nil then last = now end
local delta = (now - last) / 1000
if delta < 0 then delta = 0 end
tokens = math.min(capacity, tokens + delta * rate)
local allowed = 0
if tokens >= cost then
    tokens = tokens - cost
    allowed = 1
end
redis.call("HSET", KEYS[1], "tokens", tostring(tokens), "last", tostring(now))
redis.call("PEXPIRE", KEYS[1], math.ceil(capacity / rate * 1000) + 1000)
if allowed == 1 then
    return {1, tostring(tokens)}
end
return {0, tostring(tokens)}
'
# 幂等去重：打标记 + 写结果 原子完成
DEDUP_LUA='
local ttl = tonumber(ARGV[3] or "3600")
local first = redis.call("SET", KEYS[1], ARGV[1], "NX", "EX", ttl)
if not first then
    return {0, redis.call("GET", KEYS[2]) or ""}
end
redis.call("SET", KEYS[2], ARGV[2], "EX", ttl)
return {1, ARGV[2]}
'
# 渐进删除大 hash
PROGDEL_LUA='
local limit = tonumber(ARGV[1] or "1000")
local deleted = 0
local cursor = "0"
repeat
    local res = redis.call("HSCAN", KEYS[1], cursor, "COUNT", 200)
    cursor = res[1]
    local kv = res[2]
    for i = 1, #kv, 2 do
        redis.call("HDEL", KEYS[1], kv[i])
        deleted = deleted + 1
    end
until cursor == "0" or deleted >= limit
return deleted
'

# ===== 步骤 1：错误实现 —— SETNX 后进程崩溃，锁永久占用 =====
# 预期：SETNX -> 1；TTL -> -1（永不过期）；第二次 SETNX -> 0（永远抢不到）
$RCLI DEL "${KEY_PREFIX}lock:order:1001"
$RCLI SETNX "${KEY_PREFIX}lock:order:1001" "owner-A"
$RCLI TTL "${KEY_PREFIX}lock:order:1001"                 # 预期 -1
$RCLI SETNX "${KEY_PREFIX}lock:order:1001" "owner-B"     # 预期 0
$RCLI GET "${KEY_PREFIX}lock:order:1001"                 # 预期 owner-A
echo "--- 手动解开这个死锁（生产上你解不开）---"
$RCLI DEL "${KEY_PREFIX}lock:order:1001"

# ===== 步骤 2：正确实现 —— SET NX PX + Lua 安全释放 =====
# 2.1 加锁
$RCLI DEL "${KEY_PREFIX}lock:order:1001"
$RCLI SET "${KEY_PREFIX}lock:order:1001" "token-uuid-A" NX PX 5000   # 预期 OK
$RCLI PTTL "${KEY_PREFIX}lock:order:1001"                            # 预期 ~5000
$RCLI SET "${KEY_PREFIX}lock:order:1001" "token-uuid-B" NX PX 5000   # 预期 空(nil)，拿不到锁
# 2.2 错误 token 释放 -> 删不掉
$RCLI EVAL "$UNLOCK_LUA" 1 "${KEY_PREFIX}lock:order:1001" "token-uuid-B"   # 预期 0
$RCLI EXISTS "${KEY_PREFIX}lock:order:1001"                              # 预期 1（还在）
# 2.3 正确 token 释放 -> 删掉
$RCLI EVAL "$UNLOCK_LUA" 1 "${KEY_PREFIX}lock:order:1001" "token-uuid-A"   # 预期 1
$RCLI EXISTS "${KEY_PREFIX}lock:order:1001"                              # 预期 0

# ===== 步骤 3：看门狗续期 =====
# 预期：每次续期 PTTL 都被拉回 2000；错 token 续期返回 0
$RCLI DEL "${KEY_PREFIX}lock:order:1002"
$RCLI SET "${KEY_PREFIX}lock:order:1002" "token-A" NX PX 2000
echo "续期前 PTTL=$($RCLI PTTL "${KEY_PREFIX}lock:order:1002")"
for i in 1 2 3 4 5; do
  $RCLI EVAL "$RENEW_LUA" 1 "${KEY_PREFIX}lock:order:1002" "token-A" 2000 > /dev/null
  echo "第 $i 次续期后 PTTL=$($RCLI PTTL "${KEY_PREFIX}lock:order:1002")"
  sleep 0.7
done
$RCLI EVAL "$RENEW_LUA" 1 "${KEY_PREFIX}lock:order:1002" "token-B" 2000   # 预期 0（不是自己的锁，续期失败）

# ===== 步骤 4：fencing token =====
# 预期：首次拿到 token=1；第二次拿不到；计数器已涨到 2
$RCLI DEL "${KEY_PREFIX}fence:ctr" "${KEY_PREFIX}lock:fenced"
$RCLI EVAL "$FENCE_LUA" 2 "${KEY_PREFIX}fence:ctr" "${KEY_PREFIX}lock:fenced" owner-A 5000
# 预期（管道模式每行一个元素）：
#   1
#   1:owner-A
$RCLI EVAL "$FENCE_LUA" 2 "${KEY_PREFIX}fence:ctr" "${KEY_PREFIX}lock:fenced" owner-B 5000
# 预期：
#   0
#   1:owner-A
echo "fence 计数器 = $($RCLI GET "${KEY_PREFIX}fence:ctr")   # 预期 2"

# ===== 步骤 5：令牌桶限流 =====
# 预期：容量 5、每秒补 2 —— 前 5 次放行（剩余 4/3/2/1/0），第 6 次起被限流
NOW=$(date +%s%3N)     # Git Bash 的 GNU date 支持 %3N
$RCLI DEL "${KEY_PREFIX}bucket:api"
for i in $(seq 1 8); do
  printf '第 %d 次: ' "$i"
  $RCLI EVAL "$TOKEN_BUCKET_LUA" 1 "${KEY_PREFIX}bucket:api" 5 2 1 $NOW | tr '\n' ' '
  echo
done
echo "--- 等 2 秒，令牌恢复 4 个 ---"
sleep 2
NOW2=$(date +%s%3N)
$RCLI EVAL "$TOKEN_BUCKET_LUA" 1 "${KEY_PREFIX}bucket:api" 5 2 1 $NOW2 | tr '\n' ' '
echo   # 预期：1 3

# ===== 步骤 6：幂等去重 =====
# 预期：首次 {1, result}；重放 {0, result}（没重复执行，但返回了上次的结果）
$RCLI DEL "${KEY_PREFIX}dedup:req-1" "${KEY_PREFIX}dedup:result-1"
$RCLI EVAL "$DEDUP_LUA" 2 "${KEY_PREFIX}dedup:req-1" "${KEY_PREFIX}dedup:result-1" "req-1" "order-9999-created" 3600 | tr '\n' ' '
echo
$RCLI EVAL "$DEDUP_LUA" 2 "${KEY_PREFIX}dedup:req-1" "${KEY_PREFIX}dedup:result-1" "req-1" "order-9999-created" 3600 | tr '\n' ' '
echo

# ===== 步骤 7：制造 bigkey =====
# ⚠️ --pipe 灌 10 万条命令在本机实测约 17 秒，属正常，别以为卡死
# ⚠️ 下面 7.2 的 Lua 版本更快，但会独占主线程几秒
$RCLI DEL "${KEY_PREFIX}big:list" "${KEY_PREFIX}big:str"
echo "--- 7.1 用 Lua 批量造 10 万元素 list ---"
$RCLI EVAL '
local chunk = {}
for i = 1, 1000 do chunk[i] = string.rep("x", 100) end
for j = 1, 100 do redis.call("RPUSH", KEYS[1], unpack(chunk)) end
return redis.call("LLEN", KEYS[1])' 1 "${KEY_PREFIX}big:list"   # 预期 100000
# --- 7.2 用 --pipe 造（慢，但更贴近真实写入路径；resp_cmd 定义在文件头部）---
# for i in $(seq 1 100000); do resp_cmd LPUSH "${KEY_PREFIX}big:list" "item-$i"; done \
#   | $RCLI --pipe > /dev/null
echo "--- 7.3 造 1MB string（Windows 不能把 1MB 当命令行参数传！）---"
head -c 1048576 /dev/zero | tr '\0' 'a' | $RCLI -x SET "${KEY_PREFIX}big:str"   # 预期 OK

# ===== 步骤 8：观察 bigkey =====
# 预期：list 元素 100000、约 1MB；string 1048576 字节；list 编码 quicklist，string 编码 raw
$RCLI LLEN "${KEY_PREFIX}big:list"
$RCLI STRLEN "${KEY_PREFIX}big:str"
$RCLI MEMORY USAGE "${KEY_PREFIX}big:list"
$RCLI MEMORY USAGE "${KEY_PREFIX}big:str"
$RCLI MEMORY USAGE "${KEY_PREFIX}big:list" SAMPLES 0
$RCLI OBJECT ENCODING "${KEY_PREFIX}big:list"
$RCLI OBJECT ENCODING "${KEY_PREFIX}big:str"
$RCLI INFO memory | grep -E 'used_memory_human|used_memory_rss_human|mem_fragmentation_ratio|maxmemory_human'
echo "--- --bigkeys（按元素数排）/ --memkeys（按字节数排）---"
# ⚠️ 这两个会遍历全库，key 很多时很慢；生产上务必限定 --pattern 和时间窗
$RCLI --bigkeys -i 0.1
$RCLI --memkeys -i 0.1 --pattern "${KEY_PREFIX}*"

# ===== 步骤 9：DEL 阻塞 vs UNLINK =====
# 预期：UNLINK 立即返回且服务端耗时是微秒级；DEL 会同步释放内存，服务端耗时是毫秒级
$RCLI CONFIG GET slowlog-log-slower-than
$RCLI CONFIG SET slowlog-log-slower-than 0
$RCLI SLOWLOG RESET
echo "--- UNLINK ---"
time $RCLI UNLINK "${KEY_PREFIX}big:list"
sleep 1
$RCLI SLOWLOG GET 5
echo "--- 重建后用 DEL 对比 ---"
$RCLI EVAL '
local chunk = {}
for i = 1, 1000 do chunk[i] = string.rep("x", 100) end
for j = 1, 100 do redis.call("RPUSH", KEYS[1], unpack(chunk)) end
return redis.call("LLEN", KEYS[1])' 1 "${KEY_PREFIX}big:list" > /dev/null
time $RCLI DEL "${KEY_PREFIX}big:list"
$RCLI SLOWLOG GET 5
# 对比结论见 README 步骤 9（284MB 的 key：UNLINK=2µs，DEL=22838µs）
# 另开终端观察延迟毛刺：redis-cli -h 127.0.0.1 -p 6380 --latency

# ===== 步骤 10：治理方案 =====
echo "--- 10.1 拆分 key ---"
$RCLI DEL "${KEY_PREFIX}user:1001" "${KEY_PREFIX}user:1001:base" "${KEY_PREFIX}user:1001:profile"
$RCLI HSET "${KEY_PREFIX}user:1001:base" name Tom age 20
$RCLI SET  "${KEY_PREFIX}user:1001:profile" '{"city":"BJ","tags":["a","b","c"]}'
echo "--- 10.2 渐进删除大 hash ---"
$RCLI DEL "${KEY_PREFIX}big:hash"
for i in $(seq 1 10000); do resp_cmd HSET "${KEY_PREFIX}big:hash" "f$i" "v$i"; done \
  | $RCLI --pipe > /dev/null
echo "初始 HLEN=$($RCLI HLEN "${KEY_PREFIX}big:hash")"
$RCLI EVAL "$PROGDEL_LUA" 1 "${KEY_PREFIX}big:hash" 500    # 预期 ~500
echo "剩余 HLEN=$($RCLI HLEN "${KEY_PREFIX}big:hash")"
echo "--- 10.3 分片 + hash tag ---"
for i in $(seq 1 10); do
  $RCLI RPUSH "${KEY_PREFIX}shard:orders:$(( i % 4 ))" "order-$i" > /dev/null
done
$RCLI --scan --pattern "${KEY_PREFIX}shard:orders:*"
# Redis Cluster 的 hash tag：花括号里的内容决定 slot
$RCLI SET "lab:profile:{user:1001}" v1
$RCLI SET "lab:orders:{user:1001}"  v2
$RCLI SET "lab:points:{user:1001}"  v3

# ===== 清理 =====
# 1) 恢复慢日志阈值（本实验改成了 0）
$RCLI CONFIG SET slowlog-log-slower-than 10000
$RCLI CONFIG GET slowlog-log-slower-than          # 预期 10000

# 2) 恢复淘汰策略
$RCLI CONFIG SET maxmemory-policy allkeys-lru
$RCLI CONFIG GET maxmemory-policy                 # 预期 allkeys-lru

# 3) 删除本实验所有 key（大 key 用 UNLINK；-n 100 分批，避开 Windows 命令行长度上限）
$RCLI --scan --pattern "${KEY_PREFIX}*" | xargs -r -n 100 $RCLI UNLINK
$RCLI --scan --pattern "${KEY_PREFIX}*"           # 预期：无输出

# 4) 确认内存真的降下来了（UNLINK 是后台释放）
sleep 1
$RCLI INFO memory | grep used_memory_human
$RCLI DBSIZE

echo "==> Lab 04 清理完成"
