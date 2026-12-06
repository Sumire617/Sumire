# Redis 过期删除与内存淘汰

> 一句话本质：过期删除解决"数据不再需要"，淘汰策略解决"内存装不下"，前者由 TTL 驱动（精确到毫秒记录、按需+周期两种方式清理），后者由 maxmemory 驱动（内存水位触发、按策略牺牲数据保服务可用）。

## 1. 是什么

两个机制、两个触发源：

| 机制 | 触发源 | 解决什么 | 关键配置 |
|---|---|---|---|
| **过期删除（expire）** | key 的 TTL 到期 | 数据"生命周期"结束 | `EXPIRE`/`PEXPIRE`/`SETEX`/`SET ... PX`；`expired_keys` 指标 |
| **内存淘汰（eviction）** | `used_memory > maxmemory` | 数据太多装不下 | `maxmemory` + `maxmemory-policy`；`evicted_keys` 指标 |

### 1.1 过期时间的精度

Redis 内部用**毫秒**记录过期时间戳，对外命令分两档：

| 命令 | 单位 | 内部精度 | 说明 |
|---|---|---|---|
| `EXPIRE key 100` | **秒** | 毫秒 | 实际是 100000 ms |
| `PEXPIRE key 100000` | **毫秒** | 毫秒 | 精确控制 |
| `TTL key` | 返回**秒**（向下取整） | — | 已过期返回 -2，不存在返回 -1，永久返回 -1 |
| `PTTL key` | 返回**毫秒** | — | 同上语义 |
| `SETEX key 100 v` | 秒 | 毫秒 | 原子"设值+设TTL" |
| `SET key v PX 100` | 毫秒 | 毫秒 | 原子，推荐写法 |

**关键细节**：`TTL` 返回的秒数是**向下取整**的。例如 `SET k v EX 100` 后立刻 `TTL k` 返回 100，但 `PTTL k` 返回 99966（已经过去了几毫秒）。所以"100 秒后过期"实际是"100 秒内过期，但可能只活了 99.999 秒"。

**`EXPIRE` 的修饰符**（面试常被追问）：
- `EXPIRE key 100 NX` —— 只在 key **没有** TTL 时设置。
- `EXPIRE key 100 XX` —— 只在 key **已有** TTL 时更新。
- `EXPIRE key 100 GT` —— 只在新 TTL **更大**时设置。
- `EXPIRE key 100 LT` —— 只在新 TTL **更小**时设置。

**`PERSIST key`** 移除 TTL，让 key 永久存在，返回 1 表示成功。

### 1.2 惰性删除 vs 周期删除

Redis 采用**两者结合**：

**惰性删除（lazy expiration）**：访问 key 时才检查。`GET`/`EXISTS`/`SET` 等任何命令碰到一个已过期的 key，先从字典中**删除它**，再返回"key 不存在"。
- 优点：**零额外开销**，不占用 CPU 做无用功。
- 缺点：**内存不会立刻释放**。如果这个 key 再也没人访问，它会一直占着内存直到被周期删除扫到。

**周期删除（active expire cycle）**：Redis 在 `serverCron` 里调用 `activeExpireCycle`，**默认每秒执行 10 次**（`hz 10`），每次：
1. 从**设置了 TTL 的 key** 中**随机采样**（`ACTIVE_EXPIRE_CYCLE_SAMPLES`，默认 20 个）。
2. 检查每个样本是否过期，**过期则删除**。
3. 如果本轮过期比例 > **25%**（`ACTIVE_EXPIRE_CYCLE_ACCEPTABLE_STALE`，即 20 个样本中过期 ≥ 5 个），说明 TTL 集中到期，**继续下一轮采样**；否则本轮结束。

**为什么是采样而不是全量扫描**：
- 全量扫描 100 万个 key 每秒一次 = CPU 全浪费在遍历上。
- 采样 20 个的代价是常数级，**且时间复杂度与 key 总量无关**。
- 代价是**删除有延迟**：一个刚过期的 key 可能要等到下一轮采样才被删（最坏几百毫秒），也可能因为一直没被采样到而**长期滞留内存**。

**"时间到就删"是错的**：Redis 的过期语义是"**逻辑上已经不可见，物理上尽快回收**"。`GET` 一个已过期 key 一定返回 nil（逻辑正确），但它的内存可能还在（物理滞后）。

### 1.3 过期事件通知

Redis 可以在 key 过期时**发布事件**给客户端：

```bash
CONFIG SET notify-keyspace-events "Ex"
```
- `E` = keyevent 事件（`__keyevent@<db>__:expired`）
- `x` = expired 事件
- `A` = alias for "g$lshztdxe"（几乎所有事件类型）

订阅方式：
```bash
# keyevent 方式
redis-cli -h 127.0.0.1 -p 6380 PSubscribe '__keyevent@0__:expired'
# keyspace 方式（能拿到 key 名字）
redis-cli -h 127.0.0.1 -p 6380 PSubscribe '__keyspace@0__:expired'
```

**重要坑**：过期通知是**尽力而为**的，不是可靠的——如果订阅者连接断开、或者通知产生时没有订阅者，事件就**永久丢失**。所以它**不能用于**做精确的业务逻辑（比如"订单超时后必须发消息"），只能用于"尽力而为"的场景（如清理、统计）。

### 1.4 内存淘汰：8 种策略

当 `used_memory > maxmemory` 时，Redis 按 `maxmemory-policy` 决定淘汰谁。

| 策略 | 淘汰范围 | 依据 | 适用场景 |
|---|---|---|---|
| `noeviction` | **不淘汰** | — | 数据不能丢：数据库缓存、Redis 本身做存储（返回 OOM 错误） |
| `volatile-lru` | 只淘汰**有 TTL** 的 key | LRU | 纯缓存且所有 key 都设了 TTL |
| `volatile-lfu` | 只淘汰有 TTL 的 key | LFU | 同上，且访问热度分化明显 |
| `volatile-random` | 只淘汰有 TTL 的 key | 随机 | 同上，不需要 LRU 精度 |
| `volatile-ttl` | 只淘汰有 TTL 的 key | **剩余 TTL 最短** | 需要优先清理快过期的（如会话、临时授权） |
| `allkeys-lru` | **淘汰所有** key | LRU | **通用缓存首选** |
| `allkeys-lfu` | 淘汰所有 key | LFU | 缓存且**扫描型读多**（如爬虫式全表扫描），LFU 能保住热点 |
| `allkeys-random` | 淘汰所有 key | 随机 | 兜底策略 |

**关键区别**：
- `volatile-*` 系列：如果**没有足够的带 TTL 的 key 可淘汰**，Redis **不会淘汰不带 TTL 的 key**，而是**返回 OOM 错误**。这是 `volatile-*` 的经典坑：以为设了 volatile-lru 就安全，结果写入了大量永久 key 后内存爆掉且无法淘汰。
- `allkeys-*` 系列：一定会淘汰到东西，但可能淘汰掉"你不想丢"的数据。

**选择建议**：
- Redis 做**纯缓存**（可重建、可丢失）→ `allkeys-lru` 或 `allkeys-lfu`。
- Redis 里**混放了不能丢的数据** → 用 `noeviction` + 应用层限流，或者把不可丢的数据放独立实例。
- `volatile-*` 的适用面很窄，面试时要说清它的失效条件。

### 1.5 LRU 与 LFU 的近似实现

Redis **没有维护真正的 LRU 链表**（那要每个对象额外维护双向指针，内存开销大且每次访问都要改指针）。它用的是**近似 LRU**：

**LRU 的近似实现**：
1. Redis 7.x 的 `robj` 是 **16 字节**（`type:4` + `encoding:4` + `lru:24` 打包成 4 字节，加 `refcount` 4 + `ptr` 8）。其中 **24 bit 的 `lru` 字段**就是 LRU 时钟位，记录的是**相对全局 LRU 时钟的偏移**（不是绝对时间戳）。
2. **LRU 时钟分辨率是 1000ms（1 秒）**：`LRU_CLOCK_RESOLUTION = 1000`，`LRU_CLOCK()` = `(mstime()/1000) & LRU_CLOCK_MAX`；`LRU_CLOCK_MAX = 2^24-1` 秒 ≈ **194 天** uptime 后回绕。空闲时间由 `(LRU_CLOCK() - o->lru) * 1000` 毫秒算出。
3. **同一个 24 bit 字段的低 8 bit 在 LFU 模式下被复用**成频率计数器（见下）——所以 LRU 与 LFU 不额外占内存，切换策略也不需要迁移数据。
4. 淘汰时用 `maxmemory-samples`（默认 **5**）个**随机样本**（`randomkey`），选出其中**最久未被访问**的那个淘汰。
5. **采样而非全排序**：找最差的那个只需要随机抽几个比一比，O(5) 而不是 O(n)。Redis 官方的实验数据表明：**5 个随机样本已经能达到和真正 LRU 92% 以上的准确度**。

**为什么要"近似"**：精确 LRU 需要维护链表头尾，每次访问都要把对象移到链表头部 → **每次读写都变成 O(1) 但带指针修改**，在高并发下竞争激烈，且对象内存要多存两个指针（16 字节/对象，几百万对象就是几十 MB）。近似 LRU 的取舍是：**用一点不精确换零维护成本**。

**LFU 的近似实现**（Redis 4.0 引入）：
1. 复用上面那个 **24 bit 字段的低 8 位**作为 LFU 计数器（初值 `LFU_INIT_VAL` = 5）——**不额外占内存**。
2. **访问计数**：`counter = LFU_INCR(counter)`。不是简单 +1，而是 `if (counter + 1 > 255) counter = 255 else counter++`（封顶 255，防止溢出）。
3. **对数缩放**：真实访问次数可能是百万级，8 位存不下，所以用 `LFU_LOG` 对数计数：`LFU_BASE = 255`，`factor = lfu-log-factor`（默认 **10**），当 counter == 255 时，`counter = BASE * log(base) / log(base-1)`，这样高频 key 的 counter 会缓慢逼近 255 而非瞬间溢出。
4. **时间衰减**：`lfu-decay-time`（默认 **1 分钟**）。每次访问时，若距上次访问超过衰减周期，counter 按 `LFU_DECAY` 衰减 `penalty = last_access_time / decay_time`，即 `counter -= counter * penalty / base`。
5. **淘汰时**选 counter **最小**的样本淘汰。

**LRU vs LFU 的本质差异**：
- **LRU 是"短期视角"**：只看"最近有没有被用"，一次突发访问就能把冷 key 顶上来。
- **LFU 是"长期视角"**：看"历史上被用了多少次"，抗突发流量，对**扫描型读**（比如爬虫遍历全表，只有少数 key 是真正热点）特别有效——LRU 会因为爬虫扫过所有 key 而把热点挤出去，LFU 不会。

**Redis 7.x 的 `maxmemory-policy` 与 LFU 配置**：
- `lfu-log-factor`（默认 10）：越大 → 计数增长越慢 → 抗**突发**能力越强，但**区分度**下降。
- `lfu-decay-time`（默认 1，单位分钟）：越大 → 衰减越慢 → 老热点的"热度"保持越久。

### 1.6 maxmemory 怎么配

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory 268435456
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-samples
```

**maxmemory 应该设为机器内存的多少？**

关键约束：Redis 需要额外内存做 **fork 的 COW**（BGSAVE / BGREWRITEAOF / 全量同步）。fork 瞬间的内存占用可达 **2 倍**。

**经验公式**：
```
maxmemory ≤ 物理内存 × 60%   （单机，无持久化压力）
maxmemory ≤ 物理内存 × 50%   （开启 AOF/RDB 且会定期 fork）
```

另外要留出：
- **客户端缓冲（output buffer）**：大 value 返回时的缓冲。
- **复制缓冲**：`client-output-buffer-limit`（replica 客户端）。
- **AOF 缓冲**。
- **Lua 脚本**、**大 key 删除**的临时开销。
- **碎片**（见下节）。

**另一个常被忽略的点**：`maxmemory` 统计的是 `used_memory`（Redis 分配器申请到的内存），而 `used_memory_rss` 是操作系统看到的实际 RSS。**碎片化严重时 RSS 可能远大于 maxmemory**，导致还没到 maxmemory 就被 OOM Killer 干掉。

### 1.7 内存碎片与 allocator

**碎片产生的原因**：
- jemalloc 按 **size class**（如 8B、16B、32B…）分配，实际申请 10 字节会被分配到 16 字节的块 → **内部碎片**。
- 频繁申请/释放不同 size class → 内存块无法合并 → **外部碎片**。
- Redis 7.0 起支持 **active defrag**（`activedefrag yes`）在后台自动整理碎片。
  > **环境约束（实测）**：active defrag **依赖 Redis 编译时使用的定制 jemalloc**。官方 Linux 发行版和 `redis:7.4-alpine` 镜像带这个定制 jemalloc（可开启），而**本机的 Windows msys2 构建不支持**，`CONFIG SET activedefrag yes` 会报 `ERR CONFIG SET failed ... Active defragmentation cannot be enabled: it requires a Redis server compiled with a modified Jemalloc ...`。**这是发行版限制，不是配置写错了**——遇到该报错只能改用重启释放/换发行版（详见 `06-performance-diagnosis.md`）。

**关键指标**：
```bash
redis-cli -h 127.0.0.1 -p 6380 INFO memory
```
| 指标 | 含义 | 健康范围 |
|---|---|---|
| `used_memory` | Redis 分配器已申请的内存 | — |
| `used_memory_rss` | OS 看到的 RSS | ≈ used_memory |
| `mem_fragmentation_ratio` | `rss / used_memory` | **1.0 ~ 1.5** |
| `mem_fragmentation_bytes` | `rss - used_memory` | 越小越好 |
| `allocator_frag_ratio` | 分配器内部碎片比 | ≈ 1.0 |
| `allocator_frag_bytes` | 分配器内部碎片 | — |
| `used_memory_peak_human` | 内存峰值 | 应 ≤ maxmemory |
| `used_memory_dataset_human` | 数据集本身占用的内存 | — |

**`mem_fragmentation_ratio` 的解读（陷阱）**：
- **> 1.5**：碎片严重。要么开 `activedefrag yes`，要么 `CONFIG SET maxmemory-policy` 下考虑 `jemalloc` 参数调优，要么重启释放。
- **< 1.0**：说明 **RSS 小于 used_memory**，通常是**大量数据已被逻辑删除但还没还给 OS**（惰性释放 + jemalloc 缓存），或者**刚 fork 完 COW 还在**。这不一定是坏事，但意味着**实际可写入的内存比 maxmemory 少**。
- 特别注意：**刚做过 BGSAVE/BGREWRITEAOF/全量同步后 ratio 会短暂飙升**（COW），然后回落。

### 1.8 BigKey / BigValue：定义与危害

**定义（业界通行）**：
| 类型 | 阈值（常用） | 说明 |
|---|---|---|
| BigKey（集合类） | 元素数 > **5000**（严格场景 > 10000） | hash/list/set/zset 的元素个数过多 |
| BigValue（单值） | 单个 value 大小 > **10KB**（严格场景 > 100KB） | string 的字节数过大 |
| BigKey（字节维度） | 集合总内存 > **10MB** | 更贴近内存视角 |

**危害（这是面试重点）**：

| 危害 | 机理 |
|---|---|
| **阻塞主线程** | Redis 单线程执行命令。`HGETALL` 一个 100 万字段的 hash、或者 `DEL` 一个大集合，**整个服务卡住**，所有请求超时。 |
| **网络带宽打满** | 单个 key 拉出 10MB 数据，一个慢客户端能拖垮整个实例（`client-output-buffer-limit` 触发前的缓冲区膨胀） |
| **删除卡顿** | `DEL` 大 key 要**同步释放**大量内存，耗时可达数百毫秒甚至秒级 → 毛刺 |
| **迁移困难** | 集群迁移一个大 key 需要几秒，期间该 slot 阻塞 |
| **持久化放大** | BGSAVE 时 fork + COW，一个大 key 的每次修改都会触发整页复制 |
| **replication 抖动** | 大 key 的全量同步占用大量带宽，拖慢其他副本 |
| **内存不均** | 大 key 独占内存，其他业务无空间可用 |

**核心认知**：Redis 的"单线程"指的是**命令执行**单线程，慢命令的影响是**全局性的**——一个 `HGETALL` 能让整个实例的 P99 延迟从 1ms 变成 1s。

### 1.9 DEL 的阻塞问题

**问题**：`DEL` 一个包含 100 万元素的 list（或 10MB 的 string），Redis 需要**在主线程中同步完成内存释放**。大对象释放涉及成百上千次 `free()` 调用，耗时可能达到**几百毫秒到秒级**。期间 Redis **完全不处理其他命令**。

**解决方案**：

**方案 1：UNLINK（Redis 4.0+）** —— 首选
```bash
redis-cli -h 127.0.0.1 -p 6380 UNLINK bigkey
```
`UNLINK` 只做两件事：① 从字典中**摘除** key（O(1)，之后访问立即返回不存在）；② 把实际释放交给**后台线程**（`bio` 后台线程，`lazyfree` 机制）。主线程只付 O(1) 的代价。

**方案 2：lazyfree 配置项**（Redis 6.0 引入，把"哪些场景自动异步释放"拆成开关）
```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-user-del
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-user-flush
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-eviction
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-expire
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lazyfree-lazy-server-del
```
让 `DEL`/`FLUSHALL`/淘汰/过期都走异步释放。

> **事实口径（实测纠正，与常见资料相反）**：**Redis 7.4 的 `lazyfree-lazy-*` 五项内建默认全部是 `no`**——`lazyfree-lazy-user-del`、`lazyfree-lazy-user-flush`、`lazyfree-lazy-eviction`、`lazyfree-lazy-expire`、`lazyfree-lazy-server-del` 五个都是 `no`（核对依据：官方 `redis.conf` 的 **6.2 / 7.0 / 7.4 三个分支全是 `no`**；AWS MemoryDB 的 Valkey 7 参数表同样标 `Default: no`）。
> **本实验环境实测也是 `no`**——`scripts/local/redis-master.conf` 没有覆盖任何 lazyfree 项，所以 `CONFIG GET` 看到的 `no` **就是 7.4.2 的内建默认值**。
> → **要异步删除大 key / 异步过期 / 异步淘汰，必须显式开**：
> ```bash
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-user-del yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-user-flush yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-expire yes
> redis-cli -h 127.0.0.1 -p 6380 CONFIG SET lazyfree-lazy-eviction yes
> ```
> （`CONFIG SET` 只在当前进程有效，要持久生效还得写进 `scripts/local/redis-master.conf` 并重启。）
>
> **面试讲法（按这个顺序讲）**：
> 1. **解决什么问题**：`DEL` 大 key 要在**主线程同步 free** 成百上千个内存块 → 主线程被卡住，整个实例的请求排队（P99 直接被打飞）。
> 2. **不开会有多大影响**：不设 `lazyfree-lazy-user-del yes` 时，**`DEL` 就是同步释放**——大 key 的删除耗时是**几百毫秒到秒级**（可用 `SLOWLOG GET` 抓这条 `DEL` 的实际耗时来量化：`DEL` 出现在慢日志里、`UNLINK` 不会出现），且这段时间**全实例不可用**。
> 3. **开了之后**：① `DEL` 走与 `UNLINK` 相同的路径，主线程只做 O(1) 的"从字典摘除"，实际释放交给 **bio 后台线程**；② `lazyfree-lazy-user-flush yes` 让 `FLUSHALL`/`FLUSHDB` 不再卡主线程；③ `lazyfree-lazy-expire yes` 让**过期删除**走后台释放（否则大 key 过期时会在 `activeExpireCycle` 里同步 free，周期删除本身就变成一次毛刺）；④ `lazyfree-lazy-eviction yes` 让**淘汰**走后台释放。
> 4. **版本差异提醒**：这个开关是 **Redis 6.0 才引入的**，而且**各发行版 / 托管服务给的 `redis.conf` 模板与参数组可能不一样**（有的是 `no`，有的是 `yes`）。**线上一定以 `CONFIG GET` 实测为准，别背默认值。**
>
> 补充：`UNLINK` **命令**本身是无条件走后台线程释放的，不受这些开关影响；开关管的是**`DEL` 这类命令**要不要也异步。

**方案 3：渐进式删除**（bigkey 场景最常用）
```bash
# 对 list：每次删 100 个
redis-cli -h 127.0.0.1 -p 6380 LTRIM biglist 1000 -1
# 对 hash：分批 HDEL
redis-cli -h 127.0.0.1 -p 6380 HSCAN bighash 0 COUNT 500
# 对 zset：分批 ZREMRANGEBYRANK
redis-cli -h 127.0.0.1 -p 6380 ZREMRANGEBYRANK bigzset 0 999
```
每批之间 sleep，让出主线程。

**方案 4：拆分**（治本）
从数据结构设计上避免大 key：把 10 万个元素的 hash 拆成 100 个 1000 元素的 hash（`hash:{id}:{shard}`）。

## 2. 为什么这么设计（不这样会出什么问题）

- **为什么过期要"惰性 + 周期"两条腿**：只有惰性 → 冷 key 的内存永远不释放，Redis 会被大量无人访问的过期数据撑爆；只有周期 → 每秒全量扫描百万 key，CPU 100% 占用且毫无产出（而且绝大部分 key 没过期）。组合起来：惰性保证**读到的过期数据一定是干净的**，周期保证**内存最终会回收**，采样保证**成本是常数**。
- **为什么 LRU 是近似的**：精确 LRU 要维护双向链表，每次访问都要改指针——在 Redis 这种"读多写少、对象海量"的场景下，链表头部的指针竞争会成为热点，而收益（从 92% 准确度到 100%）微乎其微。**近似 LRU 用 92% 的准确率换掉了 100% 的维护成本**，这是典型的"够用就好"工程取舍。
- **为什么淘汰策略要分 volatile 和 allkeys**：因为"哪些数据可以丢"是**业务语义问题**，Redis 无法自动得知。提供两组选项让运维按"数据可丢性"划分策略，而不是强制所有场景用同一套。
- **为什么 `noeviction` 也算一种策略**：因为**"拒绝写入"本身是一种正确行为**——当数据不可丢时，宁可让应用收到 OOM 错误并降级，也不能悄悄删掉用户的订单。

## 3. 怎么用 / 边界与退化场景

### 3.1 内存与淘汰配置速查

> **实验环境基线**：`maxmemory 128mb`（= 134217728）+ `maxmemory-policy allkeys-lru`（实测确认）。下面这些 `CONFIG SET` 是**实验用的**，做完必须改回基线（`CONFIG SET maxmemory 134217728` / `CONFIG SET maxmemory-policy allkeys-lru`）——6380 是共享实例，改了会影响别的练习。

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory 134217728
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lfu
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-samples
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-samples 10
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lfu-log-factor
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET lfu-decay-time
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET activedefrag
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET activedefrag yes
```

### 3.2 监控指标速查

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|used_memory_rss_human|mem_fragmentation_ratio|maxmemory_human|used_memory_peak_human'
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'evicted_keys|expired_keys|expired_stale_perc|keyspace_hits|keyspace_misses'
```

| 指标 | 报警阈值建议 | 含义 |
|---|---|---|
| `evicted_keys` | 持续增长 | **数据在被淘汰**——缓存场景可能正常，数据库场景是事故 |
| `expired_keys` | 陡增 | TTL 集中到期（可能雪崩） |
| `expired_stale_perc` | > 25 持续 | 过期删除跟不上（周期删除压力过大） |
| `mem_fragmentation_ratio` | > 1.5 | 碎片严重 |
| `used_memory / maxmemory` | > 0.9 | 逼近水位，fork 可能 OOM |
| `keyspace_misses/(hits+misses)` | 突增 | 缓存命中率下降 |

### 3.3 退化场景

- **`volatile-*` 策略下没有可淘汰的 key**：所有带 TTL 的 key 都不够淘汰时，Redis 返回 **OOM 错误**，写入失败。表现为"明明配置了 volatile-lru，内存满了却一个 key 都删不掉"。
- **maxmemory 设置过大**：超过物理内存 → 还没到 maxmemory 就被 OOM Killer 杀掉。表现为 Redis 进程"莫名其妙"消失，`dmesg` 里有 oom-killer 记录。
- **LFU 计数在切换策略后失真**：`CONFIG SET maxmemory-policy` 在 LRU 和 LFU 之间切换时，计数会**逐渐调整**，不是立刻生效。切换到 LFU 后立刻 `OBJECT FREQ` 可能拿到不准确的值。
- **采样数太小**：`maxmemory-samples` = 1 时，淘汰完全随机，等于 `allkeys-random`。设大（如 20）能提升 LRU 精度，但**每次淘汰要采样 20 个 key**，有 CPU 成本。
- **过期事件丢失**：订阅者断连期间的事件永久丢失，不能作为可靠的业务触发源。

## 4. 动手验证

### 4.1 验证 TTL 精度与过期后的读取行为

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL ex_demo
redis-cli -h 127.0.0.1 -p 6380 SET ex_demo v EX 2
redis-cli -h 127.0.0.1 -p 6380 TTL ex_demo      # 2（秒，向下取整）
redis-cli -h 127.0.0.1 -p 6380 PTTL ex_demo     # 1999xx（毫秒）
sleep 3
redis-cli -h 127.0.0.1 -p 6380 GET ex_demo      # (nil)
redis-cli -h 127.0.0.1 -p 6380 EXISTS ex_demo  # 0
```

**预期观察**：`TTL` 返回 2 而 `PTTL` 返回接近 200000 的毫秒值；3 秒后 `GET` 返回 nil。
**证明结论**：内部是毫秒精度，`TTL` 向下取整只影响展示；**读取过期 key 一定返回 nil**（惰性删除保证逻辑正确）。

### 4.2 观察 expired_keys 与周期删除

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep expired_keys
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET hz
# 批量造 200 个 3 秒过期的 key
redis-cli -h 127.0.0.1 -p 6380 EVAL "for i=1,200 do redis.call('SET','exp:'..i,'v','EX',3) end return 200" 0
sleep 5
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep -E 'expired_keys|expired_stale_perc|expire_cycle_cpu_milliseconds'
```

**预期观察**：即使**没人访问**这些 key，`expired_keys` 也会增长（周期删除把它们回收了）。
**证明结论**：惰性删除**不会**回收无人访问的过期 key，必须靠 `activeExpireCycle`；`hz 10` 决定了它每秒跑 10 次。

### 4.3 观察 noeviction 与 allkeys-lru 的差异

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory 1mb
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy noeviction
redis-cli -h 127.0.0.1 -p 6380 SET x1 v1
# 预期报错：OOM command not allowed when used memory > 'maxmemory'.
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -h 127.0.0.1 -p 6380 SET x2 v2
redis-cli -h 127.0.0.1 -p 6380 INFO stats | grep evicted_keys
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory 128mb
```

**预期观察**：noeviction 下 `SET` 返回 `OOM command not allowed...`；切到 allkeys-lru 后写入成功且 `evicted_keys` 递增。
**证明结论**：策略切换**立即改变写入行为**（Redis 7.x 中 maxmemory/maxmemory-policy 都可运行时 `CONFIG SET`）；noeviction 把内存问题暴露为显式错误，allkeys-lru 则静默牺牲数据。

### 4.4 验证 volatile-lru 在无 TTL key 存在时的行为

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy volatile-lru
redis-cli -h 127.0.0.1 -p 6380 SET permanent_key no_ttl
redis-cli -h 127.0.0.1 -p 6380 TTL permanent_key   # -1 表示永久
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
```

**预期观察**：`TTL` 返回 **-1**。
**证明结论**：`-1` = 存在但无 TTL，`-2` = key 不存在。**`volatile-*` 策略只淘汰带 TTL 的 key**，这个永久 key 永远不会被 volatile-lru 淘汰——写多了会导致内存爆掉且无法淘汰。

### 4.5 验证 LFU 计数与 OBJECT FREQ 的策略依赖

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lfu
redis-cli -h 127.0.0.1 -p 6380 SET lfu_demo v
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lfu_demo    # 初始值 5 (LFU_INIT_VAL)
for i in $(seq 1 200); do redis-cli -h 127.0.0.1 -p 6380 GET lfu_demo > /dev/null; done
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lfu_demo    # 变大（概率性递增）
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -h 127.0.0.1 -p 6380 OBJECT FREQ lfu_demo    # 报错
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
```

**预期观察**：LFU 策略下 `OBJECT FREQ` 返回数字，访问足够多次后会变大；切到 allkeys-lru 后返回 `ERR An LFU maxmemory policy is not selected, access frequency not tracked...`。
**证明结论**：
1. 子命令名是 **`FREQ`** 不是 `FREQUENCY`（`OBJECT HELP` 实测只有 ENCODING / FREQ / IDLETIME / REFCOUNT / HELP）。
2. **必须** LFU 策略才能查访问频率——这正是 `redis-cli --hotkeys` 只能在 LFU 下工作的原因。
3. **计数是概率性递增的**：LFU 用对数缩放，counter 从 5 开始时单次访问的递增概率只有 `1/(old*lfu-log-factor+1) = 1/51 ≈ 2%`（`lfu-log-factor` 默认 10）。**所以"GET 两次就看到数字变大"是错的**——要访问上百次才看得出变化，这也是 LFU 抗突发的机制来源。
4. **对不存在的 key**，`OBJECT FREQ` 返回 nil（空行），**不会**报 "An LFU maxmemory policy is not selected"——那个 LFU 错误只对**已存在**的 key 出现。（实测：本环境 `allkeys-lru` 下 `OBJECT FREQ nosuchkey` 返回空行。）

### 4.6 验证大 key 的内存占用与 UNLINK 的非阻塞

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL bigdemo
redis-cli -h 127.0.0.1 -p 6380 EVAL "for i=1,200000 do redis.call('HSET','bigdemo','f'..i,string.rep('v',100)) end return redis.call('HLEN','bigdemo')" 0
redis-cli -h 127.0.0.1 -p 6380 HLEN bigdemo                 # 200000
redis-cli -h 127.0.0.1 -p 6380 MEMORY USAGE bigdemo        # 约 33MB
redis-cli -h 127.0.0.1 -p 6380 OBJECT ENCODING bigdemo     # hashtable
redis-cli -h 127.0.0.1 -p 6380 UNLINK bigdemo              # 立即返回
redis-cli -h 127.0.0.1 -p 6380 EXISTS bigdemo              # 0
```

**预期观察**：20 万字段的 hash 占约 **33MB**；`UNLINK` 瞬间返回，`EXISTS` 立即为 0。
**证明结论**：单个 hash 的 20 万字段就是典型 BigKey——**它一个人吃掉了 33MB**，换算成生产环境就是几万倍的规模；`UNLINK` 把内存释放挪到后台线程，主线程只做 O(1) 的摘除。

### 4.7 观察内存碎片指标

```bash
redis-cli -h 127.0.0.1 -p 6380 INFO memory | grep -E 'used_memory_human|used_memory_rss_human|mem_fragmentation_ratio|mem_fragmentation_bytes|allocator_frag_ratio|used_memory_peak_human'
```

**预期观察**：`mem_fragmentation_ratio` 通常在 1.0 附近；`used_memory_peak_human` 明显大于当前值（因为刚才造过 33MB 的 key 又删了）。
**证明结论**：ratio ≈ 1.0 说明分配器健康；**峰值远大于当前值**说明"内存用完又释放"了——生产上要监控峰值，峰值超限同样会 OOM。

### 4.8 清理

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL ex_demo lfu_demo bigdemo permanent_key
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory 128mb
redis-cli -h 127.0.0.1 -p 6380 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -h 127.0.0.1 -p 6380 FLUSHALL
```
> ⚠️ 收尾要点：① `CONFIG SET` 的 `maxmemory` / `maxmemory-policy` **必须改回基线**（128mb / allkeys-lru）；② `FLUSHALL` 会清掉共享实例上的其它练习残留，**日常用 `DEL` 精确删自己的 key** 即可。

## 5. 面试追问链

**Q: Redis 的 key 过期了，内存会立刻释放吗？**
A: **不会立刻**。Redis 内部时间戳精确到毫秒，`GET` 一个已过期的 key 会返回 nil（逻辑上不可见），但它的**物理内存要等 `activeExpireCycle` 采样扫到它才释放**（默认每秒 10 次，每次随机采样 20 个带 TTL 的 key）。如果这个 key 再也没人访问且一直没被采样到，内存会滞留——这是"删除大量 key 后 RSS 不降"的原因之一。解法是 `UNLINK` 或开 `lazyfree-lazy-expire yes`。

**Q: 为什么 Redis 用"惰性删除 + 周期删除"两条腿？能不能只用一个？**
A: 只用惰性：内存不回收，冷数据堆积把 Redis 撑爆。**只读不访问的 key 永远不会触发惰性删除**。只用周期：每秒要遍历全部带 TTL 的 key（百万级）才能找到那几十个过期的，CPU 全浪费在遍历上，而且扫描成本随 key 数线性增长。组合后：惰性保证"读到的一定是干净数据"（正确性），周期保证"内存最终一定回收"（资源性），采样保证"成本是常数"（可行性）。

**Q: 周期删除为什么是采样 20 个，而不是全量扫描？**
A: ① **成本与 key 总量解耦**：采样成本恒定为 O(20)，key 千万级也不增加成本；全量扫描成本 O(n)。② **过期 key 总是少数**：正常业务下同时过期的 key 是少数，采样 20 个里有 1~2 个过期就能代表整体情况。③ **自适应加速**：Redis 统计本轮过期比例，超过 25% 就继续下一轮（说明 TTL 集中到期，需要加快），否则停止（说明过期稀疏，继续扫是浪费）。实测中 `expired_stale_perc` 这个指标就是过期比例。

**Q: 精确 LRU 明明能做得更准，Redis 为什么用近似算法？**
A: 三个成本：① **内存**：精确 LRU 要给每个对象加两个指针（prev/next），几百万对象就是几十 MB，而 Redis 的每个 `robj` 才 16 字节；② **CPU**：每次读写都要把对象移到链表头部，这意味着**每次访问都要写共享内存**，在多核下链表头是竞争热点，会明显增加延迟抖动；③ **指针追逐**：链表跳转是缓存不友好的，损害命中率。近似 LRU 只在**淘汰时**才随机采样几个 key 比一比（O(5)），**读路径零开销**。Redis 官方实测：采样 5 个的准确度已达到精确 LRU 的 92% 以上。这个取舍的本质是：**淘汰算法只在内存耗尽时才起作用，用 8% 的不精确换 100% 的读性能，是压倒性划算的**。

**Q: LFU 和 LRU 有什么区别？什么场景用 LFU？**
A: LRU 是**短期视角**（看最后访问时间），LFU 是**长期视角**（看累计访问次数）。关键差异场景是**扫描型读**：比如一个爬虫遍历全库，LRU 下所有 key 都被"访问"过，热点 key 被挤出缓存（缓存污染）；LFU 下热点 key 因为历史访问次数高而被保住。Redis 的 LFU 做了两件事让 8 位计数器够用：① **对数缩放**（`lfu-log-factor`，默认 10），把百万级计数映射到 0~255；② **时间衰减**（`lfu-decay-time`，默认 1 分钟），超过衰减期未访问则 counter 按比例递减，让"过气热点"能降下来。代价是 LFU 需要在**每次访问时更新计数**，比 LRU 多一次写——但更新的是对象头部的计数器字段（对象自己独占的内存），无共享竞争。

**Q: `volatile-lru` 和 `allkeys-lru` 到底选哪个？**
A: 取决于"**哪些 key 可以丢**"。allkeys-lru 保证"内存一定压得住"，代价是可能淘汰不可丢的数据；volatile-lru 只淘汰带 TTL 的 key，保住了永久数据，但**如果带 TTL 的 key 不够淘汰，写入会直接 OOM 报错**。所以：纯缓存（全部有 TTL）→ volatile-lru 或 allkeys-lru 都行；混有永久数据且要求不丢 → noeviction 更诚实。**生产上最常见的错误是"用 allkeys-lru + 混入不可丢的数据"，结果某天缓存把订单数据淘汰了。**

**Q: `OBJECT FREQUENCY` 怎么用？为什么我报错？**
A: 两个原因：① **子命令名是 `OBJECT FREQ`**（Redis 7.4 的 `OBJECT HELP` 里列的就是 `FREQ`），写 `FREQUENCY` 会报 `ERR unknown subcommand 'FREQUENCY'`（本机实测）；② **必须配置 LFU 策略**，否则对**已存在的 key** 报 `ERR An LFU maxmemory policy is not selected, access frequency not tracked...`。因为频率计数器只在 LFU 策略下才维护。这也解释了 `redis-cli --hotkeys` 为什么在默认的 allkeys-lru 下直接失败——要先 `CONFIG SET maxmemory-policy allkeys-lfu`。
> **补充两个容易踩的细节**：① **key 不存在时返回 nil，不会报 LFU 错误**（实测 `allkeys-lru` 下 `OBJECT FREQ nosuchkey` 返回空行）——所以"用不存在的 key 测试"是测不出那个报错的；② **计数是概率性递增**，`lfu-log-factor=10` 时单次访问只约 2% 概率 +1，**别指望 GET 两次数字就变**。

**Q: maxmemory 应该设成物理内存的 60% 还是 80%？依据是什么？**
A: 依据是 **fork 的 COW 开销**。BGSAVE / BGREWRITEAOF / 全量同步都要 fork 子进程，fork 后的写入会触发写时复制，最坏情况下**内存翻倍**。所以必须留出余量给 COW。另一个常被忽略的因素是 **RSS vs used_memory 的差异**：`maxmemory` 约束的是 `used_memory`（分配器申请的），但操作系统 OOM Killer 看的是 **RSS**。碎片化 + COW 副本会让 RSS 远超 maxmemory。公式：开启持久化且定期 fork → ≤ 50%；纯缓存无 fork → ≤ 60%~70%；再留出 output buffer 和复制缓冲的空间。

**Q: 内存碎片率多少算异常？< 1 又是怎么回事？**
A: 正常范围 1.0~1.5。**> 1.5** 说明 RSS 明显大于 used_memory，要么是分配器外部碎片（大量不同 size class 交替申请释放），要么是 COW 副本还没回收；解法是 `activedefrag yes` 或重启。**< 1** 意味着 RSS **小于** used_memory，通常不是坏事——数据被逻辑删除了但 jemalloc 还缓存着没还给 OS，或者 fork 刚结束。这种情况下**实际能写入的内存比 maxmemory 少**，需要留意 `used_memory_peak_human` 而不是只看当前值。

**Q: 什么是 BigKey？危害是什么？怎么治理？**
A: 业界定义：集合类元素数 > 5000（或 > 10000），单 value > 10KB（或 > 100KB），集合总内存 > 10MB。危害：① **阻塞主线程**（Redis 命令执行单线程，一个 HGETALL 大 hash 能让整个实例 P99 从 1ms 变 1s）；② **打满网络带宽**；③ **DEL 同步释放导致毛刺**；④ **fork/COW 放大**；⑤ **集群迁移困难**；⑥ **占用内存挤压其他业务**。治理：拆分（治本，从 key 设计上避免）、UNLINK（异步释放）、渐进式删除（LTRIM/HDEL/ZREMRANGEBYRANK 分批）、`lazyfree-lazy-user-del yes`、以及用 `redis-cli --bigkeys`/`--memkeys` 巡检。

**Q: DEL 一个 10MB 的 string 会阻塞多久？为什么 UNLINK 更好？**
A: `DEL` 在主线程**同步**释放内存，10MB 的对象涉及上万个内存块逐个 free（jemalloc 的 free 不是 O(1)，还要处理 size class 合并、arena 锁），量级是**几百毫秒**，期间 Redis 不处理任何命令（可用 `SLOWLOG GET` 抓这条 `DEL` 来量化）。`UNLINK`（Redis 4.0+）只做 O(1) 的"从字典摘除"，把实际释放交给 **bio 后台线程**（`lazyfree` 机制）。要注意：`UNLINK` 后 `EXISTS` 立即返回 0（逻辑上已删除），但**物理内存释放是异步的**，短时间内 `used_memory` 不会立刻下降。
> **延伸**：想让 `DEL` 也异步，就开 `lazyfree-lazy-user-del yes`——**它在 7.4 的内建默认是 `no`**（本环境实测也是 `no`），必须显式 `CONFIG SET` 才有效果。

**Q: 过期事件通知能用来做订单超时处理吗？**
A: **不能依赖它**。过期通知是"尽力而为"的：通知产生时如果没订阅者、或者订阅者连接断开，事件**永久丢失**，Redis 不做重放也不做补偿。如果订单超时必须触发后续动作，正确做法是：① 用 **ZSet** 存 score=到期时间，主动 `ZRANGEBYSCORE` 轮询捞取；② 或者用 **Redis Stream + 消费者组**，靠消费者的 pending 机制保证不丢；③ 或者用可靠的 MQ。过期通知只适合"少丢一点也无所谓"的场景（比如清理统计）。

## 6. 推导 / 手写题

### 题目 1：机器 16GB，Redis 要承载缓存数据，设计 maxmemory 并说明依据

**考察点**：maxmemory 的综合约束推理。

**解题思路**：
1. **列出所有内存占用方**：
   - 数据集本身：`used_memory_dataset`。
   - COW 副本：fork 瞬间最坏 1 倍数据集（BGSAVE/BGREWRITEAOF/全量同步）。
   - AOF 缓冲 + 复制缓冲 + client output buffer。
   - 分配器碎片：经验 10%~30%。
   - 系统与其他进程：数据库/应用/JVM 也要留。
2. **估算**：假设缓存数据 6GB。
   - 数据集 6GB + COW 最坏 6GB = 12GB。
   - 碎片 20% → 约 7.2GB 实际分配。
   - 合计最坏 ~19GB > 16GB → **有 OOM 风险**。
3. **调整**：把数据集压到 4GB。
   - 4 + 4(COW) = 8GB + 20% 碎片 ≈ 9.6GB。
   - 加上 Redis 自身开销和系统保留 2GB → 约 11.6GB / 16GB ≈ 72%。
4. **结论**：`maxmemory` 设为 **4GB**（约物理内存 25%~30%），并开启 `activedefrag yes` 控制碎片。
5. **补充**：如果 BGSAVE 时间点可控（用外部 cron 在低峰期），COW 的"最坏 1 倍"是瞬时的，可以适度放宽到 40%。但要接受"最坏时刻可能 OOM"的风险。

**追问**：COW 翻倍是必然的吗？——不是。只在 fork 之后**修改了被共享的内存页**时才会复制那一页。读多写少的缓存场景，COW 增量很小；写密集场景接近翻倍。所以 COW 峰值与**写入速率**正相关。

### 题目 2：设计一个"秒杀库存扣减"服务，要求库存不能超卖、不能丢单，且 Redis 内存不能无限增长。给出 key 设计、TTL 与淘汰策略。

**考察点**：TTL + 淘汰策略 + 大 key + 原子性的综合设计。

**解题思路**：
1. **库存 key**：`stock:{skuId}`，用 `DECR` 原子扣减。用 String 存整数（`int` 编码，8 字节，极其省内存）。
2. **TTL**：库存是"活动期间有效"，但**不能给库存设 TTL**——库存过期消失会导致超卖。正确做法：库存 key **永久保存**（无 TTL），由业务在活动结束时主动清理。
   - 若必须设 TTL，要保证 TTL **远大于活动时长**，且用 `volatile-lru` 时它属于"可能被淘汰"的类别——所以更稳妥的是 `noeviction` 或独立实例。
3. **订单 key**：`order:{orderId}`（String，JSON），TTL = 订单保留期（如 7 天）。订单是**不可丢**数据 → 淘汰策略上要慎重：
   - 若 Redis 同时存缓存和订单 → **不建议混用**，用 `noeviction` 让超限显式报错，订单落 MySQL，Redis 只是加速层。
4. **用户参与记录（防重复下单）**：`seckill:{activityId}:{userId}`，SET 编码，`SET NX` 抢占，TTL = 活动时长。TTL 保证活动结束自动清理，**这是 TTL 最典型的正确用法**：数据生命周期明确、过期即无意义。
5. **大 key 规避**：
   - 不要把"所有参与用户"塞进一个 Set（百万级 = BigKey）。改为 `seckill:{activityId}:{bucket}` 分片，bucket = userId % 100。
   - 订单列表用 ZSet（score=下单时间）而非 List/ZSet 全量。
6. **内存控制**：活动开始前预估参与人数 → 决定是否扩容实例或分库。
7. **一致性**：Redis 扣减成功 → 异步写单到 MySQL → 用 MQ 保证最终落库；或用 Lua 脚本把"查库存+扣减+写预扣单"原子化。

**追问**：为什么不用分布式锁串行化扣减？——锁会让秒杀请求排队，QPS 崩掉；用 `DECR` 的原子性（单线程 + 原子命令）天然无锁。`DECR` 返回负数说明超卖，Redis 直接拦住。

### 题目 3（拔高）：手写一个基于 Redis 的近似 LRU 淘汰器，并说明它与 Redis 真实实现的差异

**考察点**：理解采样淘汰与真实 LRU 的区别。

**解题思路**：
1. **数据模型**：每个 key 记录 `access_time`（最后访问时间戳）。用 Redis 自己的 `OBJECT IDLETIME` 就能拿到。
2. **淘汰算法（Redis 近似版）**：
```
function evict(keys, maxmemory):
    samples = randomSample(keys, maxmemory_samples)   # 默认 5
    victim = argmin(samples, key => idleTime(key))     # 选最久未访问的
    delete(victim)
```
3. **与真实 LRU 的差异**：
   - 真实 LRU：维护全局有序链表，**淘汰的一定是全局最久未访问的**。
   - 近似版：只从 5 个随机样本里选最差的。**如果全局最差的 key 恰好没被采样到，它就不会被淘汰**——这就是"近似"的误差来源。
   - 误差量级：Redis 官方实验表明 5 个样本可达 92% 准确率（即约 8% 的淘汰决策不是全局最优）。
4. **精确版实现（如果自己写）**：
   - 用 **ZSet** 维护 `key → last_access_time`，淘汰时 `ZRANGE keyset 0 0` 取最小值。
   - 代价：**每次访问都要 ZADD 更新分值**，即每次读操作都有一次写 + 一次网络往返，且 ZSet 本身有内存开销。→ 这正是 Redis 不这么做的原因。
5. **折中方案（生产可用）**：Caffeine / Guava 的 **W-TinyLFU** 算法——用 TinyLFU 的频率计数做准入（Admission）判断 + LRU 做淘汰，并配合 **TinyLFU 的 Count-Min Sketch** 降低频率计数的内存成本（用几个 hash 函数把大量 key 的计数压缩到一个小数组里）。
   - 准入机制是 W-TinyLFU 的精髓：新 key 需要**在候选窗口里的频率 ≥ victim 的频率**才能进入主缓存，这能**防止一次全量扫描把缓存冲刷**（scan resistance）。
6. **总结答案**：Redis 选择"零维护成本的近似 LRU"，因为**淘汰只发生在内存耗尽时**（低频），而缓存读是高频路径；把维护成本压到读路径为零，是正确的优先级排序。

**追问**：怎么发现"淘汰不准"？——监控 `evicted_keys` 与实际命中率。如果淘汰量正常但命中率持续下降，可能是近似误差，也可能是访问模式变化（热点转移）——用 LFU 策略做对比实验。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 过期精度 | "Redis TTL 精确到秒" | 内部**毫秒**；`TTL` 返回秒且**向下取整**，`PTTL` 返回毫秒 | |
| 过期后内存 | "key 过期内存立刻释放" | 逻辑上不可见（读即 nil），**物理释放靠 activeExpireCycle 采样**，可能滞后 | |
| 删除时机 | "过期 key 由专门的线程删除" | **没有专门的过期线程**；惰性删除在命令路径上，周期删除在 serverCron 里跑 | |
| 周期删除 | "每秒全量扫描删除过期 key" | **采样 20 个**，成本与 key 总量无关；过期比例 >25% 才加速 | |
| 过期通知 | "过期事件通知可靠" | **尽力而为，永久丢失**，不可用于关键业务触发 | |
| 淘汰策略数 | "Redis 有 6 种淘汰策略" | 是 **8 种**：`noeviction`(1) + `volatile-*`(4：lru/lfu/random/ttl) + `allkeys-*`(3：lru/lfu/random) | |
| volatile-lru | "volatile-lru 内存满了就淘汰 TTL 最短的" | 只淘汰**带 TTL** 的 key；不够淘汰时**直接 OOM 报错** | |
| LRU 精确性 | "Redis 维护 LRU 链表" | 用 **LRU 时钟字段 + 随机采样 5 个**（`maxmemory-samples`）近似，**读路径零维护** | |
| LFU 实现 | "LFU 就是访问次数 +1" | 8 位计数器 + **对数缩放**（`lfu-log-factor`）+ **时间衰减**（`lfu-decay-time`） | |
| LFU 优势 | "LFU 比 LRU 好" | LFU 胜在**抗扫描污染**；LRU 胜在**简单**。扫描型读用 LFU，突发热点用 LRU 未必吃亏 | |
| `OBJECT FREQUENCY` | "用 OBJECT FREQUENCY 查频率" | 子命令是 **`OBJECT FREQ`**（无 `FREQUENCY`）；且**必须 LFU 策略**（对已存在的 key）才返回频率，否则报错；**key 不存在时返回 nil 不报错** | |
| lazyfree 默认值 | "Redis 7.x 默认就开了 lazyfree，DEL 不阻塞了" | **7.x 内建默认五项全是 `no`**（本环境实测也是 `no`）→ 不显式开，`DEL` 大 key 照样阻塞主线程；`UNLINK` 才是无条件异步 | |
| maxmemory 上限 | "maxmemory 设成物理内存的 90%" | 要留 **COW 翻倍**的余量（+ output buffer + 复制缓冲 + 碎片），一般 50%~60% | |
| 碎片率 | "碎片率必须大于 1" | **< 1 也正常**（数据删了但 jemalloc 没还给 OS），真正要管的是 RSS 与峰值 | |
| BigKey 定义 | "BigKey 就是 value 超过 1MB" | 集合类**元素数 > 5000** 或单值 > 10KB 或集合内存 > 10MB 都算 | |
| DEL 阻塞 | "DEL 不会阻塞" | 大 key 的 `DEL` **同步释放**会阻塞主线程数百 ms；用 `UNLINK` 或渐进式删除 | |
| 过期与淘汰 | "过期删除和内存淘汰是一回事" | 两个独立机制：过期由 **TTL** 驱动，淘汰由 **maxmemory 水位**驱动 | |
