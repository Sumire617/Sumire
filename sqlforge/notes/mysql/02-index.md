# InnoDB 索引原理与设计

> 一句话本质：InnoDB 的索引本质是「聚簇索引 = 数据，二级索引 = 主键有序表」，因此二级索引查到的只是主键值，必须再回一次聚簇索引，这正是回表代价、覆盖索引价值和索引设计取舍的共同源头。

## 1. 是什么

### 1.1 聚簇索引（Clustered Index）

InnoDB 的主键索引叫聚簇索引（也叫聚集索引）。它的关键特征是：**索引叶子节点存放的是完整行数据**。

```
        ┌─────────────┐
        │ 根 (PRIMARY) │  key: id + 子页号
        └──┬───┬───┬──┘
     ┌─────┘   │   └─────┐
  ┌──────┐ ┌──────┐ ┌──────┐
  │ 非叶  │ │ 非叶  │ │ 非叶  │   key: id + 子页号
  └──┬───┘ └──┬───┘ └──┬───┘
  ┌──┴──┐  ┌──┴──┐  ┌──┴──┐
  │叶子页│  │叶子页│  │叶子页│   id | name | email | age | city | ...
  │←双向链表连接→ │
  └─────┘  └─────┘  └─────┘
```

因此：
- **表数据和聚簇索引是同一个东西**，不是"索引指向数据"。
- 一张 InnoDB 表**有且只有一个**聚簇索引。
- 行数据只能按一种顺序组织，所以**只能有一个聚簇索引**。

**没有主键时怎么办**：InnoDB 按优先级选择——① 有 `NOT NULL` 的唯一索引就用它；② 都没有则生成隐藏的 `DB_ROW_ID`（6 字节，顺序分配）。**这也是"每张表都必须有主键"的第一层理由。**

### 1.2 二级索引（Secondary Index）与回表

二级索引叶子节点存放的是「索引列的值 + 对应行的主键值」，而不是行本身。

```
idx_city_age (city, age) 的叶子节点：
┌───────────────┬───────────────┐
│ city | age    │ id (主键)     │  ← 注意最后一段是主键
└───────────────┴───────────────┘
```

于是 `SELECT * FROM users WHERE city='北京' AND age=30` 的过程是：

1. 在 `idx_city_age` B+ 树上定位到 `(北京, 30)` → 得到主键 `id = 12345`。
2. 拿 `id=12345` 再去**聚簇索引** B+ 树查一次 → 找到完整行。

第 2 步叫**回表（Bookmark Lookup）**。它是一次额外的 B+ 树查找，代价是：树高次 IO + 一次可能的随机页读。

**回表的代价取决于什么**：聚簇索引的叶子页是否在 Buffer Pool 中。如果刚扫过二级索引（同一页的主键往往相邻），聚簇页也在内存里，回表几乎免费；如果按 `id` 跳跃访问（每个主键相距很远），就会触发大量随机 IO。

### 1.3 覆盖索引（Covering Index）

如果查询需要的所有列都在二级索引里，就不用回表：

```sql
-- idx_city_age 里只有 (city, age, id)，所以 name/email 不在索引中 → 需要回表
SELECT city, age, name FROM users WHERE city='北京';

-- 所有需要的列都在索引中 → 覆盖索引
SELECT city, age FROM users WHERE city='北京' AND age=30;
```

在 `EXPLAIN` 的 `Extra` 中体现为 `Using index`（注意：`Using index` ≠ `Using where`，前者代表覆盖索引，后者代表在存储引擎返回数据后还要再过滤一层）。

**覆盖索引的价值**：把「索引扫描 + N 次随机回表」变成「一次索引扫描」。对于返回行数多的场景，覆盖索引能带来数量级的提升。

**覆盖索引的代价**：二级索引变宽 → 每个叶子页能放的条目变少 → 索引文件变大 → Buffer Pool 里能缓存的索引页变少。所以**不是所有列都塞进索引**，而是有选择地覆盖。

### 1.4 B+ 树层级与页大小估算

见 `01-innodb-storage.md` 题 1 的推导。核心结论：

| 场景 | 行数 | 每页行数 | 叶子页数 | 树高 |
|---|---|---|---|---|
| `users`（行宽约 110B） | 20 万 | ~147 | ~1360 | 3 层 |
| `orders`（行宽约 120B） | 100 万 | ~130 | ~7692（估算） | 3 层 |
| 亿级表 | 1 亿 | ~130 | ~770000 | 4 层 |

**树高对性能的意义**：树高决定了最坏情况下的 IO 次数。3 层的树意味着"根页常驻内存 + 二级页常驻内存 + 叶子页可能需要磁盘读"，这正是 InnoDB 把**非叶子页全部缓存在 Buffer Pool**（`innodb_buffer_pool` 中只放叶子页的完整数据 + 内部节点）的前提。只要根和中间节点在内存里，一次查询最多 1 次磁盘 IO。

**页大小对树高的影响**：页越大 → 每页键越多 → 树越矮 → IO 次数越少，但页内二分查找变慢、刷盘抖动变大。

### 1.5 最左前缀原则

联合索引 `(a, b, c)` 的 B+ 树中，记录是按 `a → b → c` 的**字典序**排列的物理链表。这意味着：

- `WHERE a=?` → 可以用（有序前缀）
- `WHERE a=? AND b=?` → 可以用
- `WHERE a=? AND b=? AND c=?` → 可以用
- `WHERE b=?` → **不能有效使用**（缺少最左列，无法定位有序区间）
- `WHERE a=? AND c=?` → 可以用 `a` 定位区间，但 `c` 只能作为索引条件下推（ICP）过滤，**不能用来缩小扫描区间**

"最左前缀"说的是**顺序**，不是"包含"。很多人在这里错：`(a,b,c)` 索引完全能用于 `WHERE a=? AND c=?` 的**区间定位部分**（用 a），只是 c 不能继续收窄范围。

**范围查询会中断后续列的利用**：

```sql
-- b 用于收窄区间，c 只能过滤
SELECT * FROM orders WHERE user_id=1 AND created_at>'2024-01-01' AND status=0;
```

原因是 `created_at` 是范围，`(user_id, created_at)` 有序但 `created_at` 之后的部分不再全局有序——除非 `status` 在索引里且查询是等值。实际上 `idx_status_created(status, created_at)` 就是为这类查询设计的：**把等值列放前面、范围列放后面**，这是联合索引顺序设计的第一原则。

### 1.6 索引条件下推（ICP, Index Condition Pushdown）

传统执行模型是：
```
Server 层 → Storage Engine 取回整行 → Server 层再过滤 (Using where)
```
如果过滤条件用不上索引（`c=?` 这种），引擎必须把所有候选行都取回上层再丢弃，**回表数量 = 候选行数**。

ICP 把条件下推到存储引擎：
```
Server 层 → Storage Engine 只用索引列过滤后回表 → 返回满足条件的行
```
这样**回表数量 = 最终满足条件的行数**。EXPLAIN 中体现为 `Using index condition`。

生效条件（官方要求全部满足）：
1. 必须是 InnoDB 引擎；
2. 只能对**二级索引**生效（单表扫描的 ICP）；
3. 条件列必须是二级索引的列；
4. 条件必须是等值/范围/IN 这类可下推的谓词（不能是子查询、不能涉及其它表的列）。

开关：`optimizer_switch` 中的 `index_condition_pushdown=on`（默认开启）。
MySQL 8.0 还支持**多表 ICP**（可以引用其它表的列），这比早期版本更灵活。

### 1.7 索引失效的完整清单

| 场景 | 示例 | 为什么失效 | 修复 |
|---|---|---|---|
| **对索引列使用函数** | `WHERE DATE(created_at)='2024-01-01'` | B+ 树按列原值排序，`DATE()` 后的值无序 | 改成范围：`created_at >= '2024-01-01' AND created_at < '2024-01-02'`；或建**函数索引**/生成列 |
| **对索引列做运算** | `WHERE age + 1 = 30` | 同上 | 移到常量侧：`age = 29` |
| **隐式类型转换** | `email = 123`（email 是 varchar） | 列是 VARCHAR 而常量是数字，比较按**数值语义**进行（列值被转成数值），而索引键是按**字符串序**排的 → 无法定位到具体某一条，唯一索引只能被**整棵扫过**。8.0/9.2 **不再必然退化为全表扫描**（不再是 `ALL`/`key=NULL`），但代价是"索引全扫"而非点查 | 让**转换方向变成"常量转列类型"**：参数类型与列类型对齐（应用层传字符串），比较回到字符串语义，索引才能做真正的点查（`type=const`） |
| **字符集/排序规则不一致** | 两表 JOIN 的列一边 utf8mb4 一边 utf8mb4_general_ci | 比较时做字符集转换，无法用索引 | 统一表的字符集与 collation |
| **前导通配符** | `WHERE email LIKE '%@sqlforge.io'` | 索引有序性从左起才成立，前缀未知则无法定位 | 改后缀模糊 + 前缀等值：`email LIKE 'a%@sqlforge.io'`；或全文索引/外部 ES |
| **多列 OR** | `WHERE city='北京' OR age=30` | 单索引无法同时按两个分支定位 | 走 index_merge；或拆成 UNION ALL；或建覆盖两个分支的联合索引 `(city, age)` |
| **`!=` / `<>`** | `WHERE age != 30` | 需要全量扫描才能排除 | 一般场景优化器本就不选它；数据量大时用范围拆分 `age<30 OR age>30`（仍不理想），或业务上换表达 |
| **`NOT IN`** | `WHERE id NOT IN (1,2,3)` | 等价于 `!=`，需全扫 | 改 `NOT EXISTS` 或反连接；注意 `NOT IN` 遇到 NULL 会返回空集 |
| **ORDER BY 方向不一致** | 索引 `(a ASC)`，查询 `ORDER BY a DESC` | MySQL 8.0 支持**反向索引扫描**（Backward Index Scan），**不再失效**，但无法与其他表 join 的顺序合并 | 一般无需处理 |
| **ORDER BY 列不在索引中** | `ORDER BY name` | 需要额外排序 | 建索引，或用覆盖索引让排序在索引上完成 |
| **隐式字符集转换（数字 vs 字符串）** | `WHERE phone = '138...'` vs 列是 bigint | 数字列与字符串比较时把字符串转数字，仍可走索引（转换发生在参数侧）；列是 varchar 时转换发生在**列侧**，索引只能被全扫（`type=index`）而不是点查 | 统一类型 |
| **OR 连接非索引列** | `WHERE indexed_col=? OR unindexed_col=?` | 分支不平衡时优化器会放弃 | 拆 UNION |
| **违反最左前缀** | `WHERE age=30`（索引 `(city,age)`） | 缺最左列 → 无法定位有序区间；不过 8.0.13+ 在**前导列基数很低**时可能走 **skip scan**（本环境 `city` 只有 8 个 distinct 值），这时仍走索引但访问路径更绕 | 调整索引顺序；或确认前导列基数够低时接受 skip scan |
| **范围条件后的列** | `(a,b,c)`，条件 `a=? AND b>? AND c=?` | b 是范围后，c 无序 | 把等值列前移 |
| **`IS NOT NULL`** | `WHERE email IS NOT NULL` | 语义上需要全量判断 | 一般无解 |
| **统计信息失真** | 优化器估算行数严重偏差 | 选错索引 | `ANALYZE TABLE` |
| **强制类型转换的字面量** | `WHERE status = '0'`（status 是 tinyint） | 数字列与字符串常量比较通常可走索引 | 去掉引号 |
| **联合索引中含 OR 且各分支不同列** | 见上 | — | — |

> **重要澄清**：`!=`、`<>`、`NOT IN`、`IS NOT NULL` 并非"索引完全失效"，而是**优化器判定全表扫描代价更低**，因此不选索引。真正的"失效"是**想用而用不了**（函数、前导 %）。而**隐式类型转换在 8.0/9.2 是个"中间态"**：索引还会被用上，但只能全索引扫描（`type=index`）而不是点查——比真失效好，但比正确写法差一个数量级。面试中把这两类分清楚是最常见的失分点。

### 1.8 索引合并（Index Merge）与跳跃扫描（Skip Scan / Jump Scan）

**Index Merge**：当一个查询的条件需要多个索引时，优化器可能把多个索引的结果做并集/交集。

- `Using union`：多个索引结果的 **UNION**（对应 OR）。
- `Using intersect`：多个索引结果的 **INTERSECT**（对应 AND 的部分条件）。
- `Using sort_union`：先对每个分支做 UNION，再排序去重（当 ORDER BY 不在索引上时）。
- 前提：**每个分支单独都能走索引**，否则不会触发。
- 代价：每个索引各扫一次 + 结果集做集合运算，通常比一条好索引慢。

**Jump Scan（跳跃扫描，官方术语 skip scan）**：MySQL 8.0.13 引入。适用于联合索引 `(a,b)` 而查询只用了 `b` 的情况。优化器发现 `a` 的 **distinct 值很少**时，可以对 `a` 的每个取值分别用 `b` 做定位，再合并——相当于"按 a 的取值跳跃扫描"。前提是 `a` 的基数足够低（否则跳的次数太多），EXPLAIN 中体现为 **`Using index for skip scan`**（8.0 的早期文档写作 `Using index for jump scan`，官方已改名为 skip scan，见 MySQL 8.0 手册 "Skip Scan" 一节）。

> 版本差异提示：skip scan 是 8.0.13+ 的能力，8.0 与 9.x 的触发条件可能不同（本环境实测 `users.idx_city_age(city, age)` 在只查 `age` 时会走 skip scan，因为 `city` 只有 8 个 distinct 值），以官方文档为准。

### 1.9 索引设计的四条原则

| 原则 | 说明 | 反例 | 正例 |
|---|---|---|---|
| **区分度（选择性）** | 区分度 = `COUNT(DISTINCT col) / COUNT(*)`，越高越好 | `WHERE status=0`（区分度 1/5） | `WHERE email=?`（区分度接近 1） |
| **覆盖** | 把常用查询的列塞进索引，避免回表 | `SELECT * FROM orders WHERE user_id=?` | `SELECT user_id, created_at, amount FROM orders WHERE user_id=?` |
| **排序（最左 + 等值前置 + 范围后置）** | 让 ORDER BY / GROUP BY 在索引上完成 | `(created_at, status)` 配 `WHERE status=? ORDER BY created_at` | `(status, created_at)` |
| **联合顺序** | 等值列在前、范围列在后；高频列在前；区分度高的在前（但要结合覆盖需求） | `(created_at, user_id)` | `(user_id, created_at)` |

**关于"区分度高的列一定放前面"**：这是常见的过度简化。真正决定顺序的是**查询模式**：如果查询总是 `WHERE status=? ORDER BY created_at`，那么 `status` 必须在前面（等值列前置），哪怕 status 的区分度只有 1/5。正确表述是："在满足查询模式（等值前置、范围后置）的前提下，再考虑区分度与选择性。"

**主键 vs 唯一索引的选择**：

| 维度 | 主键（PRIMARY KEY） | 唯一索引（UNIQUE KEY） |
|---|---|---|
| 数量 | 每表 1 个 | 多个 |
| 是否 NOT NULL | 是（主键强制非空） | 可为 NULL（MySQL 允许多个 NULL） |
| 是否成为聚簇索引 | **是**（无主键时才退化为第一个 NOT NULL 唯一索引） | 否，除非没有主键 |
| 二级索引是否存主键 | 是（所有二级索引都存主键值） | 是 |
| 外键被引用时 | 可被外键引用 | 8.0 起也可被外键引用（需索引前缀匹配） |
| 语义 | 标识一行 | 业务唯一性约束 |

**结论**：优先用自增 BIGINT 做主键；业务唯一性用独立的 UNIQUE 索引表达，不要让业务唯一索引同时承担主键职责。

**主键长度对二级索引体积的影响**：

每一条二级索引记录都携带主键值。主键从 4 字节 INT 换成 8 字节 BIGINT，**每一个二级索引条目都会变大 4 字节**。以 `orders` 100 万行、3 个二级索引为例：

- 每个二级索引约 100 万条记录 → 多占 4MB → 3 个索引多占约 12MB。
- 更糟的情况是主键用 `CHAR(36)` 的 UUID（36 字节 ASCII）：每个二级索引条目多占约 32 字节 → 100 万行 × 3 索引 = 多占约 96MB，且**页内能放的条目数下降**，让整棵二级索引树变高。

这就是"**主键要短、要有序**"的两条硬约束的物理原因。同时也解释了为什么随机 UUID 主键在 InnoDB 里是反模式：长度大 + 无序（页分裂 + 碎片）。

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么把数据放在聚簇索引里，而不是像 MyISAM 那样数据独立存放？** 因为这样能保证"物理相邻"——同一次范围扫描读到的页在磁盘上连续，IO 是顺序的；而且避免二次定位。代价是：同一张表只能有一种物理排序，所以只能有一个聚簇索引。

**为什么二级索引存主键而不是行偏移量？** 行偏移量会因页分裂、页合并而失效（见 `01` 篇）。存主键虽然多一次 B+ 树查找，但永远正确。**代价就是回表**，这个代价只能通过覆盖索引消除，无法从根上避免。

**为什么回表有时很贵、有时几乎免费？** 取决于二级索引返回的主键顺序与聚簇索引物理顺序的相关性。如果查询条件是 `WHERE user_id=?`，主键在二级索引里是升序的，回表基本是顺序读；如果条件是 `WHERE created_at = ?` 且 created_at 索引里主键乱序，回表就是纯随机 IO。**索引的列顺序会同时影响排序和回表效率**——这是联合索引设计要同时考虑排序与覆盖的原因。

**为什么索引不是越多越好？** 每次 DML 都要维护所有索引：插入一条数据要写聚簇索引 + N 个二级索引，写放大是 N+1 倍。索引越多，缓冲池里能缓存的索引页越少，反而可能让原本走索引的查询变慢。所以索引设计的目标是"**用最少的索引覆盖最多的查询**"。

**为什么要有 ICP？** 在没有 ICP 时，过滤条件在 Server 层执行意味着"引擎回表取回所有候选行 → 上层丢弃大部分"。回表是随机 IO，是最贵的动作。ICP 把过滤前移，让回表次数从"候选行数"降到"结果行数"。**ICP 的本质是用"多读一点索引列"换取"少做很多次随机回表"**。

**为什么 `LIKE 'abc%'` 能走索引而 `LIKE '%abc'` 不能？** B+ 树的有序性是字典序，字典序只保证**前缀**能定位到一个连续区间。已知前缀才能二分定位区间；前缀未知则满足条件的记录散落在整棵树里，只能全扫。

## 3. 怎么用 / 边界与退化场景

**边界**

- 单表索引数建议控制在 5~6 个以内；超过后 DML 写放大明显。
- 联合索引的列数不要太多（一般 ≤ 5），列越多索引越宽，页内条目越少。
- 主键用 `BIGINT UNSIGNED` 8 字节即可；`UUID` 类型（16 字节二进制）比 `CHAR(36)` 好但仍不推荐做主键。
- 唯一索引允许 NULL（MySQL 的特殊行为），所以唯一性约束要用 `NOT NULL` 才有意义。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| 区分度低的列建索引 | 优化器直接忽略该索引 | 走索引 + 回表比全表扫描还贵 | 改成联合索引的前导列；或加函数索引 |
| 索引列上套函数 | EXPLAIN 显示全表扫描 | 有序性被破坏 | 改写为范围条件 |
| 隐式类型转换 | 走索引但变成 `type=index` 全索引扫描 | 转换发生在**列侧**，索引键的字符串序与数值语义对不上 | 应用层保证类型一致（传字符串） |
| 写入放大 | 单表 10 个索引，插入 TPS 下降明显 | 每个索引都要维护 | 合并索引；用覆盖索引替代多个单列索引 |
| 统计信息失真 | 优化器选错索引 | `InnoDB` 采样统计过期 | `ANALYZE TABLE`；对大表用 `innodb_stats_persistent_sample_pages` 调采样率 |
| 索引过多导致 Buffer Pool 压力 | 命中率下降 | 索引页挤占内存 | 删无用索引：`sys.schema_unused_indexes` |
| 字符集不一致的 JOIN | 全表扫描 | 转换成本高 | 统一 utf8mb4 + `utf8mb4_0900_ai_ci` |
| ORDER BY 与索引方向/表连接顺序冲突 | `Using temporary; Using filesort` | 排序无法在索引上完成 | 调整联合索引顺序；或减少 join 表数 |
| 回表随机 IO 过大 | 覆盖索引前后耗时差 10 倍 | 缺少覆盖索引 | 建覆盖索引 |

**排查索引是否被用上**

```sql
SELECT object_schema, object_name, index_name, count_star, sum_timer_wait
FROM performance_schema.table_io_waits_summary_by_index_usage
WHERE object_schema='dblab'
ORDER BY count_star ASC;
```

以及 `sys.schema_unused_indexes`（会过滤掉 MySQL 自己用不到的"伪"未使用索引）。

## 4. 动手验证

### 组 1：聚簇索引与二级索引的关系（回表现象）

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SHOW INDEX FROM users;

EXPLAIN SELECT id, name, email, age, city, status, created_at, updated_at
FROM users WHERE id = 1000;

EXPLAIN SELECT name, email FROM users WHERE id = 1000;

EXPLAIN SELECT city, age FROM users WHERE city='北京' AND age=30;

-- 唯一索引的常量查找：命中时是点查(type=const)，不命中时直接判定无匹配
EXPLAIN SELECT id FROM users WHERE email = 'no-such-email@example.com';
"
```

**预期观察**：`SHOW INDEX` 中 `PRIMARY` 的 `Column_name` 为 `id`、`Non_unique=0`；**`uk_email` 也是 `Non_unique=0`**（它是 UNIQUE 索引，`idx_city_age`、`idx_created_at` 才是 `Non_unique=1`），且 `Seq_in_index` 显示 `idx_city_age` 的列顺序为 city → age。第一个 EXPLAIN 的 `key=PRIMARY`、`type=const`；第三个 EXPLAIN 的 `Extra` 含 `Using index`（覆盖索引，不回表）。

最后一条 EXPLAIN 的 `Extra` 是 **`no matching row in const table`**——唯一索引的常量查找一旦确定没有匹配行，**直接判定无匹配、连表都不用扫**，所以**不是 `type=ref`**（`type=ref` 是"等值匹配可能返回多行"的通用情形，用在唯一索引上反而会低估成本）。这条也是判断"唯一索引点查"最直观的信号。

**证明的结论**：聚簇索引唯一且由主键承担；`SELECT 列` 中带 `Using index` 就是覆盖索引（只扫了二级索引，未回表）。

### 组 2：最左前缀的验证

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
EXPLAIN SELECT id FROM users WHERE city='北京';
EXPLAIN SELECT id FROM users WHERE age=30;
EXPLAIN SELECT id FROM users WHERE city='北京' AND age=30;
EXPLAIN SELECT id FROM users WHERE age=30 AND city='北京';
EXPLAIN SELECT name, email FROM users WHERE age=30;
"
```

**预期观察**：第 1 条 `key=idx_city_age`、`key_len=130`（city 的长度）、`type=ref`；第 3、4 条 `key=idx_city_age`、`key_len=131`（city + age）、`type=ref`。

**第 2 条（只查 age）是个陷阱**：9.2 实测**不是** `key=NULL`，而是 `key=idx_city_age`、`type=range`、`key_len=131`、`Extra="Using where; Using index for skip scan"`——因为 `city` 只有 **8** 个 distinct 值、基数足够低，优化器走了 **skip scan（跳跃扫描）**：先按 city 的每个取值跳一次，再用 age 定位。**所以"age 单独用不了 idx_city_age"在本环境复现不出来。**

要复现"age 单独用不了 `idx_city_age`"，请用**需要回表**的查询（第 5 条）：

```sql
EXPLAIN SELECT name, email FROM users WHERE age=30;   -- 实测 type=ALL, key=NULL
```

区别在于：只查 `id` 时 `idx_city_age` 是**覆盖索引**，skip scan 扫出来的候选行不用回表，成本划算；一旦要取 `name`/`email`，每个候选行都要回聚簇索引，skip scan 的代价超过全表扫描，优化器就改为 `type=ALL`、`key=NULL`。**这才是"最左前缀缺失 = 定位不了区间"的真实形态。**

**证明的结论**：联合索引必须**从最左列开始连续使用**才能定位有序区间；`age=30 AND city='北京'` 的书写顺序不影响（优化器会重排条件以匹配索引顺序）。另外要记住：**"用不上索引"和"退化得更厉害"是两件事**——skip scan 是前者（仍走索引，只是访问路径更绕），`type=ALL` 才是后者（索引完全没参与）。

### 组 3：索引失效清单逐条验证

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
-- (1) 函数
EXPLAIN SELECT id FROM orders WHERE DATE(created_at)='2026-01-01';
-- (1b) 等价改写为范围
EXPLAIN SELECT id FROM orders WHERE created_at>='2026-01-01' AND created_at<'2026-01-02';
-- (2) 前导通配符 vs 后缀通配
EXPLAIN SELECT id FROM users WHERE email LIKE '%@sqlforge.io';
EXPLAIN SELECT id FROM users WHERE email LIKE 'user_1%@sqlforge.io';
-- (3) 隐式类型转换
EXPLAIN SELECT id FROM users WHERE email=123;
-- (4) OR 走 index_merge
EXPLAIN SELECT id FROM users WHERE city='北京' OR age=30;
-- (5) != 与 NOT IN
EXPLAIN SELECT id FROM users WHERE age != 30;
-- (6) ORDER BY 方向
EXPLAIN SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC;
"
```

**预期观察**：(1) `key=NULL`（`type=index`，整棵聚簇索引扫一遍）；(1b) `key=idx_status_created`、`type=range`；(2) 前导 `%` → `key=NULL` 全表扫描，`'user_1%@sqlforge.io'` → `key=uk_email`、`type=range`；(3) **`email=123` 不再是全表扫描**：`type=index`、`key=uk_email`、`key_len=514`、`Extra="Using where; Using index"`——唯一索引**仍然被用上了**，但方式是**全索引扫描**而不是点查（`type=const`），机制见 1.7 节与第 5 节追问链；(4) `Extra` 出现 `Using where`（本环境下两个分支都落在 `idx_city_age` 上，优化器**没有**选 index_merge，所以看不到 `Using union`）；(5) 全表扫描；(6) `key=idx_status_created`，`Extra` 含 `Backward index scan` 而**无** `Using filesort`（8.0 的反向索引扫描）。

**证明的结论**：函数、前导 % 是**真失效**；**隐式转换在 8.0/9.2 属于"半失效"——索引还在（`key=uk_email`），但从点查退化成了全索引扫描（`type=index`），所以仍然不应该这么写**；`!=`/`NOT IN` 是**优化器主动放弃**；ORDER BY DESC 在 8.0 下不再导致 filesort。

### 组 4：ICP（索引条件下推）

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT @@optimizer_switch LIKE '%index_condition_pushdown=on%' AS icp_on;

-- ① ICP 生效：created_at 在 idx_user_created 里，区间能在存储引擎层先算出来
EXPLAIN SELECT id, amount, product_id FROM orders
WHERE user_id=100 AND created_at>'2026-01-01';

-- ② 反例：status 不在 idx_user_created 里，存储引擎无从下推
EXPLAIN SELECT id, amount, product_id FROM orders
WHERE user_id=100 AND status=0;
"
```

**预期观察**：`icp_on=1`；①的 `type=range`、`key=idx_user_created`、`Extra="Using index condition"`（`created_at` 是索引列，区间在存储引擎层求值，**只有满足条件的行才回表**）；②的 `Extra` 只有 `Using where`、**没有** `Using index condition`——因为 `status` **不在** `idx_user_created` 里，存储引擎拿不到这个列，下推在物理上就不可能。

> 常见误解：把 `status=0` 写在 `WHERE` 里不等于它能被下推。**ICP 的前提是"过滤条件能用索引列求值"**（见 1.6 节生效条件第 3 条）；条件列不在索引里时，`Extra` 里只会有 `Using where`。

**证明的结论**：ICP 把"能用索引列求值的过滤条件"下推到存储引擎，避免对不满足条件的行做回表；**推不动的条件就别推**——`status` 不在索引里时，只能回表后由 Server 层过滤。

### 组 5：覆盖索引的实际收益

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
-- 覆盖索引：只扫 idx_user_created
EXPLAIN ANALYZE SELECT user_id, created_at FROM orders WHERE user_id=100;
-- 需要回表：额外读聚簇索引
EXPLAIN ANALYZE SELECT user_id, created_at, amount, product_id FROM orders WHERE user_id=100;
-- 全部回表
EXPLAIN ANALYZE SELECT * FROM orders WHERE user_id=100;
"
```

**预期观察**：**`EXPLAIN ANALYZE` 不输出 `Extra` 列**——它给的是**执行树 + `cost=` 估算 + `actual time=… rows=… loops=…` 实际耗时**，和普通 `EXPLAIN` 职责不同（一个看"打算怎么走"，一个看"实际走了多久"）。所以要分两步看：

- **用普通 `EXPLAIN` 看 `Extra`**：三条 SQL 依次是 `Using index` → `NULL`（需要回表）→ `NULL`（需要回表）。
- **用 `EXPLAIN ANALYZE` 看实际访问路径与耗时**：依次输出

  ```
  Covering index lookup on orders using idx_user_created (user_id = 100)  (cost=0.753 rows=5) (actual time=0.0251..0.0362 rows=5 loops=1)
  Index lookup on orders using idx_user_created (user_id = 100)  (cost=1.75 rows=5) (actual time=0.06..0.0624 rows=5 loops=1)
  Index lookup on orders using idx_user_created (user_id = 100)  (cost=1.75 rows=5) (actual time=0.0311..0.0333 rows=5 loops=1)
  ```

  第一条是 **Covering index lookup**（只扫二级索引，不回表），后两条是 **Index lookup**（要回聚簇索引取 `amount`/`product_id`/`*`）。

**注意量级**：本环境 `user_id=100` 只命中 5 行，绝对耗时几乎看不出差别。**覆盖索引的收益随命中行数线性放大**——换成 `status=0`（约 44 万行）再看：

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
EXPLAIN ANALYZE SELECT status, created_at FROM orders WHERE status=0;   -- 覆盖索引
EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0;                   -- 全回表
"
```

实测 `Covering index lookup … actual time=0.895..41.9` 对 `Index lookup … actual time=8.82..512`——**一个数量级的差距**。

**证明的结论**：覆盖索引省掉回表，是数量级优化；`SELECT *` 是覆盖索引的头号杀手。**但面试时要带上前提**：这个量级差距的前提是**命中行数足够多**，否则（像 `user_id=100` 只有 5 行）看起来几乎没差别，别被"测不出来"误导成"覆盖索引没用"。

### 组 6：区分度与索引合并

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT
  (SELECT COUNT(DISTINCT city) FROM users)    / COUNT(*)  AS city_selectivity,
  (SELECT COUNT(DISTINCT age)   FROM users)    / COUNT(*)  AS age_selectivity,
  (SELECT COUNT(DISTINCT email) FROM users)    / COUNT(*)  AS email_selectivity,
  (SELECT COUNT(DISTINCT status) FROM orders)  / COUNT(*)  AS status_selectivity
FROM users;

SELECT * FROM sys.schema_unused_indexes WHERE object_schema='dblab';
"
```

**预期观察**：`email_selectivity` 接近 1，`city_selectivity` 约 1/8，`age_selectivity` 约 1/43，`status_selectivity` 约 1/5。`schema_unused_indexes` 中若某索引未被列出，说明它被使用过（该视图过滤掉了 InnoDB 强制使用的索引）。

**证明的结论**：区分度低的列（status、city）单独建索引价值有限，适合作为联合索引的前导列；区分度高的列（email）才是理想的高价值索引。

## 5. 面试追问链

**Q: 为什么二级索引要存主键？为什么不能存行偏移量？**

行偏移量不稳定：页分裂会把记录移到新页、页合并会把记录移到前页，任何一次页重组都会让之前记录的偏移量失效。要修正就得维护一张映射表，反而更贵。存主键是稳定的（主键不变），代价是多一次 B+ 树查找，这部分代价用覆盖索引来规避。

**Q: 回表是随机 IO 吗？什么时候回表反而是顺序的？**

当二级索引返回的主键在聚簇索引中物理相邻时（比如 `WHERE user_id=?`，主键在索引里升序），回表接近顺序读；如果条件列与主键顺序无关（如 `WHERE created_at=?` 命中大量离散主键），回表是纯随机 IO。**所以索引的列顺序同时决定排序成本和回表成本**。

**Q: 联合索引为什么是"等值列在前、范围列在后"？**

因为 B+ 树的字典序是在**前一个列确定有序**的前提下才由后一个列决定的。`WHERE status=? AND created_at BETWEEN ...` 中 status 等值后，created_at 在该 status 的子树内有序，可以继续收窄区间；反过来 `WHERE created_at BETWEEN ... AND status=?` 中 created_at 是范围，跨范围的所有 status 值混在一起，无法定位。**本质是：范围条件之后，索引列不再全局有序。**

**Q: "区分度高的列放最左" 这句话对吗？**

不完整，甚至经常是错的。真正的优先级是：**① 满足查询模式（等值前置、范围后置、排序复用）→ ② 在此前提下尽量覆盖 → ③ 再考虑区分度**。如果查询总是 `WHERE status=? ORDER BY created_at`，`status` 必须在前，哪怕它的区分度只有 1/5。区分度只在"多个候选列都能等值定位"时用来排序。

**Q: 为什么 `WHERE DATE(created_at)='2024-01-01'` 一定要改写成范围？**

B+ 树的键是**原值**，索引里存的是 `created_at` 的原始时间戳，不是它的函数值。用 `DATE()` 包裹后，MySQL 无法把任意时间戳映射到一个有序区间，只能对每一行计算 `DATE()` 再比较——这与全表扫描的成本几乎一样。改写成 `>= '2024-01-01' AND < '2024-01-02'` 后，左值是原值，右边界是常量，索引区间的左端点可确定，就能定位。

**Q: 隐式转换具体是怎么发生的？规则是什么？**

规则是"**数值与字符串比较时，把字符串转为数值**"（因为字符串在数值语境下有更明确的定义）。所以当列是 VARCHAR、参数是数字时，比较按**数值语义**进行，转换发生在**列侧**——实测 `SELECT COUNT(*) FROM users WHERE email = 0` 命中**全部 20 万行**（`user_N@sqlforge.io` 转成数值就是 0），这就是"列侧被转成数字"的直接证据。

索引是按**字符串序**排的，数值语义下无法定位到具体某一条，于是 8.0/9.2 的表现是：**唯一索引仍会被用上，但只能整棵扫过**——

```
EXPLAIN SELECT id FROM users WHERE email=123;
→ type=index, key=uk_email, key_len=514, Extra="Using where; Using index"
```

**不再是全表扫描（不再是 `ALL` / `key=NULL`），但也不是点查（`type=const`），而是"索引全扫"**。8.0 之前这会直接退化成全表扫描，8.0 起优化器学会了在唯一索引上做常量范围扫描，所以"隐式类型转换必然导致索引失效"这句老话**已经不成立了**。

但**仍然不应该这么写**：正确做法是让**转换方向变成"常量转列类型"**——应用层传字符串参数，比较回到字符串语义，索引才能做真正的点查：

```
EXPLAIN SELECT id FROM users WHERE email='123';
→ Extra="no matching row in const table"   -- 唯一索引常量查找直接判定无匹配，连表都不用扫
```

顺带记住 `type=ref` 的含义：它是"等值匹配**可能返回多行**"的通用情形，用在唯一索引上反而会低估成本；唯一索引的点查是 `type=const`，无匹配时是 `no matching row in const table`。

反过来列是数值类型、参数是字符串时，转换发生在**参数侧**，索引键不变，仍可走索引（代价是一次常量转换）。**结论：字符串列必须用字符串参数查询。**

**Q: `!=` 到底算不算索引失效？**

不算"失效"，算"优化器基于成本判断不划算"。`WHERE age != 30` 要得到全部 age 不等于 30 的行，走索引需要扫过大部分索引 + 大量回表，比直接全表扫描（顺序 IO）更贵，所以优化器放弃索引。真正的"失效"是**用不了**（函数、前导 %、隐式转换）。面试时把这两类分清楚，是区分"背过"和"懂了"的分水岭。

**Q: 什么是索引合并？什么情况下它比一条好索引更快？**

Index Merge 是优化器把多个索引的结果做 UNION（OR）或 INTERSECT（部分 AND）。它更快的前提是：每个分支的索引区分度都很高（每个分支只扫很少的行）。典型场景是 `WHERE email=? OR uk_id=?` 这种"两个高区分度唯一索引的 OR"。反例是 `WHERE city=? OR age=?`——两个分支都是低区分度大范围扫描，Union 的结果集接近全表，还不如一条联合索引。

**Q: 覆盖索引是不是越多越好？**

不是。覆盖索引会加宽二级索引 → 每个索引页能放的条目变少 → 索引树变高、文件变大 → Buffer Pool 里索引页占比上升。正确的做法是：**先做最核心的几个查询的覆盖索引（通常 1~3 个），而不是给所有查询都做覆盖**。MySQL 8.0 没有官方的"索引建议"功能，8.0.16+ 可以在 `EXPLAIN` 后用 `EXPLAIN ANALYZE` 配合 `EXPLAIN FORMAT=JSON` 看 `cost_info` 估算成本。

**Q: 为什么说"索引是拿写放大换读性能"？**

每条 INSERT 要维护聚簇索引 + 所有二级索引（写放大 = 索引数 + 1）；DELETE/UPDATE 同样。对于"写多读少"的系统（如日志表、流水表），索引带来的收益可能抵不过写入损耗。OLTP 表的索引数量要严格控制，**只对真正的查询路径建索引**。

**Q: 什么是 ICP？和覆盖索引有什么区别？**

覆盖索引是"查询需要的列都在索引里，完全不用回表"；ICP 是"索引里没有全部需要的列，但可以把部分**过滤条件**下推到存储引擎，先过滤再回表，减少回表次数"。ICP 不减少读的行数（最终还是要回表取数据），但减少了**回表的次数**——只在最终满足条件的行上回表。8.0 之前 ICP 只支持单表，8.0 之后支持多表（可引用其它表的列）。

## 6. 推导 / 手写题

### 题 1：给定查询集合，为 `orders` 设计最优索引集合

**题目**：`orders(id, user_id, product_id, amount, status, created_at)`，现有索引 `PRIMARY(id)`、`idx_user_created(user_id, created_at)`、`idx_status_created(status, created_at)`、`idx_product(product_id)`。现有高频查询：

- Q1 `SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20`
- Q2 `SELECT * FROM orders WHERE status=? AND created_at BETWEEN ? AND ?`
- Q3 `SELECT COUNT(*) FROM orders WHERE product_id=? AND status=?`
- Q4 `SELECT * FROM orders WHERE created_at BETWEEN ? AND ? ORDER BY id`

要求：给出改造方案，并说明每个方案省掉了什么代价。

> **解题思路**
>
> 1. **Q1**：走 `idx_user_created`，但 `SELECT *` 需要回表取 amount/product_id/status，且 ORDER BY DESC 方向与索引相反（8.0 可反向扫描，但无法与其它表 join 合并）。回表的主键来自 (user_id, created_at) 索引内，主键升序 → 回表接近顺序，可接受。**方案：加覆盖索引 `(user_id, created_at, amount, product_id, status)`**，但索引会明显变宽。权衡：若 Q1 是最高频且 Q1 返回行数不大（20 行），加覆盖索引收益高；否则维持现状。
> 2. **Q2**：走 `idx_status_created`，`status` 等值 + `created_at` 范围，完全命中索引顺序，**无需排序**。已是最优。
> 3. **Q3**：`COUNT(*)` + `product_id` 等值 + `status` 等值。现有 `idx_product` 只覆盖 product_id，需要回表拿 status → 不划算。**方案：加 `idx_product_status(product_id, status)`**，成为覆盖索引，`Extra=Using index`，回表次数为 0。也可以直接统计 `status` 的分布（见 07 篇"COUNT 优化"）。
> 4. **Q4**：`created_at` 范围但 `created_at` **不在任何索引的最左列**（`idx_status_created` 的最左是 status），所以会全表扫描。**方案：加 `idx_created_at(created_at)`**（注意 `users` 表已有同名的 `idx_created_at`，`orders` 没有）。如果 Q4 是"按时间做批处理"的 ETL 型查询，更好的做法是**分区表按 created_at 做 RANGE 分区**，让查询能分区裁剪。
> 5. **最终索引集合**：`PRIMARY(id)` + `idx_user_created(user_id, created_at)` + `idx_status_created(status, created_at)` + `idx_product(product_id)` + `idx_product_status(product_id, status)` + `idx_created_at(created_at)`。
> 6. **代价核算**：新增 2 个索引 → 每次 INSERT 的写放大从 4 变 6。**必须用 `sys.schema_unused_indexes` 定期回收**。这就是"索引不是越多越好"的量化体现。

### 题 2：手写「最左前缀 + 范围中断 + ICP」三者的联合判断

**题目**：索引 `idx(a, b, c, d)`，字段类型 `a INT, b VARCHAR(32), c DATETIME, d TINYINT`。判断下列查询能否用到索引的哪些列、能用到哪些列做范围定位、能否下推、以及是否需要回表。

- (1) `WHERE a=1 AND b='x' AND c>'2024-01-01' AND d=2`
- (2) `WHERE a=1 AND c>'2024-01-01' AND d=2`
- (3) `WHERE b='x' AND c='2024-01-01'`
- (4) `SELECT a,b,c,d FROM ... WHERE a=1`

> **解题思路**
>
> 1. **(1) 定位范围到 `a, b, c`**：`a` 等值定位，`b` 等值继续收窄，`c` 范围定位到区间边界；`d` 在范围列之后 → **d 不能用于区间收窄**。所以扫描区间是 `[a=1, b='x', c>'2024-01-01'...]` 这一段，`d=2` 只能作为 ICP 条件下推或回表后过滤。最终要取的行来自聚簇索引 → **需要回表**（除非把 d 也放进索引做覆盖）。
> 2. **(2) 定位范围只到 `a`**：`b` 缺失 → 无法继续定位；`c` 虽在索引里但前面缺 `b`，所以 `c` 只能做 ICP 条件下推（`c` 是索引列，满足 ICP 前提）。扫描区间是所有 `a=1` 的记录，**扫描量大但回表少**（靠 ICP 把 `c` 过滤前移）。这是 ICP 最有价值的场景。
> 3. **(3) 完全无法定位**：`b` 是非最左列，无法作为区间起点 → 优化器只能全表扫描；`c` 的过滤在扫描后进行。
> 4. **(4) 是覆盖索引**：`a,b,c,d` 全在索引中 → `Extra=Using index`，**不回表**，`d` 甚至可以是索引的最后一列而不影响定位（因为没有过滤条件需要它定位）。
> 5. **通用口诀**：等值列可以连续向右延伸定位；遇到第一个范围列（含 `>`, `<`, `BETWEEN`, `IN`）后，**它本身可用于定位边界，但再往右的列只能过滤不能定位**；缺失的最左列会让后面所有列丧失定位能力。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 二级索引存什么 | "二级索引叶子节点存行的物理地址" | 存**主键值**；行偏移量会因页分裂/合并失效 | |
| 回表 | "回表就是再查一次主键索引，必然很慢" | 是否慢取决于主键在聚簇索引中是否物理相邻；`WHERE user_id=?` 的回表接近顺序读 | |
| 覆盖索引判定 | "EXPLAIN 出现 Using where 就是没走索引" | `Using where` 是"索引结果还要再过滤"；`Using index` 才是覆盖索引（不回表） | |
| `Using index` | "Using index 表示用了索引" | 它特指**覆盖索引**；单纯走索引但要回表时不会有这个标记 | |
| 最左前缀 | "联合索引必须包含最左列才能用" | 缺最左列时**不能定位区间**，但后续列仍可作为 ICP 条件下推 | |
| 范围中断 | "范围条件后面的列完全用不上" | 范围列本身仍可用于定位边界，其后的列只能过滤不能收窄区间 | |
| 索引失效 | "`!=` 会导致索引失效" | `!=`/`NOT IN` 是**优化器成本判断放弃**，属于"用不上但能全扫"，与函数、前导 % 的真失效不同 | |
| 隐式转换 | "参数类型不一致索引就一定失效" | 8.0/9.2 **不再必然退化为全表扫描**：实测 `email=123` 是 `type=index` + `key=uk_email`（索引全扫），不是 `ALL`/`key=NULL`；但仍不是点查（`type=const`），**依然不该这么写**。转换方向是"数值与字符串比较时把字符串转为数值"，所以**让常量与列类型对齐**（传字符串）才能拿到点查 | |
| ORDER BY DESC | "索引只能升序，ORDER BY DESC 一定 filesort" | MySQL 8.0 支持**反向索引扫描**，单表 ORDER BY DESC 通常不再 filesort（跨表 join 时仍可能） | |
| 区分度优先 | "区分度高的列一定要放联合索引最左" | 查询模式（等值前置、范围后置、排序复用）优先于区分度 | |
| 主键选择 | "业务唯一索引直接当主键最好" | 主键要**短且有序**；业务唯一性用独立 UNIQUE 索引表达，避免 UUID 主键带来的长度与页分裂问题 | |
| 覆盖索引 | "覆盖索引越多越好" | 覆盖索引加宽二级索引，增大体积并挤占 Buffer Pool，应优先做最高频查询的覆盖 | |
| OR | "OR 一定导致索引失效" | 每个分支都走索引时优化器可能用 index_merge；否则会退化为全表扫描 | |
| 索引数量 | "索引越多查询越快" | 每个索引都要在 DML 时维护，写放大 = 索引数 + 1，读多写少才划算 | |
| ICP | "ICP 是覆盖索引的别名" | ICP 把**过滤条件**下推减少回表次数；覆盖索引是**完全不回表** | |
| 跳跃扫描 | "MySQL 支持不带最左列走联合索引" | 8.0.13+ 的 **skip scan**（官方术语，旧的 `jump scan` 已改名）要求**前导列基数很低**（本环境 `city` 只有 8 个 distinct 值），不是任意情况都能用；覆盖索引时反而更划算 | |
| 统计信息 | "索引没走就是索引建错了" | 先看 `EXPLAIN` 的 `rows` 估算与实际行数是否吻合，偏差大说明统计信息失真，先 `ANALYZE TABLE` | |
| 函数索引 | "MySQL 不能对函数建索引" | 8.0.13+ 支持**函数索引**（`CREATE INDEX ... ((expr))`），也可建生成列再对生成列建索引 | |
| ORDER BY 走索引 | "ORDER BY 的列在索引里就一定不排序" | 还要求**排序方向与索引一致（或可反向扫描）且没有跨表 join 打断顺序** | |
