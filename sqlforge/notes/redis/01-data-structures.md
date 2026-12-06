# Redis 数据结构与选型

> 一句话本质：Redis 的"五种类型"是 API 层的抽象，底层真实编码只有 10 来种，每种编码都为「该场景的访问模式」优化，选型错误 = 让所有请求走最坏路径。

## 1. 是什么

Redis 的类型系统分两层：

- **对外 API 类型**（用户看到的）：String、Hash、List、Set、ZSet。
- **对内底层编码（object encoding）**：`int`、`embstr`、`raw`、`listpack`、`quicklist`、`ziplist`（已废弃）、`intset`、`hashtable`、`skiplist`。

同一 API 类型在不同数据规模下会**自动切换编码**，这是 Redis 最容易被面试官追问、也最能体现"读过源码"的地方：

| API 类型 | 小数据量编码 | 大数据量编码 | 切换触发条件（**严格大于**阈值） |
|---|---|---|---|
| String（整数） | `int` | `raw` | 值能表示为 `long` 就用 `int`，否则 embstr/raw |
| String（短串 ≤44B） | `embstr` | `raw` | 长度 > 44 字节（64 位下 `sizeof(robj)+sizeof(sdshdr8)` 之上限） |
| String（长串） | `raw` | `raw` | — |
| Hash | `listpack` | `hashtable` | 元素数 > `hash-max-listpack-entries` **或** 任一 value 长度 > `hash-max-listpack-value` |
| List | `listpack` | `quicklist` | 超过 `list-max-listpack-size` 的**节点限额**：正数 = 每节点元素数上限，负数 = 每节点字节上限 |
| Set（纯整数） | `intset` | `listpack` → `hashtable` | 加了非整数 → `intset` 失效；元素数 > `set-max-intset-entries` 或 > `set-max-listpack-entries` → `hashtable` |
| ZSet | `listpack` | `skiplist` + `dict` | 元素数 > `zset-max-listpack-entries` **或** member 长度 > `zset-max-listpack-value` |

> **阈值数值务必区分"内建默认"与"本实验环境"**（完整对照表见 §3.2）。要点：
> - `hash-max-listpack-entries`：**Redis 7.4 内建默认 512**，**本实验环境显式改成 128**；其余阈值本环境与内建默认一致。
> - `list-max-listpack-size`：**内建默认是 -2**（负值 = 节点**字节**上限 8KB，-1 = 4KB），**本实验环境用正数 128**（= 每节点**元素数**上限）。两种语义完全不同，面试时要说清当前用的是哪一种。
> - 翻转条件永远是"**严格大于**阈值"，不是 `>=`：阈值 128 表示"最多允许 128 个"，第 **129** 个元素才触发升级。

注意 ZSet 的大编码不是单纯的 skiplist，而是 **skiplist + hashtable 双结构**：skiplist 负责范围查询（ZRANGEBYSCORE / ZRANGEBYRANK），hashtable 负责按 member 精确查分（ZSCORE），二者共享同一份元素，代价是内存翻倍。

## 2. 为什么这么设计（不这样会出什么问题）

### 2.1 SDS：为什么不用 C 字符串

C 字符串（`char*` + `\0`）在 Redis 里不够用，SDS（Simple Dynamic String）逐条补齐了四个洞：

| 能力 | C 字符串 | SDS |
|---|---|---|
| 取长度 | `strlen()` 需遍历 O(n) | `sdshdr.len` 字段，**O(1)** |
| 二进制安全 | `\0` 被当作结束符，无法存二进制 | `len` 记录真实长度，**可存 `\0`** |
| 预分配 | 无容量字段，扩容靠 realloc | `sdshdr.alloc` 记录已分配容量 |
| 惰性释放 | 无 | 缩短时按策略保留容量或缩容 |

**头部结构**：`sdshdr5 / sdshdr8 / sdshdr16 / sdshdr32 / sdshdr64`，按 `len` 大小选择头部宽度——短字符串用 1 字节存 len，避免"为存 5 个字符分配 16 字节头部"的浪费。这是典型的空间换时间/空间权衡。

**预分配（sdsMakeRoomFor）**：`APPEND` 时新长度 = `len + addlen`。若 `len + addlen < SDS_MAX_PREALLOC(1MB)`，则**一次分配 `2 × 新长度`**；超过 1MB 则每次只多分配 1MB。这样做是**摊还 O(1)**：连续 append N 次的总复制次数是 O(log N) 而非 O(N)。代价是内存翻倍，所以 Redis 才有惰性释放与 `sdsRemoveFreeSpace`。

**惰性释放**：SDS 的 `alloc` 字段让"逻辑长度"与"物理容量"解耦。`SETRANGE` 截短字符串时，Redis 只改 `len`，不立刻 `realloc` 归还内存——因为归还内存要拷贝数据，代价高。真正释放发生在后续 `APPEND` 再次触发 `sdsMakeRoomFor`，或对象被删除时。这正是面试官问"为什么 Redis 里 `SET k v` 再 `SET k v2` 内存没降"的答案。

### 2.2 ziplist → listpack：连锁更新问题

**ziplist**（3.0~4.0）：所有元素紧凑排在一个连续内存块里，每个 entry 结构为
```
<prevlen> <encoding> <data>
```
- `prevlen`：前一个元素的长度，1 字节或 5 字节，用于反向遍历。
- `encoding`：元素类型编码。

优点极强：内存连续、无额外指针、缓存友好。致命缺陷是 **连锁更新（cascading update）**：`prevlen` 是**变长**的。当某个 entry 从"小元素"变成"大元素"导致 `prevlen` 从 1 字节变 5 字节时，**后一个 entry 的 `prevlen` 字段也要跟着变**，entry 长度变化又可能触发后一个 entry 的 `prevlen` 变化，理论上一个元素改动会引发整条链的 O(n) 重写。

**listpack**（Redis 5.0 起，7.0 全面替换 ziplist）的解法：
1. **去掉 `prevlen`**，每个 entry 自包含 → 从根上消灭连锁更新。代价是不能反向遍历（Redis 也没这个需求）。
2. entry 头部记录**当前 entry 的总字节数**（1 字节 `<128` 或 5 字节），解析时能 O(1) 跳到下一个 entry。
3. entry 内部含 **backlen**（到 entry 尾部的字节数），使 listpack 也能反向遍历——listpack 的反遍历是"从尾部已知长度往回跳"。

另外 listpack 用 **变长整数编码（varint-like）** 节省空间，元素个数用 16 位或 32 位保存。

### 2.3 quicklist：为什么 listpack 和 quicklist 都要

List 的语义是"双端队列"，操作有 LPUSH/LPOP/RPUSH/RPOP/LRANGE。纯 listpack 存大量元素时，LPOP 头部删除要 memmove 整个数组 → O(n)。

- **linked list of ziplists**（3.2）：每个节点是一个 ziplist，双端链表连接 → 头部删除 O(1)，但每个节点都带 ziplist 头开销，小元素时浪费。
- **quicklist**（Redis 7.0 起由 linked list of ziplist 改为 **linked list of listpack**）：链表节点内直接放 listpack，节点间用指针串联。

7.0 之后 quicklist 的关键改动是 **节点内容从 ziplist 换成 listpack**，节点内部用 listpack 存储；节点大小由 `list-max-listpack-size` 控制——**Redis 7.4 内建默认是 `-2`（每节点字节上限 8KB）**，本实验环境改成了**正数 128**（每节点元素数上限）。负值语义（-1=4KB / -2=8KB / -3=16KB / -4=32KB / -5=64KB）从 Redis 7.0 起支持，作用是"按字节封顶"，这样单个超大元素不会撑爆一个节点（listpack 支持**嵌套 listpack**）。

> 补充：`ziplist` 在 Redis 7.0 已彻底移除（7.4 实测：新建 ZSet 的编码是 `listpack`，`OBJECT HELP` 中也没有 ziplist 相关项）。但 `ziplist-*` 系列**配置项名**在 7.x 中**仍被保留为兼容别名**（详见 3.2 节实测）。面试若被问"Redis 7 还有 ziplist 吗"，正确答案是**编码层面已经没有，只有配置名作为过渡别名保留**。

### 2.4 intset：为什么整数集合要单独一套

Set 的元素本可以用 hashtable 存，但若全是整数，intset 是**排序的 int64 数组**：查找 O(log n)（二分），内存占用 = n × 8 字节（极小），哈希表版本每元素要几十字节。

- 只能存整数（`int64_t`），加一个非整数立刻转 `listpack`/`hashtable`。
- 升级是**扩容并重排**（插入后需保持有序），所以频繁增删会退化。

### 2.5 dict 与渐进式 rehash

Redis 的 dict 是**双哈希表**结构：一个主表 `ht[0]`，一个 rehash 目标表 `ht[1]`。

- dict 扩容时不是"建新表 + 全量搬"，而是**逐步 rehash**：每次对 dict 执行增删改查时，顺带搬一部分桶（`dictRehash` 中 `dictHashKey` + `dictNext` 遍历 `ht[0]` 的游标）。
- rehash 期间查找要同时查两张表。
- **扩容时机**：`dictExpand` 在 `_dictExpandIfNeeded` 中触发，条件是 `ht[0].used >= ht[0].size` 且未在 rehash 中；触发后新表大小是**翻倍**（若 needed 更大则取 needed 的 2 的幂）。另有一条"强制扩容"旁路：`used >= dict_force_resize_ratio(默认 32) × size` 时，即使禁止自动 resize 也会扩容。
- **收缩（shrink）**：Redis 7.x 起有独立的 `dictShrinkIfNeeded`（不是 `dictExpand` 顺带做的）：条件是 **使用率 ≤ 1/8**（`used * HASHTABLE_MIN_FILL(8) <= size`）且 `size > DICT_HT_INITIAL_SIZE`，满足则收缩到能装下当前元素的新表。**注意阈值是 1/8，不是 1/4**（Redis 7.4 `src/dict.c` 注释原文："If we reached below 1:8 elements/buckets ratio … we'll trigger a resize"）。

**渐进式 rehash 的意义**：如果一次性搬迁，一个 100 万条目的 dict 扩容会让主线程**卡顿几百毫秒**，整个服务不可用。渐进式把 O(n) 的搬迁摊到 n 次操作里，每次只搬一点，单次延迟被压到微秒级。**代价是 rehash 期间双表内存翻倍**，且查找略慢。

### 2.6 skiplist

ZSet 大编码之一。Redis 选 skiplist 而非红黑树/B+ 树的理由：

- **范围查询天然高效**：按 score 排序，ZRANGEBYSCORE 直接沿层指针走；红黑树要中序遍历。
- **实现简单**：插入/删除只需局部调整指针，无需旋转/重平衡，代码可维护性远高于红黑树。
- **平均 O(log n)**，且**并发友好**（局部修改，不像红黑树那样可能触发长链重平衡）。

Redis skiplist 是**确定性随机**（用 `random()` 决定层数，但相同 seed 产生相同结构），节点有 `level[]` 数组 + `forward[]` 指针，span 用于计算 rank。

## 3. 怎么用 / 边界与退化场景

### 3.1 底层编码与业务场景对照表

| API 类型 | 底层编码 | 适用业务场景 | 不要用在这里 |
|---|---|---|---|
| String | int / embstr / raw | 缓存对象（JSON 序列化）、计数器、分布式锁的值、位图（SETBIT）、HyperLogLog（PFADD） | 存超大对象（>10KB）→ 变成网络与内存瓶颈 |
| Hash | listpack / hashtable | **对象字段存储**（用户资料、商品 SKU）、用户到签到位的映射（HMSET 批量）、Hash 存计数器（字段级 INCR） | 字段数量极多且无固定结构时用 Hash 会退化（字段多 → hashtable 也吃内存）；需要范围查询 → 用 ZSet |
| List | listpack / quicklist | **消息队列**（LPUSH + BRPOP）、最新 N 条记录（LPUSH + LTRIM）、栈/队列 | 需要随机访问中间元素 → O(n)；要求"已消费不可重复" → List 无 ack 语义（改用 Stream） |
| Set | intset / listpack / hashtable | **标签/去重**（SADD + SISMEMBER）、抽奖（SPOP）、共同好友（SINTER）、黑名单 | 需要排序 → 用 ZSet；需要计数 → Set 不支持 per-member 计数 |
| ZSet | listpack / skiplist+dict | **排行榜**（ZADD + ZREVRANGE）、延时队列（score=到期时间 + ZRANGEBYSCORE）、范围检索、滑动窗口限流 | member 唯一性 + score 单调映射才合适；member 数量千万级内存开销大（skiplist+dict 双份） |

**高频踩坑**：
- 用 Hash 存"用户→订单列表"：Hash 的 field 无序，不能按时间排序，且单 field 过大后整个 Hash 变 hashtable，内存暴涨。要排序用 ZSet。
- 用 List 当 MQ：`BRPOP` 是**取出即删除**，消费者崩了就丢消息。要可靠投递用 **Stream**（见 `05-lock-concurrency.md`）。
- 用 ZSet 做"成员去重 + 计数"：`ZADD` 的 score 相同会覆盖 member，实际上是去重；想计数要用 `ZINCRBY`。
- String 存大 JSON：序列化开销 + 网络往返 + 单次命令耗时上升，改用 Hash 分字段。

### 3.2 阈值配置项

```bash
# 查看当前阈值（Redis 7.4 中这些均可 CONFIG GET/SET 运行时调整）
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-entries
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-value
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET zset-max-listpack-entries
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET zset-max-listpack-value
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-intset-entries
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-listpack-entries
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET list-max-listpack-size
```

| 配置项 | Redis 7.4 内建默认 | 本实验环境实测 | 作用 | 调大的后果 | 调小的后果 |
|---|---|---|---|---|---|
| `hash-max-listpack-entries` | **512** | **128**（本项目配置显式改小） | Hash 保持 listpack 的最大元素数 | 内存更省，但 Hash 查找从 O(1) 退化到 O(n) 扫描 | 内存占用上升（更早转 hashtable） |
| `hash-max-listpack-value` | 64 | 64 | Hash 保持 listpack 的单 value 最大字节数 | 同上 | 同上 |
| `zset-max-listpack-entries` | 128 | 128 | ZSet 保持 listpack 的最大元素数 | ZSCORE 退化为 O(n) 扫描 | 内存上升（skiplist+dict 双份） |
| `zset-max-listpack-value` | 64 | 64 | ZSet 保持 listpack 的 member 最大字节数 | 同上 | 同上 |
| `set-max-intset-entries` | 512 | 512 | Set 保持 intset 的最大元素数 | 内存最省，但插入需重排（O(n)） | 提前转 listpack/hashtable |
| `set-max-listpack-entries` | 128 | 128 | Set 保持 listpack 的最大元素数 | 同上 | 同上 |
| `list-max-listpack-size` | **-2**（节点字节上限 8KB；-1=4KB，-3=16KB，-4=32KB，-5=64KB） | **128**（正数 = 每节点元素数上限） | quicklist 每个节点的限额 | 节点少→指针开销小；LRANGE 跨节点多 | 节点多→内存碎片化 |

> **版本区间**：listpack 编码 **Redis 5.0 引入**、**Redis 7.0 全面替换 ziplist**（quicklist 节点也由 ziplist 换成 listpack）；listpack 相关的 `*-listpack-*` 配置名从 7.0 起启用。**Redis 7.4 新增 `listpackex` 编码**（`OBJ_ENCODING_LISTPACK_EX`，带 TTL/元数据的 Hash 走这个编码，`OBJECT ENCODING` 返回 `listpackex`）——这是 7.4 才有的，7.0~7.2 没有。

> 注意：Redis 5.0~6.x 的旧名 `hash-max-ziplist-entries` / `zset-max-ziplist-entries` 等在 Redis 7.4 中**仍被保留为兼容别名**（实测 `CONFIG GET hash-max-ziplist-entries` 正常返回 128，**不报错**）。但它们是**废弃别名**：改旧名会同步改新名（本轮只读核对只验证了 `CONFIG GET` 侧，别名互通属 Redis 配置别名机制，未在只读范围内复验）。**新写配置一律用 `*-listpack-*` 新名**，别名只是过渡兼容。

### 3.3 退化场景

- **Hash 字段超阈值**：`HSET` 一个长 value（>64B）会**立刻**把整个 Hash 从 listpack 升级为 hashtable，内存瞬间翻数倍。批量写入大 value 的 Hash 要预判。
- **ZSet 元素膨胀**：ZSet 从 listpack 升级到 skiplist 时内存占用约为原来的 2~3 倍。生产上 ZSet 元素持续增长时要预留这个"升级瞬间"的内存峰值，否则可能触发 maxmemory 淘汰。
- **intset 插入退化**：intset 插入非整数会整体转换；纯整数集合频繁插入也要 O(n) 重排（因为要保持有序）。
- **rehash 期间内存翻倍**：dict 扩容时新旧两表共存，内存尖峰接近 2 倍。

## 4. 动手验证

### 4.1 观察 String 的三种编码与 44 字节边界

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL s_int s_44 s_45
redis-cli -h 127.0.0.1 -p 6380 SET s_int 12345
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_int     # int
redis-cli -h 127.0.0.1 -p 6380 SET s_44 "$(python -c "print('x'*44)")"
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_44     # embstr
redis-cli -h 127.0.0.1 -p 6380 SET s_45 "$(python -c "print('x'*45)")"
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_45     # raw
```

**预期观察**：`int` / `embstr` / `raw`。
**证明结论**：String 的底层编码按"能否存为整数"和"长度是否 ≤44 字节"自动分流；embstr 是把 `robj` 与 sds 头**连续分配**在一次 malloc 里的优化，减少一次内存分配与指针跳转。

### 4.2 验证 Hash 在 128 个元素处从 listpack 升级为 hashtable

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL h_demo
for i in $(seq 1 128); do redis-cli -h 127.0.0.1 -p 6380 HSET h_demo "f$i" "v$i" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 HLEN h_demo
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING h_demo       # listpack
redis-cli -h 127.0.0.1 -p 6380 HSET h_demo f129 v129
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING h_demo       # hashtable
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-entries
```

**预期观察**：128 个字段是 `listpack`，第 129 个字段写入后变 `hashtable`。
**证明结论**：阈值**恰好在写入第 129 个元素时触发**（配置值 128 表示"最多允许 128 个"）；编码切换是**写时升级**而非惰性后台迁移。

### 4.3 验证 value 长度超阈值也会触发 Hash 升级

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL h_long
redis-cli -h 127.0.0.1 -p 6380 HSET h_long f1 "$(python -c "print('y'*70)")"
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING h_long       # hashtable（只有一个字段！）
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hash-max-listpack-value
```

**预期观察**：只有 1 个字段却是 `hashtable`。
**证明结论**：listpack 保留条件是"元素数 **且** value 长度"**同时**满足，任一超限即升级——这解释了"为什么我字段很少内存却很高"。

### 4.4 验证 Set 的 intset → listpack → hashtable 三级退化

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL s_demo
redis-cli -h 127.0.0.1 -p 6380 SADD s_demo 1 2 3
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_demo       # intset
redis-cli -h 127.0.0.1 -p 6380 SADD s_demo abc
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_demo       # listpack
for i in $(seq 1 200); do redis-cli -h 127.0.0.1 -p 6380 SADD s_demo "str$i" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING s_demo       # hashtable
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-intset-entries
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET set-max-listpack-entries
```

**预期观察**：`intset` → `listpack` → `hashtable` 三段跳。
**证明结论**：加非整数会**立即**击穿 intset（intset 只能存 int64）；随后元素数只到 **204**（3 个整数 + 1 个 `abc` + 200 个 `strN`）就已转 hashtable——因为 `set-max-listpack-entries`=128 **先于** `set-max-intset-entries`=512 生效，一旦从 intset 跌到 listpack，128 个元素就封顶了。**两个阈值是"谁小谁先生效"**，不是叠加关系。

### 4.5 验证 ZSet 的 listpack → skiplist 切换与内存代价

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL z_demo
redis-cli -h 127.0.0.1 -p 6380 ZADD z_demo 1 a 2 b
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING z_demo       # listpack
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE z_demo
for i in $(seq 1 200); do redis-cli -h 127.0.0.1 -p 6380 ZADD z_demo $i "m$i" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING z_demo       # skiplist
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE z_demo
```

**预期观察**：编码变 `skiplist`，且 `MEMORY USAGE` 显著增大（同样是 200 个元素，skiplist 编码远大于 listpack）。
**证明结论**：ZSet 大编码是 **skiplist + hashtable** 双结构，内存开销约为 listpack 的数倍——排行榜元素量大时要按"每个元素几百字节"估算，而不是几十字节。

### 4.6 验证 List 的 listpack → quicklist

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL l_demo
for i in $(seq 1 100); do redis-cli -h 127.0.0.1 -p 6380 RPUSH l_demo "item$i" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING l_demo       # listpack
for i in $(seq 101 300); do redis-cli -h 127.0.0.1 -p 6380 RPUSH l_demo "item$i" > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING l_demo       # quicklist
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET list-max-listpack-size
```

**预期观察**：≤128 元素是 `listpack`（单个节点装得下），超过后是 `quicklist`（拆成多节点）。
**证明结论**：Redis 7.x 的 quicklist = **链表 of listpack**，`list-max-listpack-size` 直接控制每节点元素数，兼顾内存连续性与 O(1) 头删。**转换是"写时"判定**：`listTypeTryConversion` 用 `quicklistNodeExceedsLimit(list_max_listpack_size, 当前字节数+新增字节数, 当前元素数+新增元素数)` 判断——**要写入之后会超限**才升级，所以第 129 个元素写入时就变 quicklist。
> **7.x 的双向转换（易被忽略）**：List 是唯一**能降级**回紧凑编码的类型——`listTypeTryConvertQuicklist` 会在"quicklist 只剩 1 个节点 **且** 节点大小/元素数**低于限额的一半**"时把它转回 `listpack`（缩容场景用 1/2 的更严阈值，避免删一个加一个来回抖动）。Hash / Set 没有降级路径；ZSet 只有在 `ZRANGEBYSCORE ... STORE`、`ZUNIONSTORE` 这类**写入目标对象**的场景才会把目标转回 listpack。

### 4.7 清理

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL s_int s_44 s_45 h_demo h_long s_demo z_demo l_demo
redis-cli -h 127.0.0.1 -p 6380 FLUSHDB
```
> ⚠️ **环境纪律**：本实验环境是共用实例，`FLUSHDB` / `FLUSHALL` 会清掉别的练习残留。日常收尾**用 `DEL` 精确删掉自己造的 key**；确需清库时先确认没有别的实验在跑。

## 5. 面试追问链

**Q: SDS 相比 C 字符串，len 和 alloc 字段分别解决什么问题？多花几个字节值不值？**
A: `len` 让取长度从 O(n) 变成 O(1)——`STRLEN` 在百万字节的 value 上能省掉整块内存扫描；`alloc` 让追加时能判断"要不要扩容、扩多少"，实现摊还 O(1) 的预分配。值不值取决于场景：SDS 头额外 3~16 字节，但换来了长度 O(1)、二进制安全、以及能精确控制内存上限。对一个 1MB 的 value，多 16 字节微不足道；对一个 5 字节的 value，embstr 头开销占比就高了，所以 Redis 才按 len 分 5 种头部宽度——**用空间换空间，精确到字节级**。

**Q: 为什么 embstr 长度上限是 44 而不是 64？**
A: 这是 64 位系统上的实测值：`embstr` 把 `robj`(16 字节) 和 sds 头 + 字符数据**一次 malloc 连续分配**。Redis 源码里 `OBJ_ENCODING_EMBSTR_LIMIT` 定义为 44，计算方式是 `64 - sizeof(robj) - sizeof(sdshdr8)` = 64 - 16 - 3 = 45，再减 1 留出 `\0` 终止符 → 44。为什么要留 `\0`？因为要兼容 `printf("%s", s)` 这类把 sds 当 C 字符串用的场景（很多历史代码和日志输出这么干）。**注意这是 64 位下的值，32 位下是 39**。

**Q: ziplist 的连锁更新具体是怎么发生的？为什么 listpack 换个结构就能彻底避免？**
A: ziplist 的 entry 头部存 `prevlen` = 前一个 entry 的**总字节长度**，因为长度是变长的（1 字节或 5 字节）。当插入一个中等长度元素导致前驱 entry 长度变化时，后继 entry 的 `prevlen` 字段宽度必须跟着改，这又改变了后继 entry 的总长度，进而影响再后继——理论最坏 O(n) 全链重写。listpack 的做法是**去掉 prevlen**，每个 entry 自带"自己总长度"字段，解析时用这个字段跳到下一个 entry。entry 变长只影响自己，**没有任何后继需要感知**，连锁更新从根上消失。代价是不能像 ziplist 那样靠 prevlen 反向遍历，但 listpack 额外加了 backlen 字段来支持反遍历。

**Q: listpack 也有"元素个数"字段，删掉 prevlen 后它怎么知道跳到下一个 entry？**
A: listpack 的 entry 结构是 `<total-bytes-header><encoding><data><backlen>`。头部记录**当前 entry 含头部的总字节数**（1 字节表示 <128，否则 5 字节），解析完一个 entry 后直接跳过 total-bytes 个字节就到下一个，不需要靠前驱信息推导。元素总个数存在 listpack 头部（`<4bytes 总字节数><2bytes 元素数>` 或 `<4bytes><4bytes 元素数>`，取决于大小）。这与 ziplist 靠 prevlen 反推是本质区别。

**Q: ZSet 为什么要同时用 skiplist 和 hashtable？只用 skiplist 不行吗？**
A: skiplist 擅长**按 score 排序的范围查询**（ZRANGEBYSCORE、ZRANGEBYRANK），但"按 member 精确查 score"（ZSCORE）在纯 skiplist 上是 O(n)。如果加一个 hashtable 专门做 member→score 映射，ZSCORE 就是 O(1)，代价是每个元素存两份指针+数据，内存大约翻倍。Redis 选双结构是**读性能换内存**，因为排行榜场景 ZSCORE/ZINCRBY 是高频操作而内存尚可承受。反过来，如果业务只需要范围查询且 member 不需要精确查分，Redis 7.x 的 `listpack` 编码在小规模下是更优解。

**Q: dict 的渐进式 rehash 具体在哪个函数里做？一次搬多少？**
A: `dictRehash()` 在每次 `dictFind`/`dictAdd`/`dictDelete` 等操作入口被调用，`_dictRehashStep` 每次搬迁**一个桶**（不是固定数量，而是遍历 `ht[0]` 的游标，每次 `dictNext` 一步）。搬迁时机在 `_dictExpandIfNeeded` 里判断：`ht[0].used >= ht[0].size` 且当前不在 rehash 中，则分配 `ht[1]`，size 取 `used` 的 2 的幂（至少翻倍）。rehash 期间查找需同时查 `ht[0]` 和 `ht[1]`，新增只放 `ht[1]`，删除只标记。搬迁完成后 `ht[0]` 被释放、指针交换。

**Q: 为什么不用"一次扩容 + 后台线程搬迁"？渐进式 rehash 也有缺点吧？**
A: 渐进式的缺点有三个：① rehash 期间**内存翻倍**（两表共存）；② 查找要查两张表，CPU 开销上升；③ 需要游标状态，逻辑更复杂。但对比"主线程一次性搬迁"，渐进式的优势是**单次延迟可控**——千万级 dict 一次性搬迁会阻塞主线程几百毫秒甚至秒级，直接导致请求超时。Redis 选择了"用内存和一点 CPU 换延迟稳定"，因为对缓存服务而言，**延迟毛刺往往比内存更致命**。而且 Redis 7.x 后 I/O 线程和后台线程承担了部分工作，渐进式的单次搬迁量更小。

**Q: intset 既然是数组，插入为什么不是 O(1)？**
A: intset 要求元素**保持升序排列**，这样才能用二分查找（O(log n)）并支持 ZINTERSECT 之类快速交集。插入时若新元素不在末尾，需要 memmove 后续元素 → O(n)。若新元素大于所有现有元素，直接追加即 O(1)。所以 intset 适合"只增不改、以集合运算为主"的场景；如果业务频繁插入中间值，intset 会被迫转换成 hashtable。

**Q: Hash 用 listpack 和 hashtable，行为有差别吗？**
A: **对用户完全透明**，命令语义一致。但性能特征不同：listpack 编码下 `HGET`/`HGETALL` 是**线性扫描**（O(n)），hashtable 是 O(1)。所以小 Hash 用 listpack 很快（都在 cache line 内），大 Hash 必须用 hashtable 否则退化成"每次 HGET 都全表扫"。另外 listpack 编码的 Hash **不能有 TTL**（Redis 7.4 之前 hash field 不支持过期时间；7.4 引入了 HEXPIRE/HPEXPIRE 才补上这个能力，且 listpack 编码的 hash 仍需先升级）。

**Q: 你怎么知道线上一个 key 是哪种编码？会不会有性能隐患？**
A: 用 `OBJECT ENCODING <key>`，这是 O(1) 的直接读取。**7.4 的返回字符串要认全**：`int` / `embstr` / `raw` / `listpack` / `listpackex` / `quicklist` / `intset` / `hashtable` / `skiplist` / `stream`；**`listpackex` 是 Redis 7.4 新增的**（带 TTL/元数据的 Hash，7.0~7.2 没有这个值），别误判成"未知编码"。线上巡检可以用 `redis-cli --bigkeys` 或 `--memkeys` 做采样（注意：这两者会遍历整个 keyspace，有代价，见 `06-performance-diagnosis.md`）。
隐患点是：**大多数编码升级是不可逆的**（Hash / Set 升级后不会自动降回来，除非删掉重建），所以一个曾经很大但后来变小的 Hash 会一直占 hashtable 的内存。**例外**：① **List** 在 Redis 7.x 有降级路径——quicklist 缩到"只剩 1 个节点且低于限额一半"会转回 `listpack`；② **ZSet** 只在 `ZRANGEBYSCORE ... STORE` / `ZUNIONSTORE` 等写目标对象的场景会把目标转回 listpack。**面试要点：不要把"编码不可逆"当成铁律，要能按类型分别说清。**

## 6. 推导 / 手写题

### 题目 1：手写"动态字符串"，要求支持 append / strlen / 子串，且 append 摊还 O(1)

**考察点**：SDS 的 len/alloc/预分配思想。

**解题思路**：
1. 结构体设计：`struct SDS { size_t len; size_t alloc; char buf[]; }`（柔性数组，头部紧贴数据，节省一次 malloc）。
2. `strlen` 直接返回 `len`，O(1)。
3. `append` 前调用 `makeRoomFor`：若 `len + addlen > alloc`，新 `alloc = max(2*(len+addlen), len+addlen+1)`（Redis 做法：小于 1MB 时取 2 倍，超过 1MB 时每次只加 1MB），再 `realloc`。
4. `free`/截短时，若 `alloc - len > len/2` 且 `alloc > 1MB`，缩容到 `2*len`——这就是**惰性释放**。
5. 关键点：**缩容要小心**，若每次截短都立刻 realloc，会引入频繁 memcpy；Redis 选择"等到下次扩容时顺带缩"，用空间换时间。

**追问**：为什么不直接用 `char*` + `strlen`？——`strlen` 是 O(n)，而 Redis 每次 `GET` 都要取长度才能正确分配返回缓冲；百万字节 value 的 `STRLEN` 是实打实的内存扫描。

### 题目 2：给定一个 Hash 有 100 个字段，value 平均 20 字节，现在要写入 10 个长度为 200 字节的新字段。设计一个方案把内存峰值降到最低，并说明代价。

**考察点**：listpack 编码升级的内存尖峰。

**解题思路**：
1. 先算现状：100 字段 × (value 20 + overhead ~ 10) ≈ 3KB，listpack 编码。
2. **朴素做法的问题**：直接 HSET 第一个 200 字节的字段，整个 Hash 立即升级为 hashtable。升级瞬间要**同时持有 listpack 和 hashtable 两份数据** → 内存尖峰 = 3KB + hashtable 预估大小。这个尖峰在 maxmemory 接近上限时会直接触发淘汰甚至 OOM。
3. **优化方案 A（换结构）**：不要用 Hash 存这种"少数字段但 value 很大"的数据。value 200 字节已经接近 `hash-max-listpack-value`(64) 的 3 倍，listpack 的紧凑优势本就不存在。改用 **String 存 JSON** 或 **独立 key 存大 value**，避免整个结构的编码升级。
4. **优化方案 B（预扩容）**：先 `CONFIG SET hash-max-listpack-entries`（或 `hash-max-listpack-value`）临时调大，让 Hash 先升级为 hashtable，再写入。这样只有一次升级，且升级前后的内存可通过 `MEMORY USAGE` 前后对比确认增量可控。生产上更稳的做法是**在低峰期主动升级**。
5. **优化方案 C（拆 key）**：把大 value 拆成 `h_big:{id}:part1`、`h_big:{id}:part2`，用 Hash 存元数据 + String 存分片，读取时 pipeline 合并。

**追问**：编码升级能回退吗？——**不能**。Redis 只在编码不满足条件时升级，不会因为元素变少而降级（哈希表收缩是 dict 内部的 bucket 收缩，与 Hash 编码降级无关）。所以删字段救不了内存，必须 `DEL` 重建。

### 题目 3（拔高）：为什么 Redis 7.0 把 quicklist 的节点内容从 ziplist 换成 listpack，而不是继续用 ziplist？

**考察点**：编码演进的历史脉络与技术取舍。

**解题思路**：
1. 先讲清楚 ziplist 被淘汰的根因：**连锁更新**是理论上的 O(n) 最坏情况。Redis 官方在 5.0 引入 listpack 就是为了解决它，但 5.0/6.x 出于兼容性保留了大量 ziplist 场景（quicklist 节点仍是 ziplist）。
2. 7.0 是"彻底清理"：ziplist 代码整体删除，quicklist 节点改为 listpack，配置项**改名为** `listpack-*`（旧名保留为兼容别名）。
3. 收益是**消除一整类最坏情况延迟**——线上"偶发几百毫秒毛刺"往往就是连锁更新造成的，而这类问题极难复现和定位。Redis 宁可付出一次性的迁移成本也要换掉它。
4. 同时要提 listpack 的**代价**：单个 listpack 节点不能无限大（否则失去链表拆分头删的优势），所以 `list-max-listpack-size` 必须限制节点大小，Redis 7.0 还支持"按字节限制"与"嵌套 listpack 处理超大元素"。
5. 补充面试加分点：Redis 5.0 引入 listpack 时**没立刻替换 ziplist**，是因为要保证滚动升级期间新旧版本兼容——这是渐进式替换而非一步到位的工程实践。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| ziplist 是否还在 | "Redis 用 ziplist 存小 Hash/ZSet" | ziplist 在 **Redis 7.0 已彻底移除**；5.0 引入 listpack，7.0 全面替换，配置项也改名为 `*-listpack-*` | |
| Hash 大编码 | "Hash 编码就是 hashtable" | 小 Hash 用 **listpack**（连续内存），超过阈值才升级为 hashtable；元素数 **或** value 长度任一超限即升级 | |
| listpack 编码的 Hash 性能 | "listpack 的 HGET 也是 O(1)" | listpack 编码下 HGET 是**线性扫描 O(n)**，只是元素少时缓存友好、实测更快；元素多了必须升级 | |
| ZSet 大编码 | "ZSet 大编码是 skiplist" | 是 **skiplist + hashtable 双结构**，skiplist 管范围查询，hashtable 管按 member 精确查分，内存约为 listpack 的 2~3 倍 | |
| embstr 44 字节 | "embstr 超过 64 字节变 raw" | 上限是 **44 字节**（64 位系统：64 - sizeof(robj) - sizeof(sdshdr8) - 1）；32 位下是 39 | |
| SDS 预分配 | "Redis 每次 append 都 realloc" | 小于 1MB 时按**新长度翻倍**预分配，超过 1MB 每次只加 1MB，从而摊还 O(1) | |
| SDS 惰性释放 | "SET 短了内存立刻降" | SDS 保留 alloc 容量，缩短只改 len，**不立刻归还内存**；后续扩容或删除时才真正释放 | |
| dict 扩容 | "dict 扩容是原子完成的" | 是**渐进式 rehash**：每次操作顺带搬一个桶，双表共存期内存翻倍 | |
| intset 能力 | "intset 能存任意类型的 Set" | intset **只能存 int64**；混入非整数立即转 listpack/hashtable | |
| 配置项名称 | "Redis 7.4 里 `hash-max-ziplist-entries` 会报错，只能用新名" | **不会报错**——旧名在 7.4 仍是**有效别名**（改旧名会同步改新名）。但它已废弃，**新写一律用 `hash-max-listpack-entries`** | |
| `OBJECT FREQUENCY` | "Redis 用 OBJECT FREQUENCY 查访问频率" | Redis 7.4 的子命令是 **`OBJECT FREQ`**（`OBJECT HELP` 实测只有 ENCODING/FREQ/IDLETIME/REFCOUNT/HELP）；且**必须** `maxmemory-policy` 为 LFU 系列，否则对**已存在**的 key 返回 `ERR An LFU maxmemory policy is not selected...`；key 不存在时先返回 nil、不会报这个错 | |
| `list-max-listpack-size` 语义 | "这个值就是每节点放多少元素" | **正数 = 元素数上限**，**负数 = 字节上限**（-1=4KB，**-2=8KB 是 7.4 内建默认**）；本实验环境用的是正数 128。负值语义从 Redis 7.0 起支持 | |
| 编码翻转条件 | "元素数等于阈值就升级" | 是**严格大于**：阈值 128 表示最多允许 128 个，**第 129 个**才升级 | |
| 编码能否降级 | "编码升级不可逆" | Hash / Set **不可逆**；**List 在 7.x 可降级**（quicklist 缩到 1 节点且低于限额一半 → 转回 listpack）；ZSet 仅在 `ZRANGEBYSCORE ... STORE` / `ZUNIONSTORE` 的目标对象上转回 | |
