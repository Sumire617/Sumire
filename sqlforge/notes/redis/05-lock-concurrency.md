# Redis 分布式锁与并发控制

> 一句话本质：Redis 锁的本质是"**在单线程执行流上用一条命令原子地完成加锁语义**"，它能保证**互斥**，但保证不了**不重复执行**（崩溃时锁会过期、业务却还在跑），所以生产必须配上 **fencing token**（栅栏令牌）这一层的"下游拒绝旧写入"机制。

## 1. 是什么

要解决的问题：多实例部署时，同一份业务逻辑被并发执行，导致超卖、重复扣款、重复下单。

**Redis 锁的能力边界**（面试的立身之本）：

| 能力 | Redis 锁能否保证 | 说明 |
|---|---|---|
| 互斥进入 | ✅ 能 | `SET NX` 原子性 |
| 锁自动释放 | ✅ 能 | TTL 过期 |
| 死锁避免 | ✅ 能 | TTL 兜底 |
| **业务执行完毕后才释放** | ⚠️ 需续期 | 业务耗时 > TTL 就会提前释放（需看门狗） |
| **不重复执行** | ❌ **不能** | 持锁者崩溃后锁会过期，其他实例进入 → 同一业务被执行两次 |
| **跨资源互斥**（Redis 锁 + DB 写） | ❌ 不能 | 锁释放后到 DB 提交前的窗口 |
| **强一致** | ❌ 不能 | Redis 主从异步复制，故障切换可能丢锁 |

## 2. 为什么这么设计（不这样会出什么问题）

### 2.1 Redis 单线程模型与 IO 多路复用

**"Redis 单线程"是精确但常被误解的说法**。Redis 7.x 的实际模型：

```
                    ┌──────────────── 主线程（唯一执行命令的线程）─────────────┐
   客户端连接 ─────→ │  事件循环：aeMainLoop                                    │
   (epoll/kqueue)   │    ├─ 读事件 → 从 socket 读入命令 → 解析 → 入队           │
                    │    ├─ 写事件 → 把待发数据写回 socket                      │
                    │    └─ beforeSleep → 处理「可读事件」                       │
                    │         ├─ processInputBuffer  → 解析并【执行命令】        │
                    │         ├─ handleClientsWithPendingWrites                │
                    │         └─ activeExpireCycle / 慢日志 / 内存淘汰          │
                    └─────────────────────────────────────────────────────────┘
                                      │
                    ┌─────────────────┴─────────────────┐
                    ▼                                   ▼
        ┌───────────────────────┐        ┌──────────────────────────┐
        │ I/O 线程（Redis 6+）    │        │ 后台线程（bio）           │
        │ 只负责 socket 读写      │        │ 异步大 key 释放 (UNLINK)  │
        │ 不执行命令              │        │ AOF fsync                │
        └───────────────────────┘        │ RDB BGSAVE               │
                                         └──────────────────────────┘
```

**关键点**：
- **命令执行是单线程的** → 天然互斥，不需要给数据结构加锁（除了 Redis 内部少数原子操作用的自旋锁）。
- **I/O 多路复用**（Linux 上是 epoll）→ 一个线程就能管理成千上万个连接，**不需要线程池**。这是 Redis 高性能的基础：避免了"一个连接一个线程"的上下文切换成本。
- **Redis 6+ 的 I/O 线程**只负责 socket 读写，命令执行仍回到主线程。**Redis 7 的 `io-threads` 可以配置多个**（默认 1，即不启用额外 I/O 线程）。
- **Redis 8 引入了真正的多线程命令执行**（可选，7.x 没有）。

**为什么命令执行不能是多线程？**
1. 几乎所有操作都是**内存操作**，CPU 密集型，多核收益有限（瓶颈在内存带宽而非 CPU）。
2. 多线程会引入**锁竞争和上下文切换**，复杂度爆炸。
3. Redis 的价值主张是**单点极低延迟**——多线程反而会引入毛刺。

**这与分布式锁的关系**：正因为命令执行是**原子的单线程流**，`SET key val NX PX ttl` 这一条命令要么完整执行要么完全不执行，**中间不可能被插入其他命令**。这就是 Redis 锁的原子性基础。**如果 Redis 是多线程的，`SETNX` + `EXPIRE` 两条命令之间就可能被插入别的线程的 `SET`**，锁的正确性就崩了。

### 2.2 SETNX + EXPIRE 的两个缺陷

**最经典的错误写法**：
```bash
SETNX lock_key random_value
EXPIRE lock_key 30
```

**缺陷 1：两条命令之间存在竞态窗口**
```
时刻 T1: 客户端A 执行 SETNX lock_key → 1（加锁成功）
时刻 T2: 客户端A 还没来得及执行 EXPIRE（网络延迟、进程被 kill、客户端崩溃）
时刻 T3: 客户端B 执行 SETNX lock_key → 0（锁还在，失败）—— 还好
```
真正的问题是：
```
时刻 T1: 客户端A 执行 SETNX lock_key → 1
时刻 T2: 客户端A 崩溃/被 kill（EXPIRE 从未执行）
结果：lock_key 永久存在 → 死锁，所有人再也拿不到锁
```

**缺陷 2：EXPIRE 失败没有补偿**
即使 EXPIRE 执行的瞬间网络抖动失败，锁就变成永久的。

**实测验证**（本环境实测）：
```bash
redis-cli -h 127.0.0.1 -p 6380 DEL mylock
redis-cli -h 127.0.0.1 -p 6380 SETNX mylock token1    # 1
redis-cli -h 127.0.0.1 -p 6380 TTL mylock              # -1  ← 永久锁，无过期时间！
```

**正确写法**：`SET key value NX PX milliseconds`（一条命令，Redis 内部原子完成）。

### 2.3 为什么解锁也要校验 value

**危险写法**：
```bash
redis-cli -h 127.0.0.1 -p 6380 DEL lock_key   # 直接删
```
**问题**：客户端 A 的锁**因为业务超时/GC 停顿而提前过期**，客户端 B 拿到了锁。此时客户端 A 执行完业务后跑过来 `DEL lock_key` → **把 B 的锁删了** → 第三个客户端 C 又能进来 → **两个客户端同时在临界区**。

**正确写法**：释放前先校验锁的持有者。
```lua
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
```
其中 `ARGV[1]` 是**每个客户端唯一的随机值（token）**。

**为什么必须用 Lua**：判断和删除是两步，中间可能被插入其他客户端的操作，必须原子执行。Redis 执行 Lua 脚本期间**不会执行其他命令**，天然原子。

**为什么 token 要唯一**：如果所有客户端都用固定值（如 "1"），客户端 A 就能删掉 B 的锁。唯一 token 保证了**只有锁的真正持有者能释放它**。

### 2.4 Redlock 算法与争议

**Redlock 算法**（Antirez 提出，Redis 官方推荐过）：

```
1. 记录当前时间 T_start
2. 依次向 N 个独立的 Redis 实例（官方建议 N=5）发送 SET resource_name random_value NX PX 30000
3. 计算从发送到收到回复的总耗时 T_elapsed
4. 如果在 N 个实例中成功获得锁的实例数 >= N/2+1，且 T_elapsed < 锁的有效时间（30s - 300ms - 请求往返时间）
   → 加锁成功，有效期从 T_start + T_elapsed 开始算
5. 否则 → 加锁失败，释放已获得的锁（逐个 DEL，带 token 校验）
```

**关键设计**：
- 用**多个独立的 Redis 实例**（不是主从，因为主从切换会丢锁）。
- 有效时间**从开始时刻算起**，而不是从最后一个 SET 返回算起——因为最后一次网络往返本身消耗了时间。
- 要留出**时钟漂移余量**：官方文档只说"减去一点点时间（几毫秒量级）来补偿进程间的时钟漂移"，具体数值由实现决定（常见做法是留一个显式余量，如 300ms）。

**Redlock 的争议（面试高分点）**：

Martin Kleppmann 的三点批评：
1. **GC 停顿 / 进程暂停可以破坏锁**：客户端拿到锁后发生 STW GC 停顿或进程被挂起，**锁在 Redis 里自然过期了**，但客户端不知道，还以为自己持有锁 → 继续执行业务 → 与新持有者并发。
2. **时钟漂移**：Redlock 依赖各节点的时钟大致同步。极端情况下（时钟跳变），可能出现两个客户端都认为自己持有锁。
3. **延迟不是恒定的**：算法假设"在有效期内完成业务"，但网络延迟可能超过预期。

**Martin 的替代方案：fencing token**（见 2.6）——**不依赖锁的正确性，而是让下游拒绝"过期的"写入**。

**后续发展（必须知道，说准很重要）**：
- **Redis 官网至今仍保留 Redlock 的完整描述**（"Distributed Locks with Redis" 页面现在仍然在讲 N=5 独立实例、quorum、有效期从开始时刻算，并列出 redlock-rb / Redisson / redsync 等实现）。**所以"官方已经删掉 / 不再推荐 Redlock"这个说法是不准确的**——面试时说这句很容易被追问打脸。
- 官方页面**新增了 "Disclaimer about consistency"（一致性免责声明）段落**，这才是现在真正要背的重点：
  1. **"You should implement fencing tokens."**——官方明确要求实现 fencing token，并特别指出这对"进程执行时间可能很长"的场景尤其重要；同时说"延长锁的寿命（lock extension）"是替代方案，但**不要假设只要进程活着锁就一直在**。
  2. **"Redis is not using monotonic clock for TTL expiration mechanism."**——Redis 的 TTL 过期基于**墙钟**，因此**墙钟跳变可能导致同一个锁被两个进程同时拿到**（NTP 校正、虚拟机迁移动荡都可能是诱因）。
  3. 官方在这一段直接指向 Martin Kleppmann 的分析文章与 Antirez 的公开回应。
- Martin Kleppmann 后来与 Antirez 有过著名的公开辩论。
- **Kleppmann 的 fencing token 方案在多数场景下被认为比 Redlock 更可靠**，因为它把正确性从"锁服务"转移到了"数据存储"——**存储端做校验，即使锁完全失效也不会写坏数据**。

**面试怎么答**：不要只背 Redlock 步骤，要能说出"Redlock 的问题是**客户端停顿导致锁已过期但自己不知道**"，并给出 fencing token 的解法；再补一句"**Redis 官方文档自己就把 fencing token 列成必做项，并明确承认 TTL 依赖墙钟**"——这比"官方已经不推荐 Redlock 了"更准确、也更难被反驳。

> **版本提醒**：Redis **8.4** 新增了原生命令 **`DELEX key IFEQ <value>`**（把"带值校验删除"做进服务端，替代那段 Lua 脚本）。**Redis 7.4 没有 `DELEX`**（本机实测 `COMMAND INFO DELEX` 返回空），所以本实验环境只能用 Lua 脚本释放锁。

### 2.5 看门狗续期（Redisson）

**问题**：业务执行时间不可预估（可能读文件、调外部接口）。设 TTL=30s，业务跑了 45s → 锁在 30s 时过期 → 其他实例进入 → **两个实例同时写**。

**Redisson 的看门狗（Watchdog）机制**：
```
1. 加锁时若不指定 leaseTime，默认 leaseTime = 30s
2. Redisson 启动一个**定时任务**，每 10s（= leaseTime/3）检查一次
3. 如果客户端还持有锁且未主动释放 → 执行 SET lock_key token PX 30000 续期
4. 释放锁或客户端断开 → 停止续期 → 锁自然过期
```
**为什么是 leaseTime/3 而不是 leaseTime/2 或 leaseTime**：留出足够的余量应对**续期任务本身的延迟和抖动**。如果按 1/2 续期，一旦有一次续期延迟（网络抖动、GC），锁就过期了；1/3 给了两次重试机会。

**看门狗的前提**：客户端进程**存活**。如果进程被 kill -9，看门狗也停了 → 锁会自然过期 → 其他实例进入 → 重复执行问题依然存在（这正是需要 fencing token 的原因）。

**可重入锁（Reentrant Lock）**：同一个线程可以多次获取同一把锁，用 **Hash 存储 {线程ID: 重入次数}**：
```
HSET lock_key threadId count
```
每次加锁 `HINCRBY lock_key threadId 1`，释放时 `HINCRBY lock_key threadId -1`，减到 0 时删除 key。释放时还要校验**当前线程 ID** 是否等于持有者。

**公平锁（Fair Lock）**：普通锁是**非公平**的——多个等待者竞争，谁先 SET NX 成功谁拿到，**不保证 FIFO**。Redisson 的公平锁用 **ZSet** 实现排队：
```
ZSET lock_key:  score = 递增的请求时间戳, member = 请求ID
```
每个请求先 `ZADD` 拿到自己的排队位置，然后检查自己是不是 **ZSet 中 score 最小的**（即队首），是则加锁；否则等待。用 `ZPOPMIN`/`ZRANGE` 实现"先来先服务"。

**公平锁的代价**：每次加锁/解锁都要多次 ZSet 操作，**性能明显低于非公平锁**。Redis 的单线程 + 极快的命令执行已经让"非公平"的竞争窗口极小（通常几微秒），所以**绝大多数场景用非公平锁就够了**。

### 2.6 Fencing Token：为什么必须有它

**核心问题场景**：
```
时刻 T0: 客户端A SET lock tokenA NX PX 30000 → 成功
时刻 T1: 客户端A 拿到 token = 101
时刻 T2: 客户端A 发生 STW GC 停顿 60 秒（业务代码完全没跑）
时刻 T3: 锁在 T0+30s 自然过期
时刻 T4: 客户端B SET lock tokenB NX PX 30000 → 成功，拿到 token = 102
时刻 T5: 客户端A 停顿结束，继续执行业务，**写入数据库**（token=101 的旧操作）
时刻 T6: 客户端B 也在写（token=102）
结果：A 和 B 都写了 → **不变量被破坏**（比如余额扣了两次）
```

**Redlock 无法解决这个问题**：因为锁在 Redis 端确实过期了，Redlock 的所有节点都会认为锁已释放。问题出在**客户端不知道自己的锁过期了**。

**Fencing Token 的解法**：
1. 每次成功加锁，从一个**单调递增的序列**（如 `INCR lock_seq`）中获取一个 token。
2. 客户端携带 token 去执行写操作。
3. **下游存储（数据库）拒绝 token 小于已见最大 token 的写入**。

```
时刻 T4: 客户端B 拿 token=102，写 DB，DB 记录 fence=102
时刻 T5: 客户端A 拿 token=101 写 DB → DB 发现 101 < 102 → 拒绝（A 的写入被丢弃）
```

**数据库侧实现**：
```sql
-- 表里维护一个 fence 列
UPDATE account SET balance = balance - 100, fence = 101
WHERE id = 1 AND fence < 101;
```
影响行数为 0 就说明**token 过期，写入被拒绝**。

**为什么 fencing token 必须单调递增且由统一来源分配**：如果是各节点各自生成，会出现两个客户端拿到相同的 token → 校验失效。

**生成 token 的几种方式**：
| 方式 | 实现 | 优点 | 缺点 |
|---|---|---|---|
| `INCR` 计数器 | `INCR lock:seq` | 简单、单调、原子 | 计数器 key 需要持久化（重启会回退） |
| 时间戳（微秒） | `TIME` 命令 | 天然单调 | 依赖各节点时钟；需处理时钟回拨 |
| Redis Stream ID | `XADD` 返回的 ID | 单调递增、持久化 | 多一次 Stream 操作 |
| UUID + 版本号 | 业务侧维护 | 灵活 | 需要额外存储 |

**注意**：fencing token 要求**下游存储支持"拒绝旧写入"**。如果下游是 MySQL，就要加条件更新；如果是 Elasticsearch、对象存储，就得看它们是否支持类似机制。**这是 fencing token 最大的落地成本**，也是很多团队只做锁不做 token 的原因。

**其他替代方案**：
- **乐观锁（版本号/CAS）**：DB 侧 `UPDATE ... WHERE version = ?`，靠业务自己处理冲突。
- **唯一索引**：靠 DB 的唯一约束兜底（"如果插入重复则说明重复执行了"）。**这是最简单有效的兜底**，很多场景下比 fencing token 更容易落地。
- **幂等键**：见 2.7。

### 2.7 幂等与去重

**幂等的定义**：同一个请求执行 1 次和执行 N 次，对系统状态的影响相同。

**Redis 实现幂等的三种方式**：

**方式 1：SET NX + 唯一 token（最常用）**
```bash
SET idem:{requestId} {token} NX EX 3600
```
- 返回 OK → 第一次请求，执行业务，**最后把状态改成"已完成"**（或 DEL）。
- 返回 nil → 重复请求，直接返回上次的结果。

**关键设计**：**不要在加锁时就删 key**。正确流程：
```
1. SET idem:req1 token NX EX 3600  → OK
2. 执行业务
3. SET idem:req1 {result} XX EX 3600   （把结果写回去，状态=已完成）
   或 DEL idem:req1
```
如果在步骤 1 后立即删掉，请求方**超时重试**时会再次通过 NX 检查 → 重复执行。**必须先写结果再删除/标记完成**。

**方式 2：Lua 原子检查-执行**
```lua
-- 只有当 key 不存在时才执行命令，否则返回错误
if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.call('GET', KEYS[1])
else
  local r = redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])
  return r
end
```

**方式 3：请求结果缓存（返回上次结果）**
除了"拒绝重复"，更好的体验是"**返回上次的结果**"（幂等返回语义）：
```
1. SET idem:req1 {token} NX EX 3600 → OK (第一次)
2. 执行业务，拿到 result
3. SET idem:req1 {result} XX EX 3600  (覆盖为最终结果)
4. 重复请求 → SET NX 失败 → GET idem:req1 → 返回 result
```

**去重方案的对比**：

| 方案 | 存储 | 优点 | 缺点 |
|---|---|---|---|
| **DB 唯一索引** | DB | 最可靠、DB 层最终防线 | 需要 DDL；冲突时业务要处理 |
| **Redis SET NX** | Redis | 快、简单 | Redis 挂了则失效；需要设计状态机 |
| **Redis 令牌 + 业务状态机** | Redis + DB | 状态清晰 | 复杂 |
| **Bloom Filter（预判）** | Redis | 内存极小 | 有假阳性，会误杀合法请求 |

**工程建议**：**Redis 幂等做第一道防线（挡住大部分重复），DB 唯一索引做最后一道防线（保证正确性）**。单靠 Redis 不够，因为 Redis 可能故障/数据丢失。

### 2.8 基于 List / Stream 的队列语义

| 维度 | List (LPUSH + BRPOP) | Stream |
|---|---|---|
| **消费确认** | ❌ 无（BRPOP 即删除） | ✅ `XACK` |
| **消费者崩溃** | 消息丢失 | 消息进入 **PEL（Pending Entries List）**，可被 `XAUTOCLAIM` 转移 |
| **多消费者** | 竞争消费（谁 BRPOP 到归谁） | **消费组**（组内竞争，组间广播） |
| **消息回溯** | ❌ 已删除 | ✅ `XRANGE` 可重放历史 |
| **阻塞** | `BRPOP` 阻塞 | `XREADGROUP ... BLOCK` 阻塞 |
| **消费者数量限制** | 无 | `XGROUP CREATECONSUMER` 限制组内消费者数 |

**List 队列的问题**：
```
LPUSH q msg1
BRPOP q          ← 消息从 list 中被删除
（消费者拿到消息后崩溃）
结果：msg1 永久丢失
```

**Stream 消费组的核心命令**：
```bash
XADD mystream * field value        # 生产（* = 自动生成 ID）
XGROUP CREATE mystream g1 0 MKSTREAM   # 创建消费组，0 = 从头消费
XREADGROUP GROUP g1 consumer1 COUNT 10 STREAMS mystream >   # 消费（> = 只读新消息）
XPENDING mystream g1               # 查看未确认消息
XACK mystream g1 1796520222027-0   # 确认消费
XAUTOCLAIM mystream g1 consumer2 0 0   # 转移超时未确认的消息给 consumer2
XCLAIM mystream g1 consumer2 0 1796520222027-0  # 转移指定消息
```

> **Windows 客户端的 `*` 参数陷阱（实测踩坑）**：Windows 版 `redis-cli.exe`（msys2 构建）会把**单独成词的 `*`** 当作 shell glob 展开，导致 `XADD mystream * field value` 报 `ERR Invalid stream ID specified as stream command argument`。**解决办法**（按优先级）：
> 1. **用显式 ID**：`XADD mystream 1-1 field value`（实测正常）。
> 2. **走 stdin 管道**：`"XADD mystream * field value`n" | redis-cli -h 127.0.0.1 -p 6380`（实测正常返回自动生成的 ID）。
> 3. 容器内的 `redis:7.4-alpine` 客户端**没有这个问题**，标准 Linux/macOS 客户端也不受影响。
>
> 这是**客户端怪癖，不是服务端语义问题**——用裸 RESP 协议实测 `XADD key * f v` 服务端完全正常。

**关键机制**：
- `>` 只返回**从未交付过**的新消息（不会重复给同一消费者）。
- 消息交付后进入 **PEL**（Pending Entries List），记录"哪个消费者在什么时候收到的"。
- 消费者崩溃 → 消息**留在 PEL 里**，不会自动重投（这是 Stream 比 List 强的地方，但**需要业务主动用 XAUTOCLAIM 回收**）。
- `XAUTOCLAIM key group consumer min-idle-time start` 转移空闲超过指定时间的消息。
- 消息**不会被自动删除**——即使 XACK 了，消息仍在 stream 里（只是从 PEL 移除）。Stream 有长度上限（`MAXLEN`），用 `XADD ... MAXLEN ~ 1000` 裁剪。

**Stream 的问题是"不自动删除"**，需要定期 `XTRIM`。如果完全不 trim，Stream 会无限增长 → 大 key。

**什么时候用哪个**：
- **能用 List**：允许丢失（纯缓存、日志缓冲）、消费方有幂等能力。
- **用 Stream**：要求不丢（订单、消息通知）、需要多消费组、需要回溯。

### 2.9 分布式限流

**四种算法的对比**：

| 算法 | 窗口类型 | 精度 | 突发容忍 | Redis 实现 | 缺点 |
|---|---|---|---|---|---|
| **固定窗口** | 固定长度窗口 | 差 | 差（**边界双倍**） | `INCR` + `EXPIRE` | 临界点可能放过 2 倍流量 |
| **滑动窗口** | 滑动 | 好 | 中 | ZSet + Lua | 内存大（每个请求一条记录） |
| **令牌桶** | — | 好 | **好**（桶有余量可突发） | Hash + Lua | 参数复杂 |
| **漏桶** | — | 好 | 差（**严格平滑**） | 队列/Hash + Lua | 不允许突发 |

**固定窗口的边界问题**：
```
窗口 [0, 60s) 限 100，窗口 [60s, 120s) 限 100
用户在 59.9s 发 100 个，60.1s 再发 100 个
→ 实际 0.2 秒内通过了 200 个请求 → 超过预期的 2 倍
```
**改进**：用**分桶计数**（把 1 分钟拆成 10 个 6 秒的子窗口，按时间取对应子桶 + 上一个子桶加权）——Redis 官方推荐的做法，内存小且解决边界问题。

**令牌桶（Token Bucket）**：
- 桶容量 `capacity`（允许的最大突发量），按固定速率 `rate`（个/秒）往桶里放 token。
- 请求到达时，桶里有 token 就**取走一个**放行，否则拒绝。
- **允许突发**：桶积满时能一次性放行 `capacity` 个请求。

**Lua 实现（令牌桶）**：
```lua
-- KEYS[1]=限流key  ARGV[1]=rate(个/秒)  ARGV[2]=capacity  ARGV[3]=当前时间戳(毫秒)
local key = KEYS[1]
local rate = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
local delta = math.max(0, now - ts)
tokens = math.min(capacity, tokens + delta * rate / 1000)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', key, 10000)
return allowed
```
**实测结果**（本环境）：
```bash
redis-cli -h 127.0.0.1 -p 6380 EVAL "...上面脚本..." 1 rl:token 100 100 1000
# 返回 {1, "99"}  → 允许通过，剩余 99 个 token
```

**滑动窗口（ZSet + Lua）**：
```lua
-- KEYS[1]=限流key  ARGV[1]=窗口大小(毫秒)  ARGV[2]=最大请求数  ARGV[3]=当前时间戳  ARGV[4]=请求ID
local key = KEYS[1]
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local id = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)   -- 清理窗口外的记录
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now, id)
  redis.call('PEXPIRE', key, window)
  return 1
end
return 0
```
**代价**：每个请求在 ZSet 里留一条记录，**内存占用 = QPS × 窗口大小**。10万 QPS × 60 秒 = 600 万条记录，**这是个大 key**。生产上要评估，或者改用"**分片计数器**"（多个子窗口计数求和）来降内存。

**四种算法的选用建议**：
- **保护下游资源（DB、第三方 API）** → **令牌桶**（允许合理突发，且实现简单）。
- **严格平滑输出**（如对接有速率限制的第三方）→ **漏桶**。
- **精确限流**（如 QPS 配额）→ **滑动窗口**或固定窗口分桶。
- **简单场景** → 固定窗口 `INCR`+`EXPIRE`（接受边界问题）。

**所有 Lua 限流脚本的共同要求**：必须**原子**（Lua 保证了这点），且**时间必须由 Redis 提供**（用 `redis.call('TIME')`）而不是客户端传入——否则多个客户端的时钟不一致会导致限流不准。上面的样例脚本为了方便测试把时间戳从 `ARGV[3]` 传进来，**上生产要改成脚本内部取 `redis.call('TIME')`**（返回 `{秒, 微秒}` 两个元素的表，取 `time[1]*1000 + math.floor(time[2]/1000)` 得到毫秒）。

**版本细节（Redis 7.4 已核实）**：`redis.call('TIME')` 在 7.4 的脚本里**是允许的**——`TIME` 的命令标志是 `CMD_LOADING|CMD_STALE|CMD_FAST`，**不含 `CMD_NOSCRIPT`**（见 `src/commands.def`），所以它不在"脚本禁用命令"名单里。老版本（≤4.x）禁用的并不是 TIME 本身，而是"**写命令之后不允许再调用非确定性命令**"（报 `Write commands not allowed after non deterministic commands`）；Redis 5.0 起脚本默认按**效果复制**（effects replication）执行，Redis 7.0 更**彻底移除了 `redis.replicate_commands()`**——那条报错在 7.4 的源码里已经不存在。所以 7.x 直接用 `redis.call('TIME')` 即可。

## 3. 怎么用 / 边界与退化场景

### 3.1 锁的正确写法模板

```lua
-- 加锁（返回 1 成功 / 0 失败）
-- KEYS[1]=锁key  ARGV[1]=唯一token  ARGV[2]=TTL毫秒
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
else
  return 0
end
```
```lua
-- 解锁（校验 token）
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
```
```lua
-- 看门狗续期（校验 token）
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
else
  return 0
end
```

### 3.2 关键配置与参数

```bash
redis-cli -h 127.0.0.1 -p 6380 CONFIG GET maxmemory-policy
redis-cli -h 127.0.0.1 -p 6380 INFO commandstats | grep -E 'cmdstat_eval|cmdstat_evalsha'
```

| 参数 | 建议 | 说明 |
|---|---|---|
| 锁 TTL | 业务 P99 耗时的 3~5 倍 | 太短→提前释放；太长→崩溃后恢复慢 |
| 看门狗续期间隔 | TTL / 3 | 留重试余量 |
| 幂等 key TTL | 业务最长重试窗口 | 覆盖客户端的最大重试周期 |
| 限流 key TTL | 窗口大小的 2 倍 | 防止限流 key 永久堆积 |

### 3.3 退化场景

- **锁持有者崩溃** → 锁在 TTL 后释放，其他实例进入，**原业务可能已经执行了一部分** → 重复执行风险。
- **Redis 主从切换丢锁** → 锁写在主库，主库宕机时锁还没同步到从库 → 切换后新主没有这个锁 → 两个客户端同时进入。**Redis 锁在故障转移场景下不可靠**（除非用 Redlock 的多实例方案）。
- **业务执行超过 TTL** → 锁过期 → 并发进入 → **必须靠看门狗**，且看门狗失效时靠 fencing token 兜底。
- **锁 key 数量爆炸**（大量不同资源的锁）→ 每个锁一个 key，内存占用 = 并发锁数 × ~100 字节。**Redis 锁不适合"海量细粒度锁"场景**（如每个商品一把锁 → 百万级锁 key）。这时应该考虑 DB 的行锁或分段锁。
- **限流脚本执行时间过长** → Lua 脚本是**阻塞的**，脚本没跑完整个 Redis 都停。滑动窗口的 ZSet 很大时，`ZREMRANGEBYSCORE` + `ZCARD` 会变慢。**必须控制 ZSet 大小**。

## 4. 动手验证

### 4.1 复现 SETNX + EXPIRE 的"永久锁"缺陷

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL mylock
redis-cli -h 127.0.0.1 -p 6380 SETNX mylock token1     # 1（加锁成功）
redis-cli -h 127.0.0.1 -p 6380 TTL mylock              # -1 ← 关键：没有过期时间！
redis-cli -h 127.0.0.1 -p 6380 SETNX mylock token2     # 0（永远拿不到锁 → 死锁）
```

**预期观察**：`TTL` 返回 **-1**（key 存在但无 TTL），第二次 SETNX 返回 0。
**证明结论**：**`SETNX` 和 `EXPIRE` 之间存在竞态窗口**，客户端在此刻崩溃就产生**永久死锁**。这直接证明必须用 `SET NX PX` 一条命令。

### 4.2 对比 SET NX PX 的原子加锁

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL mylock
redis-cli -h 127.0.0.1 -p 6380 SET mylock token1 NX PX 30000    # OK
redis-cli -h 127.0.0.1 -p 6380 PTTL mylock                     # 约 30000（毫秒）
redis-cli -h 127.0.0.1 -p 6380 SET mylock token2 NX PX 30000    # (nil) ← 失败
```

**预期观察**：第一次 OK 且 `PTTL` 约 30000；第二次返回 nil。
**证明结论**：一条命令同时完成"不存在才设置"+"设置过期时间"，**原子、无竞态窗口**。

### 4.3 验证安全解锁：token 不匹配时不能删锁

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL mylock
redis-cli -h 127.0.0.1 -p 6380 SET mylock token1
# 用错误的 token 解锁 → 应返回 0，且锁还在
redis-cli -h 127.0.0.1 -p 6380 EVAL "
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end" 1 mylock WRONG_TOKEN
redis-cli -h 127.0.0.1 -p 6380 EXISTS mylock        # 1（锁还在）
# 用正确的 token 解锁 → 返回 1，锁被删
redis-cli -h 127.0.0.1 -p 6380 EVAL "
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end" 1 mylock token1
redis-cli -h 127.0.0.1 -p 6380 EXISTS mylock        # 0
```

**预期观察**：错误 token 返回 0 且锁仍在；正确 token 返回 1 且锁被删。
**证明结论**：**只有锁的真正持有者能释放锁**，避免"A 的锁过期后 B 拿到锁，A 却把 B 的锁删了"这个经典并发 bug。

### 4.4 验证幂等：重复请求被拦截

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL idem:req1
redis-cli -h 127.0.0.1 -p 6380 SET idem:req1 "token-1" NX EX 3600   # OK（第一次）
redis-cli -h 127.0.0.1 -p 6380 SET idem:req1 "token-2" NX EX 3600   # (nil)（重复）
redis-cli -h 127.0.0.1 -p 6380 GET idem:req1
```

**预期观察**：第一次 OK，第二次 nil，`GET` 返回 "token-1"。
**证明结论**：`SET NX` 天然实现了"**同一请求只被一个实例处理**"。**注意**：业务完成后应把值改成最终结果（`SET ... XX`）再删除，而不是立即删除——否则超时重试会再次通过检查。

### 4.5 验证令牌桶限流（Lua 原子实现）

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL rl:token
redis-cli -h 127.0.0.1 -p 6380 EVAL "
local key=KEYS[1]; local rate=tonumber(ARGV[1]); local cap=tonumber(ARGV[2]); local now=tonumber(ARGV[3])
local data=redis.call('HMGET',key,'tokens','ts')
local tokens=tonumber(data[1]); local ts=tonumber(data[2])
if tokens==nil then tokens=cap; ts=now end
local delta=math.max(0,now-ts)
tokens=math.min(cap, tokens + delta*rate/1000)
local allowed=0
if tokens>=1 then tokens=tokens-1; allowed=1 end
redis.call('HSET',key,tokens,tokens,ts,now)
redis.call('PEXPIRE',key,10000)
return {allowed, tostring(tokens)}" 1 rl:token 100 100 1000
```

**预期观察**：返回 `{1, "99"}` —— 允许通过，桶里剩 99 个。
**证明结论**：令牌桶用 **Hash 存 tokens + ts**，靠 Lua 保证"读-算-写"的原子性；`min(cap, ...)` 限制桶容量上限，`delta*rate/1000` 按时间补充 token。

### 4.6 验证滑动窗口（ZSet）与固定窗口的差异

```bash
# 滑动窗口：ZSet 存每个请求的时间戳
redis-cli -h 127.0.0.1 -p 6380 DEL rl:slide
redis-cli -h 127.0.0.1 -p 6380 ZADD rl:slide 1000 req1
redis-cli -h 127.0.0.1 -p 6380 ZCARD rl:slide            # 1（窗口内请求数）
redis-cli -h 127.0.0.1 -p 6380 ZREMRANGEBYSCORE rl:slide 0 900   # 清理窗口外
redis-cli -h 127.0.0.1 -p 6380 ZCARD rl:slide            # 0（已滑出窗口）

# 固定窗口：计数器
redis-cli -h 127.0.0.1 -p 6380 DEL rl:fixed
redis-cli -h 127.0.0.1 -p 6380 INCR rl:fixed              # 1
redis-cli -h 127.0.0.1 -p 6380 INCR rl:fixed              # 2
redis-cli -h 127.0.0.1 -p 6380 EXPIRE rl:fixed 60
```

**预期观察**：滑动窗口的 `ZCARD` 随时间推移减少（老请求滑出窗口）；固定窗口的计数只增不减，靠 TTL 整体重置。
**证明结论**：**滑动窗口精度高但内存随 QPS×窗口 增长（可能是 BigKey）；固定窗口内存小但有临界点双倍突发的缺陷**。

### 4.7 验证 Stream 消费组：pending 与消息转移

```bash
# 注意：Windows 下 redis-cli 对 '*' 会做 glob 展开，用显式 ID 更稳妥
redis-cli -h 127.0.0.1 -p 6380 DEL st_demo
redis-cli -h 127.0.0.1 -p 6380 XADD st_demo 1-1 f v1
redis-cli -h 127.0.0.1 -p 6380 XADD st_demo 2-1 f v2
redis-cli -h 127.0.0.1 -p 6380 XGROUP CREATE st_demo g1 0 MKSTREAM
redis-cli -h 127.0.0.1 -p 6380 XREADGROUP GROUP g1 c1 COUNT 10 STREAMS st_demo '>'
redis-cli -h 127.0.0.1 -p 6380 XPENDING st_demo g1
```

**预期观察**：`XREADGROUP` 拿到两条消息；`XPENDING` 显示 **2** 条未确认消息，消费者是 `c1`。
**证明结论**：**Stream 的消息被读取后不会删除，而是进入 PEL（待确认列表）**——这是它比 List 队列"不丢消息"的关键。消费者崩溃时消息**留在 PEL 中**，可用 `XAUTOCLAIM` 转移给其他消费者（List 的 BRPOP 则会永久丢失）。

### 4.8 清理

```bash
redis-cli -h 127.0.0.1 -p 6380 DEL mylock idem:req1 rl:token rl:slide rl:fixed st_demo
redis-cli -h 127.0.0.1 -p 6380 FLUSHALL
```
> ⚠️ `FLUSHALL` 会清掉共享实例上的其它练习残留；日常收尾用上面的 `DEL` 精确删除自己的 key 即可。另外：本篇锁相关的 key（`mylock` / `idem:req1` 等）**都有 TTL 也会残留**，清理时一并带上。

## 5. 面试追问链

**Q: Redis 为什么是单线程？为什么 IO 多路复用还需要单线程？**
A: **命令执行单线程**是为了：① 避免锁竞争和数据结构加锁的复杂度（几乎所有操作是内存操作，多核收益有限，瓶颈在内存带宽）；② 保证**低延迟可预测**（多线程的上下文切换和锁竞争会制造毛刺）；③ 让 `SET NX PX` 这类复合语义天然原子。**IO 多路复用**（epoll）解决的是**连接管理**：一个线程用 epoll 同时监听成千上万个 socket 的可读/可写事件，避免了"一个连接一个线程"的切换成本——这解决的是**连接数多**的问题，与"命令执行要不要并行"是两回事。Redis 6+ 还把 socket 读写拆给 I/O 线程，但命令执行仍回主线程。Redis 7.x 的命令执行仍是单线程（Redis 8 才可选多线程执行命令）。

**Q: SETNX + EXPIRE 有什么问题？为什么不能直接用？**
A: 两个问题：① **两条命令不原子**，中间客户端崩溃 → 锁**永久存在**（死锁），后续所有请求都拿不到锁；② 两条命令之间其他客户端可能插入操作（虽然 SETNX 本身是原子的，但"检查并设置过期时间"这个组合不是）。正确做法是 `SET key token NX PX ttl`——**一条命令在 Redis 单线程流上原子完成**。实测：`SETNX` 后 `TTL` 返回 -1 就是永久锁的证据。

**Q: 为什么解锁要带 token 校验？直接 DEL 不行吗？**
A: 直接 DEL 会误删别人的锁：客户端 A 的锁因业务超时或 GC 停顿提前过期 → B 拿到锁 → A 执行完毕跑回来 `DEL` → **把 B 的锁删了** → C 又能进来 → **临界区里同时有 B 和 C**。token 校验保证只有持有者能释放。必须用 **Lua** 封装（GET + DEL 要原子），且 token 必须**每个客户端唯一**（否则 A 能删 B 的锁）。

**Q: 详细讲讲 Redlock 算法，它的问题在哪？**
A: 算法：向 N 个（通常 5 个）**独立** Redis 实例发 `SET resource token NX PX 30000`，成功数 ≥ N/2+1 且总耗时 < 有效期则加锁成功，有效期从**开始时刻**算起，失败则释放已获得的锁。**问题**：① **客户端停顿（STW GC / 进程挂起 / 机器 freeze）**——锁在 Redis 端已过期，但客户端不知道，继续执行 → 与新持有者并发；② **时钟漂移 / 墙钟跳变**——Redis 的 TTL 过期基于墙钟，依赖各节点时钟大致同步，时钟跳变可能让两个客户端都认为自己持有锁（**Redis 官方文档的"一致性免责声明"里点名了这一条**）；③ **网络延迟不是恒定的**，"有效期足够"这个假设不总成立。
**后续（说准）**：Redis 官网**至今仍完整描述 Redlock**，但在同一页新增了"一致性免责声明"，明确要求**实现 fencing token**，并承认 TTL 依赖墙钟；所以正确的说法是"**官方把 fencing token 列成必做项**"，而不是"官方已经删掉 / 不再推荐 Redlock"。

**Q: 什么是 fencing token？为什么它能解决 Redlock 解决不了的问题？**
A: fencing token（栅栏令牌）是一个**单调递增**的序号：每次加锁成功从统一来源（`INCR`）取一个，客户端带着它去写下游存储，**下游存储拒绝 token 小于已见最大值的写入**（如 `UPDATE ... WHERE fence < :token`）。它解决的是"**客户端不知道自己锁已过期**"这个根本问题：Redlock 依赖锁本身正确，而 fencing token **把正确性下沉到数据存储**——即使锁完全失效（旧客户端拿着旧 token 去写），数据库也会拒绝那次写入。**代价**：下游存储必须支持"拒绝旧写入"的条件更新，这限制了它的适用范围。**替代方案**：DB 唯一索引（更易落地）、乐观锁版本号。

**Q: 看门狗续期是怎么实现的？为什么续期间隔是 TTL/3？**
A: Redisson 在加锁成功时启动**定时任务**（`ScheduledExecutorService`），每 `leaseTime/3`（默认 TTL=30s → 每 10s）检查一次：若客户端仍持有锁且未主动释放，就执行 `SET lock_key token PX 30000` 续期（**Lua 校验 token**，防止续期时锁已被别人拿走）。释放锁或客户端断开则停止续期。**为什么是 1/3 而不是 1/2**：要留出**续期任务自身延迟和抖动**的余量——若按 1/2，一旦某次续期延迟（网络抖动、GC）锁就过期了；1/3 相当于给了**两次重试机会**。**局限**：客户端进程被 kill 后看门狗也停了，锁会自然过期 → 重复执行问题仍需 fencing token 兜底。

**Q: 什么是可重入锁？Redis 怎么实现？**
A: 可重入 = 同一线程可以多次获取同一把锁（计数），释放时对应递减，减到 0 才真正释放。Redisson 用 **Hash** 实现：`HSET lock_key {threadId} {count}`，加锁 `HINCRBY lock_key threadId 1`，解锁 `HINCRBY lock_key threadId -1`，**结果为 0 时 DEL key**。释放时还要校验**当前线程 ID 是否等于锁的持有者**（不能释放别人的锁）。用途：加锁的方法内部又调用了同样需要这把锁的方法。

**Q: 公平锁和普通锁有什么区别？Redis 怎么实现公平锁？**
A: 普通锁**不保证 FIFO**——多个等待者竞争，谁的 SET NX 先执行谁拿到（实际上 Redis 单线程 + 命令极快，竞争窗口只有微秒级，所以公平性损失通常不大）。Redisson 的**公平锁用 ZSet 排队**：每个请求 `ZADD lock_key {递增时间戳} {请求ID}` 拿到排队位次，然后检查自己是否为 **score 最小的**（队首），是则加锁，否则自旋等待。**代价**：每次加解锁都要多次 ZSet 操作，**性能显著低于非公平锁**，且 ZSet 会成为大 key。**建议**：除非业务强依赖 FIFO（如严格按提交顺序处理），否则用非公平锁。

**Q: 幂等怎么做？Redis 的 SET NX 有什么坑？**
A: 标准做法：先 `SET idem:{requestId} {token} NX EX ttl` → 成功则执行业务 → **把结果写回**（`SET idem:{requestId} {result} XX EX ttl`）或标记完成后删除。**最大的坑是"加锁后立即删除"**：客户端超时重试时 key 已不存在 → NX 再次成功 → **业务被执行两次**。必须**先写结果再删除**，这样重试能通过 `GET` 拿到上次的结果并原样返回。**Redis 幂等不能作为唯一防线**——Redis 故障/数据丢失就失效，**必须配合 DB 唯一索引做最终保证**。

**Q: List 队列和 Stream 消费组怎么选？Stream 的 pending 机制是什么？**
A: List（LPUSH + BRPOP）是"**取出即删除**"，没有 ack 机制，消费者崩溃则消息永久丢失，只能容忍丢失的场景用。Stream 有**消费组**：消息被 `XREADGROUP` 读取后进入 **PEL（Pending Entries List）**，记录"哪个消费者何时收到的"，**必须 `XACK` 才算处理完成**。消费者崩溃时消息**留在 PEL**，可用 `XAUTOCLAIM`（按空闲时间）或 `XCLAIM`（按 ID）转移给其他消费者。**Stream 支持多个消费组独立消费**（组间是广播，组内是竞争），且历史消息可 `XRANGE` 回放。**注意**：Stream 消息即使 XACK 了也不会自动删除，需要 `XADD ... MAXLEN ~ n` 或 `XTRIM` 裁剪，否则会变成大 key。

**Q: 分布式限流有哪几种算法？分别适合什么场景？**
A: **固定窗口**（`INCR`+`EXPIRE`）：最简单，但**窗口边界可能放过 2 倍流量**；改进版是**分桶计数**（把窗口切成多个子桶加权求和，Redis 官方推荐）。**滑动窗口**（ZSet + Lua）：精度最高，但**内存 = QPS × 窗口大小**，可能是 BigKey。**令牌桶**：按速率补 token，允许桶容量范围内的**突发**，**保护下游资源首选**。**漏桶**：严格平滑输出，**不允许突发**，适合对接有速率限制的第三方。所有 Lua 实现都必须**原子**（Lua 天然保证），且**时间应由 Redis 的 `TIME` 提供**而非客户端传入，否则多客户端时钟偏差会导致限流不准。

**Q: 你的锁方案在 Redis 主从切换时会怎样？**
A: **会丢锁**。Redis 复制是**异步**的：加锁的 `SET` 只写到主库，主库在从库还没收到就宕机 → 切换到从库后**锁不存在** → 另一个客户端能成功加锁 → **两个客户端同时在临界区**。这是 Redis 单实例锁最本质的缺陷。缓解：① **Redlock**（多独立实例 + quorum，代价是复杂且官方已不推荐）；② **fencing token**（正确性下沉到 DB，锁丢了也写不坏数据）；③ **业务层兜底**（DB 唯一索引、乐观锁）。**结论**：Redis 锁适合"**性能要求高、对重复执行容忍度高**"的场景（如防重复提交、定时任务互斥），**资金/库存类场景必须加业务层兜底**。

**Q: Lua 脚本在 Redis 里是原子的吗？会不会阻塞？**
A: **是原子的**：Redis 执行 Lua 脚本期间**不会执行其他命令**（单线程）。**但会阻塞**：脚本执行时间过长 → 整个实例卡顿。风险来源：① 脚本里操作**大 key**（如遍历一个百万字段的 hash）；② 脚本里做**循环**（Redis 7.0 之前没有 `redis.call` 的超时保护，7.x 仍不推荐）；③ 脚本里的命令**数量巨大**。**建议**：脚本要短小、只做常数次 key 操作；处理 big key 要分批；用 `EVALSHA` 避免每次传输脚本体。Redis 7.0 后脚本有 `redis.setresp`/`redis.breakpoint` 等新特性，但仍不建议长脚本。

## 6. 推导 / 手写题

### 题目 1：手写一个支持看门狗续期的分布式锁（Java 伪代码 + Lua）

**考察点**：SET NX PX + token 校验 + 续期调度 + 释放安全。

**解题思路**：
1. **数据结构**：
   ```
   lock:{resource} → {uniqueToken}   （带 PX 过期时间）
   ```
2. **加锁**：
   ```java
   String token = UUID.randomUUID().toString();
   Boolean ok = redisTemplate.opsForValue().setIfAbsent("lock:" + resource, token, leaseTime, MILLISECONDS);
   if (!Boolean.TRUE.equals(ok)) return false;
   // 启动续期任务
   scheduler.scheduleAtFixedRate(() -> renew(resource, token), leaseTime/3, leaseTime/3, MILLISECONDS);
   ```
3. **续期（Lua，保证原子 + 校验 token）**：
   ```lua
   if redis.call('GET', KEYS[1]) == ARGV[1] then
     return redis.call('PEXPIRE', KEYS[1], ARGV[2])
   else
     return 0
   end
   ```
   **续期失败（返回 0）说明锁已经不属于自己了 → 必须立刻中止业务**（设置一个 volatile 标志，业务代码在关键点检查）。
4. **释放（Lua）**：
   ```lua
   if redis.call('GET', KEYS[1]) == ARGV[1] then
     return redis.call('DEL', KEYS[1])
   else
     return 0
   end
   ```
   释放前**先取消续期任务**，再执行 Lua。
5. **必须处理的边界**：
   - 业务执行时间超过 leaseTime → 看门狗续期保证（前提是进程活着）。
   - 进程崩溃 → 锁自然过期，业务可能执行了一半 → **需要 fencing token**。
   - 续期任务本身失败（Redis 短暂不可用）→ 续期会重试；但如果连续失败超过一个周期，锁就会过期 → 需要在业务侧感知。

**追问**：为什么续期任务间隔是 leaseTime/3？——留出至少两次重试机会，防止单次抖动导致锁过期。

### 题目 2：设计一个"幂等 + 分布式锁 + fencing token"的完整下单流程

**考察点**：三种机制的组合与边界分析。

**解题思路**：
1. **流程**：
   ```
   1. 客户端带 requestId 调用下单接口
   2. Redis: SET idem:{requestId} {token} NX EX 300  → nil 则说明重复请求
       → 直接返回上次的结果（GET idem:{requestId}）
   3. 获取分布式锁：SET lock:order:{userId} {token2} NX PX 30000
       → 失败则返回"处理中，请稍后重试"（或排队）
   4. 获取 fencing token：token = INCR fence:order:{userId}
   5. 执行业务（扣库存、写订单）
       → 写 DB 时带上 fence：
         UPDATE account SET balance=balance-100, fence=:token WHERE id=:uid AND fence < :token
         INSERT INTO orders(...) -- 依赖唯一索引 request_id 做最终兜底
       → 影响行数 = 0 → 说明 token 过期，放弃本次操作并回滚
   6. 释放锁（Lua 校验 token2）
   7. 写回幂等结果：SET idem:{requestId} {result} XX EX 300
   ```
2. **每层的作用**：
   - **幂等键**：拦截客户端超时重试造成的**重复请求**（最外层，挡掉绝大多数）。
   - **分布式锁**：保证**同一用户**的并发下单串行（保护业务不变量，如"余额不能为负"）。
   - **fencing token**：防止"锁因客户端停顿而过期"导致的**双写**（最内层，兜底）。
   - **DB 唯一索引**：`UNIQUE(request_id)` 是**最终防线**，即使 Redis 全挂也不会写脏数据。
3. **为什么要三层都要**：
   - 只有幂等键 → 并发请求（不同 requestId 的重复提交）挡不住。
   - 只有锁 → 客户端超时重试会被锁挡住，但用户看到的是"失败"而不是"成功"（体验差），且锁不解决重试幂等。
   - 只有 fencing token → 它要求 DB 支持条件更新，且不能替代"避免重复扣款"的前置拦截。
4. **性能代价**：每单 4 次 Redis 往返（幂等 SET、锁 SET、INCR token、结果回写）+ 2 次 Lua。需要**用 pipeline 合并**幂等 SET 和 token INCR。

**追问**：fencing token 的计数器 `fence:order:{userId}` 需要持久化吗？——需要。Redis 重启后计数器回退会导致**新 token 小于旧 token**，老客户端的写入反而被接受。解法：用 **AOF 持久化**（everysec 最多丢 1 秒的计数），或用 **Redis Stream 的 ID**（单调且持久），或用 **时间戳（微秒）**（但依赖时钟）。

### 题目 3（拔高）：实现一个"滑动窗口限流"，要求支持百万级 QPS 且内存可控

**考察点**：算法取舍与工程优化。

**解题思路**：
1. **朴素 ZSet 方案的内存问题**：
   ```
   100万 QPS × 60秒窗口 = 6000万条记录
   每条 ZSet member（请求ID 20字节）+ score 8字节 + ziplist/skiplist 开销 ≈ 60~100 字节
   → 内存 3.6GB ~ 6GB，且这是一个 BigKey（ZREMRANGEBYSCORE 也会变慢）
   ```
2. **优化方案 A：分桶计数（推荐）**
   把窗口切成 N 个子桶（如 60 秒切 60 个 1 秒的桶），每个桶一个计数器：
   ```
   key = rl:{id}:{bucketIndex}
   value = 桶内计数
   TTL = 窗口 × 2
   ```
   限流判断 = **当前桶 + 上一桶 × (1 - 已过时间/桶大小)**：
   ```
   假设窗口 60s，桶 1s，当前时刻在桶内的位置是 p（0~1）
   estimated = current_bucket_count + previous_bucket_count × (1 - p)
   allowed = estimated < limit
   ```
   - 内存：只存 N 个桶（60 个），**与 QPS 无关**。
   - 精度：误差 ≤ 1 个桶的大小（1 秒）。
   - 原子性：用 Lua 把"读两个桶 + 判断 + 写当前桶"做成原子操作。

   ```lua
   -- KEYS[1]=限流前缀  ARGV[1]=窗口ms  ARGV[2]=桶大小ms  ARGV[3]=限制数  ARGV[4]=当前时间ms
   local window = tonumber(ARGV[1])
   local bucket_size = tonumber(ARGV[2])
   local limit = tonumber(ARGV[3])
   local now = tonumber(ARGV[4])
   local cur_id = math.floor(now / bucket_size)
   local prev_id = cur_id - 1
   local cur_key = KEYS[1] .. ':' .. cur_id
   local prev_key = KEYS[1] .. ':' .. prev_id
   local cur = tonumber(redis.call('GET', cur_key) or '0')
   local prev = tonumber(redis.call('GET', prev_key) or '0')
   local pos = (now % bucket_size) / bucket_size
   local estimated = cur + prev * (1 - pos)
   if estimated >= limit then return 0 end
   redis.call('INCR', cur_key)
   redis.call('PEXPIRE', cur_key, window * 2)
   return 1
   ```
3. **优化方案 B：令牌桶（如果允许突发）**
   内存只有 1 个 Hash（tokens + ts），**与 QPS 完全无关**，是百万 QPS 下的最优选择。代价是允许桶容量内的突发。
4. **优化方案 C：滑动窗口日志 + 定期裁剪（适用于严格滑动窗口）**
   保留 ZSet 方案，但：① 用 `ZREMRANGEBYSCORE` 只裁剪**窗口外**的记录（已验证）；② 给 ZSet 设 `MAXLEN` 上限防膨胀；③ 用**分片**：按用户 ID 哈希分成 100 个 ZSet，每个 ZSet 只存 1% 的流量 → 单 key 规模降到 6000 万/100 = 60 万（仍大但可控），限流时**先查全部 100 个分片求和**（100 次读，代价高）——不划算。
5. **最终选型建议**：
   - **能接受突发** → **令牌桶**（内存 O(1)，Lua 4 次操作）。
   - **需要严格窗口语义且要求不高 QPS** → **分桶计数**。
   - **既要严格滑动窗口又要百万 QPS** → 分桶计数 + 接受 1 秒误差（这是工业界的普遍折中）。

**追问**：单机限流够用吗？——不够。分布式限流要保证"全局 QPS ≤ 阈值"，必须所有实例共享同一个计数状态（Redis）。但 **Redis 也会成为瓶颈**（10 万 QPS × 每次 1 次 Redis 往返 = 10 万 QPS 打到 Redis）。**优化**：限流计数可以**本地聚合 + 定期上报**（如每 100ms 批量上报到 Redis，用令牌桶在本地消费），用精度换吞吐。或者用 **Redis Cluster 分片限流**（按业务维度分到不同槽，各自限流）。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| SETNX+EXPIRE | "SETNX 成功后再 EXPIRE 就行" | **有竞态**：中间崩溃产生**永久死锁**（TTL=-1）；必须 `SET NX PX` 一条命令 | |
| 解锁方式 | "用 DEL 释放锁就行" | 必须**校验 token**（Lua 原子），否则会删掉别人的锁 | |
| token 用途 | "token 只是为了标识锁" | token 是**唯一持有者凭证**，防止 A 删 B 的锁；必须每客户端唯一 | |
| Redlock 现状 | "Redis 官方推荐 Redlock" | 官网**至今仍完整描述 Redlock**，但同页新增"一致性免责声明"：**要求实现 fencing token**，并承认 **TTL 过期基于墙钟**（跳变可能导致锁被两个进程同时拿到）。**别背成"官方已删除推荐"** | |
| Redlock 缺陷 | "Redlock 保证了互斥绝对安全" | 客户端**STW GC / 停顿**会让锁已过期而自己不知道 → 仍可能双写；**时钟漂移**也是问题 | |
| 看门狗间隔 | "续期间隔设为 TTL/2" | 用 **TTL/3**，留出**重试余量**应对续期任务抖动 | |
| 看门狗能力 | "看门狗能保证锁不丢失" | 只能保证**进程存活期间**锁不被抢；进程崩溃锁仍会过期 → 需 **fencing token** | |
| fencing token | "fencing token 让锁变强" | 它**不增强锁**，而是让**下游存储拒绝过期写入**（正确性下沉到 DB） | |
| fencing 落地 | "fencing token 通用" | 需要下游支持**条件更新/版本校验**，落地成本高；常被 **DB 唯一索引**替代 | |
| 幂等实现 | "SET NX 后立即 DEL" | 会导致**超时重试再次执行**；必须**先写结果再删/标记完成** | |
| 幂等可靠性 | "Redis SET NX 就是幂等" | Redis 可能故障/丢数据，**必须配 DB 唯一索引**做最终防线 | |
| List 队列 | "BRPOP 就是可靠队列" | BRPOP **取出即删**，消费者崩溃则**消息永久丢失**；需可靠投递用 **Stream** | |
| Stream 语义 | "Stream 消费后消息就没了" | 消费后进入 **PEL**，需 `XACK`；且消息**不会自动删除**，要 `MAXLEN`/`XTRIM` | |
| 公平锁 | "Redis 锁是公平的" | 普通 `SET NX` **不保证 FIFO**；公平锁用 **ZSet 排队**，性能代价大 | |
| 限流算法 | "固定窗口没有边界问题" | 有**临界点双倍突发**；改进用**分桶计数**（Redis 官方推荐） | |
| 滑动窗口内存 | "滑动窗口最精确，直接用" | 内存 = **QPS × 窗口**，百万 QPS 下是 **BigKey**；生产多用**分桶计数**或**令牌桶** | |
| Lua 脚本 | "Lua 脚本不阻塞 Redis" | Lua 执行期间**阻塞整个实例**，脚本必须短小 | |
| 主从锁 | "Redis 锁不会丢" | 异步复制下主库宕机**可能丢锁**；资金类场景必须有业务兜底 | |
