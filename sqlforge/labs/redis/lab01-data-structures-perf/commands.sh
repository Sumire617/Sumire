#!/usr/bin/env bash
# ============================================================================
# Lab 01：Redis 数据结构与性能实测
# 用法：bash commands.sh          （Git Bash / WSL）
# 每一条命令都可以单独复制进 redis-cli 执行，注释里写了预期输出要点。
# 注意：所有批量写入用 RESP 协议 + --pipe，Windows 下不要把上万个参数塞进命令行
#       （Windows 命令行有长度上限，会报 "文件名或扩展名太长"）。
# ============================================================================
# 不加 -e：实验里有若干"预期会失败/报错"的命令（如 SET NX 失败、OBJECT FREQ
# 在 LRU 下报错），set -e 会让脚本中途退出，看不到后面的现象。
set -uo pipefail

# ---- 连接参数 -------------------------------------------------------------
# 若 redis-cli 不在 PATH，用完整路径（Git Bash 写正斜杠）：
# RCLI='E:/Redis/Redis-7.4.2-Windows-x64-msys2-with-Service/redis-cli.exe -h 127.0.0.1 -p 6380'
# 可用环境变量覆盖（便于指向独立实例）：
RCLI="${RCLI:-redis-cli -h 127.0.0.1 -p 6380}"
RCLI_S="${RCLI_S:-redis-cli -h 127.0.0.1 -p 6381}"
KEY_PREFIX="lab:"

# ---- 通用小工具 -----------------------------------------------------------
# 生成 RESP 协议命令，用于 --pipe 批量灌数据。
# 注意：${#a} 取的是字符数，key/value 请用 ASCII。
resp_cmd() {
  local cmd="$1"; shift
  local args=("$@")
  printf '*%d\r\n' "$(( ${#args[@]} + 1 ))"
  printf '$%d\r\n%s\r\n' "${#cmd}" "$cmd"
  local a
  for a in "${args[@]}"; do
    printf '$%d\r\n%s\r\n' "${#a}" "$a"
  done
}

echo "==> 环境自检"
$RCLI PING                       # 预期：PONG
$RCLI_S PING                     # 预期：PONG（从库只读，写会报 READONLY）
$RCLI INFO server | grep -E 'redis_version|process_id'
$RCLI INFO memory | grep -E 'used_memory_human|maxmemory_human|maxmemory_policy'

# ===== 步骤 1：基线 + 记录原配置 =====
# 预期：maxmemory-policy = allkeys-lru（sqlforge 标准环境）；maxmemory_human = 128.00MB
# 注意：把"原值"记下来，清理段要还原它 —— 不同实例的原值可能不同
#       （sqlforge 的 init-redis.conf 是 allkeys-lru；本机原生实例可能是 volatile-lru）
ORIG_POLICY=$($RCLI CONFIG GET maxmemory-policy | tail -n 1 | tr -d '\r')
echo "原淘汰策略 ORIG_POLICY=$ORIG_POLICY"
$RCLI CONFIG GET maxmemory-policy
$RCLI CONFIG GET hash-max-listpack-entries hash-max-listpack-value
$RCLI CONFIG GET set-max-intset-entries set-max-listpack-entries
$RCLI CONFIG GET zset-max-listpack-entries list-max-listpack-size
# 注意：本实验环境（init-redis.conf）把 hash-max-listpack-entries 设成 128，
#       而 Redis 7.4 官方默认是 512 —— 务必以 CONFIG GET 的实测值为准。

# 把阈值读出来，后面翻转点全按实测值走（换环境不用改脚本）
# 注意：tr -dc '0-9-' 保留负号（list-max-listpack-size 默认是 -2）
cfg_num() { $RCLI CONFIG GET "$1" | tail -n 1 | tr -d '\r' | tr -dc '0-9-'; }
HASH_T=$(cfg_num hash-max-listpack-entries)    # 本实验环境 128
HASH_V=$(cfg_num hash-max-listpack-value)       # 64
SET_INT_T=$(cfg_num set-max-intset-entries)     # 512
SET_LP_T=$(cfg_num set-max-listpack-entries)    # 128
ZSET_T=$(cfg_num zset-max-listpack-entries)     # 128
LIST_T=$(cfg_num list-max-listpack-size)        # 本实验环境 128；Redis 7.4 默认 -2
echo "阈值: HASH_T=$HASH_T HASH_V=$HASH_V SET_INT_T=$SET_INT_T SET_LP_T=$SET_LP_T ZSET_T=$ZSET_T LIST_T=$LIST_T"

# ===== 步骤 2：一次看完所有编码 =====
# 预期：embstr / int / raw / listpack / listpack / listpack / listpack / intset
$RCLI DEL "${KEY_PREFIX}enc:str" "${KEY_PREFIX}enc:int" "${KEY_PREFIX}enc:raw" \
       "${KEY_PREFIX}enc:hash" "${KEY_PREFIX}enc:list" "${KEY_PREFIX}enc:zset" \
       "${KEY_PREFIX}enc:set" "${KEY_PREFIX}enc:intset"
$RCLI SET  "${KEY_PREFIX}enc:str"   hello
$RCLI SET  "${KEY_PREFIX}enc:int"   12345
$RCLI SET  "${KEY_PREFIX}enc:raw"   "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
$RCLI HSET "${KEY_PREFIX}enc:hash"  f1 v1
$RCLI LPUSH "${KEY_PREFIX}enc:list" a b c
$RCLI ZADD "${KEY_PREFIX}enc:zset"  1 m1 2 m2
$RCLI SADD "${KEY_PREFIX}enc:set"   a b c
$RCLI SADD "${KEY_PREFIX}enc:intset" 1 2 3
for k in str int raw hash list zset set intset; do
  printf '%-8s => %s\n' "$k" "$($RCLI OBJECT ENCODING "${KEY_PREFIX}enc:$k")"
done

# ===== 步骤 3：字符串编码边界（int / embstr / raw）=====
# 预期：43 字节=embstr；45 字节=raw；-42=int；1.0=embstr
$RCLI SET "${KEY_PREFIX}enc:b43" "$(printf 'a%.0s' {1..43})"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:b43"
$RCLI SET "${KEY_PREFIX}enc:b45" "$(printf 'a%.0s' {1..45})"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:b45"
$RCLI SET "${KEY_PREFIX}enc:neg" -42
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:neg"
$RCLI SET "${KEY_PREFIX}enc:notint" '1.0'
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:notint"

# ===== 步骤 4：hash 的 listpack -> hashtable 翻转 =====
# 预期：写满阈值 T(=HASH_T)仍是 listpack，再写 1 个变 hashtable
$RCLI DEL "${KEY_PREFIX}enc:hashflip"
for i in $(seq 1 "$HASH_T"); do resp_cmd HSET "${KEY_PREFIX}enc:hashflip" "f$i" "v$i"; done \
  | $RCLI --pipe > /dev/null
echo "hlen=$($RCLI HLEN "${KEY_PREFIX}enc:hashflip")  enc=$($RCLI OBJECT ENCODING "${KEY_PREFIX}enc:hashflip")"
# 预期：hlen=$HASH_T  enc=listpack
$RCLI HSET "${KEY_PREFIX}enc:hashflip" "f$((HASH_T+1))" "v$((HASH_T+1))"
echo "hlen=$($RCLI HLEN "${KEY_PREFIX}enc:hashflip")  enc=$($RCLI OBJECT ENCODING "${KEY_PREFIX}enc:hashflip")"
# 预期：hlen=$((HASH_T+1))  enc=hashtable   ← 翻转点

# ===== 步骤 5：value 长度也会触发翻转（默认 64 字节）=====
# 预期：第 3 个字段（value 65 字节）写入后变 hashtable
$RCLI DEL "${KEY_PREFIX}enc:hashval"
$RCLI HSET "${KEY_PREFIX}enc:hashval" f1 v1
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:hashval"                 # 预期 listpack
$RCLI HSET "${KEY_PREFIX}enc:hashval" f2 "$(printf 'v%.0s' {1..64})"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:hashval"                 # 预期仍是 listpack
$RCLI HSET "${KEY_PREFIX}enc:hashval" f3 "$(printf 'v%.0s' {1..65})"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:hashval"                 # 预期 hashtable

# ===== 步骤 6：set 的 intset -> hashtable 翻转 + 字符串成员支线 =====
# 预期：SET_INT_T 个整数 = intset；加第 1 个 = hashtable
$RCLI DEL "${KEY_PREFIX}enc:intsetflip"
for i in $(seq 1 "$SET_INT_T"); do resp_cmd SADD "${KEY_PREFIX}enc:intsetflip" "$i"; done \
  | $RCLI --pipe > /dev/null
echo "scard=$($RCLI SCARD "${KEY_PREFIX}enc:intsetflip")  enc=$($RCLI OBJECT ENCODING "${KEY_PREFIX}enc:intsetflip")"
# 预期：scard=$SET_INT_T  enc=intset
$RCLI SADD "${KEY_PREFIX}enc:intsetflip" $((SET_INT_T+1))
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:intsetflip"               # 预期 hashtable
# 字符串成员支线：SET_LP_T 个仍是 listpack，第 1 个变 hashtable
$RCLI DEL "${KEY_PREFIX}enc:setstr"
for i in $(seq 1 "$SET_LP_T"); do resp_cmd SADD "${KEY_PREFIX}enc:setstr" "m$i"; done \
  | $RCLI --pipe > /dev/null
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:setstr"                   # 预期 listpack
$RCLI SADD "${KEY_PREFIX}enc:setstr" "m$((SET_LP_T+1))"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:setstr"                   # 预期 hashtable

# ===== 步骤 7：zset -> skiplist，list -> quicklist =====
# 预期：zset 第 ZSET_T+1 个成员 = skiplist
$RCLI DEL "${KEY_PREFIX}enc:zsetflip"
for i in $(seq 1 "$ZSET_T"); do resp_cmd ZADD "${KEY_PREFIX}enc:zsetflip" "$i" "m$i"; done \
  | $RCLI --pipe > /dev/null
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:zsetflip"                 # 预期 listpack
$RCLI ZADD "${KEY_PREFIX}enc:zsetflip" $((ZSET_T+1)) "m$((ZSET_T+1))"
$RCLI OBJECT ENCODING "${KEY_PREFIX}enc:zsetflip"                 # 预期 skiplist

# list 的翻转规则分两种（Redis 7.2+）：
#   正数 N  = 每个 listpack 节点最多 N 个元素，超出即拆节点 -> quicklist
#   -1 / -2 = 节点字节上限 4KB / 8KB，超出即拆节点 -> quicklist
LIST_T=$(cfg_num list-max-listpack-size)
if [ "$LIST_T" -gt 0 ]; then
  # 正数语义：写 N+1 个元素
  $RCLI DEL "${KEY_PREFIX}enc:listflip"
  for i in $(seq 1 $((LIST_T+1))); do resp_cmd RPUSH "${KEY_PREFIX}enc:listflip" "item$i"; done \
    | $RCLI --pipe > /dev/null
else
  # 负数语义：用 100 字节的大元素撑爆节点（-1=4KB -> 41 个足够；-2=8KB -> 100 个足够）
  $RCLI DEL "${KEY_PREFIX}enc:listflip"
  for i in $(seq 1 100); do resp_cmd RPUSH "${KEY_PREFIX}enc:listflip" "$(printf 'z%.0s' {1..100})"; done \
    | $RCLI --pipe > /dev/null
fi
echo "llen=$($RCLI LLEN "${KEY_PREFIX}enc:listflip")  enc=$($RCLI OBJECT ENCODING "${KEY_PREFIX}enc:listflip")"
# 预期：enc=quicklist（list-max-listpack-size=$LIST_T）

# ===== 步骤 8：OBJECT FREQ 必须配 LFU =====
# 注意：子命令名是 FREQ，不是文档里写的 FREQUENCY（写全名会报 unknown subcommand）
# 预期（LRU 下）：ERR An LFU maxmemory policy is not selected, access frequency not tracked.
$RCLI SET "${KEY_PREFIX}enc:freq" v
$RCLI GET "${KEY_PREFIX}enc:freq" > /dev/null
$RCLI GET "${KEY_PREFIX}enc:freq" > /dev/null
$RCLI OBJECT FREQ "${KEY_PREFIX}enc:freq"
# 预期（LRU 下可用）：0
$RCLI OBJECT IDLETIME "${KEY_PREFIX}enc:freq"
# 切换到 LFU（运行时改配置，清理段会还原 ORIG_POLICY）
$RCLI CONFIG SET maxmemory-policy allkeys-lfu
$RCLI OBJECT FREQ "${KEY_PREFIX}enc:freq"                   # 预期 0（切换后计数器需重新适应）
$RCLI GET "${KEY_PREFIX}enc:freq" > /dev/null
$RCLI GET "${KEY_PREFIX}enc:freq" > /dev/null
$RCLI GET "${KEY_PREFIX}enc:freq" > /dev/null
$RCLI OBJECT FREQ "${KEY_PREFIX}enc:freq"                   # 预期 >=2
# 预期（LFU 下报错）：ERR An LFU maxmemory policy is selected, idle time not tracked.
$RCLI OBJECT IDLETIME "${KEY_PREFIX}enc:freq"

# ===== 步骤 9：MEMORY USAGE 对比同量数据的不同结构 =====
# 预期（量级）：list ~9KB / string ~8KB / set ~46KB / hash ~60KB / zset ~96KB
$RCLI DEL "${KEY_PREFIX}mem:hash" "${KEY_PREFIX}mem:list" "${KEY_PREFIX}mem:set" \
       "${KEY_PREFIX}mem:zset" "${KEY_PREFIX}mem:str"
for i in $(seq 1 1000); do resp_cmd HSET "${KEY_PREFIX}mem:hash" "f$i" "v$i"; done | $RCLI --pipe > /dev/null
for i in $(seq 1 1000); do resp_cmd RPUSH "${KEY_PREFIX}mem:list" "item$i"; done | $RCLI --pipe > /dev/null
for i in $(seq 1 1000); do resp_cmd SADD "${KEY_PREFIX}mem:set" "m$i"; done         | $RCLI --pipe > /dev/null
for i in $(seq 1 1000); do resp_cmd ZADD "${KEY_PREFIX}mem:zset" "$i" "m$i"; done   | $RCLI --pipe > /dev/null
$RCLI SET "${KEY_PREFIX}mem:str" "$(printf 'x%.0s' {1..8000})"
for k in hash list set zset str; do
  printf '%-5s enc=%-10s bytes=%s\n' "$k" \
    "$($RCLI OBJECT ENCODING "${KEY_PREFIX}mem:$k")" \
    "$($RCLI MEMORY USAGE "${KEY_PREFIX}mem:$k")"
done
$RCLI MEMORY USAGE "${KEY_PREFIX}mem:hash" SAMPLES 0   # 精确值（更慢）
$RCLI INFO memory | grep -E 'used_memory_human|used_memory_peak_human|mem_fragmentation_ratio'

# ===== 步骤 10：OBJECT HELP 与 DEBUG OBJECT =====
# 预期：列出 ENCODING / FREQ / IDLETIME / REFCOUNT / HELP
$RCLI OBJECT HELP
# 预期报错：ERR DEBUG command not allowed. ... set this option in the configuration file ...
$RCLI DEBUG OBJECT "${KEY_PREFIX}enc:str"
# 预期：enable-debug-command  no
$RCLI CONFIG GET enable-debug-command
# 预期报错：ERR CONFIG SET failed ... can't set immutable config
$RCLI CONFIG SET enable-debug-command local

# ===== 步骤 11：redis-benchmark（必须打独立实例，不要打 6380/6381）=====
# 先另起一个独立实例 6399：
#   Linux/macOS: redis-server --port 6399 --save '' --appendonly no --daemonize yes --dir /tmp/redis-bench
#   Windows(MSYS2): redis-server.exe --port 6399 --save "" --appendonly no --dir D:/tmp/redis-bench
#                  （在新终端窗口前台运行，窗口保持打开）
# 预期：SET/GET/LPUSH/SADD/HSET/ZADD 都是 2~3 万 requests per second 量级
#       （都是 O(1) 命令，QPS 同量级；真正的差异在内存占用，不在 QPS）
# redis-benchmark -h 127.0.0.1 -p 6399 -t set,get,hset,lpush,zadd,sadd -n 100000 -c 50 -q
# 对比 O(1) 与 O(logN)/O(N)：
# redis-benchmark -h 127.0.0.1 -p 6399 -t zadd,zrange,incr,incrby -n 100000 -c 50 -q
# 压测完关掉独立实例：redis-cli -p 6399 shutdown nosave
#   Windows 上别用 taskkill /IM redis-server.exe（会连 6380/6381 一起杀掉），
#   用 taskkill /F /PID <pid>，pid 从 INFO server 的 process_id 取。

# ===== 步骤 12：--bigkeys / --memkeys（为 lab04 预热）=====
# 预期输出格式：Biggest   hash found "lab:mem:hash" has 1000 fields
$RCLI --bigkeys -i 0.1
$RCLI --memkeys -i 0.1 --pattern "${KEY_PREFIX}*"

# ===== 清理 =====
# 1) 恢复淘汰策略：还原步骤 1 记录的 ORIG_POLICY
#    sqlforge 标准环境的原值就是 allkeys-lru；若你的实例原本是别的值，
#    上面这行会把它改成步骤 1 记录的值（而不是硬编码某个值），不会误改环境。
$RCLI CONFIG SET maxmemory-policy "$ORIG_POLICY"
$RCLI CONFIG GET maxmemory-policy          # 预期：等于 ORIG_POLICY（sqlforge 环境 = allkeys-lru）

# 2) 删除本实验所有 key（SCAN 渐进遍历；KEYS * 会阻塞主线程，生产禁用）
$RCLI --scan --pattern "${KEY_PREFIX}enc:*" | xargs -r $RCLI DEL
$RCLI --scan --pattern "${KEY_PREFIX}mem:*" | xargs -r $RCLI DEL
$RCLI --scan --pattern "${KEY_PREFIX}*"     # 预期：无输出
$RCLI DBSIZE

echo "==> Lab 01 清理完成"
