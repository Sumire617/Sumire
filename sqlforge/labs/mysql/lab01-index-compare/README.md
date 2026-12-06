# Lab 01：索引对比与执行计划

## 一、这个实验要证明什么

1. **索引不是万能的**：给低区分度列建索引可能让优化器直接放弃它；索引把「全表扫描」换成「索引扫描 + 大量回表」，某些场景反而更慢。
2. **索引失效是可复现的**：对列套函数、隐式类型转换、OR 混用、前导 `%`、`ORDER BY` 方向不一致，优化器都会**换上一条更贵的路**（放弃索引、退化成全表扫描 / 全索引扫描 / filesort）——每一种都能用 EXPLAIN 抓现行。
3. **覆盖索引省的是回表，不是「查得更准」**：列都在二级索引里时，Extra 出现 `Using index`；一旦要索引之外的列，回表就回来了。
4. **EXPLAIN 要读四列**：`type`（访问方式）、`key`（实际用了谁）、`rows`（预估扫多少行）、`Extra`（过滤/排序/回表在哪一步发生）。`rows` 是估算，`EXPLAIN ANALYZE` 才是真实耗时。
5. **最左前缀是可验证的**：`key_len` 会告诉你索引到底用到了第几列。

> 本实验会在 `users` / `orders` 上**临时建索引**。所有临时索引名统一前缀 `idx_lab_`，第 6 节的清理段必须执行，否则污染共享环境。

---

## 二、前置条件

### 2.1 环境

```bash
# 主库（实验全部在主库做；3308 从库只读，且 DDL 会同步过去）
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

Windows PowerShell（`mysql.exe` 未进 PATH 时用全路径）：

```powershell
& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

一键执行单条 SQL（bash / PowerShell 均可，PowerShell 换全路径即可）：

```bash
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SELECT VERSION(); SELECT COUNT(*) FROM users; SELECT COUNT(*) FROM orders;"
```

### 2.2 数据量基线（先记下来，后面对比用）

```sql
SELECT
  (SELECT COUNT(*) FROM users)  AS users_rows,
  (SELECT COUNT(*) FROM orders) AS orders_rows,
  (SELECT COUNT(DISTINCT age) FROM users) AS age_card,
  (SELECT COUNT(DISTINCT city) FROM users) AS city_card,
  (SELECT COUNT(DISTINCT amount) FROM orders) AS amount_card;
```

**预期观察**：`users_rows=200000`，`orders_rows=1000000`，`age_card≈43`，`city_card=8`，`amount_card` 接近 100000（区分度高）。

**这个观察证明了什么**：只有先知道「列的区分度」，才能判断「建索引有没有意义」。`city` 只有 8 个取值，给它单独建索引几乎必然是低效索引。

### 2.3 窗口约定

- **窗口 A**：执行 DDL、EXPLAIN、EXPLAIN ANALYZE 的主窗口。
- **窗口 B / C**：观察窗口（对照实验、对比耗时），可先不开，用到时再开。

打开第二个窗口：

```bash
# bash / PowerShell 均可
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab
```

---

## 三、步骤

### 步骤 1：摸清地形——有哪些索引、字段是什么类型

**操作命令**（窗口 A）：

```sql
SHOW CREATE TABLE users\G
SHOW CREATE TABLE orders\G
SHOW INDEX FROM users;
SHOW INDEX FROM orders;
```

**预期观察**：
- `users`：`PRIMARY(id)`、`uk_email(email)`、`idx_city_age(city,age)`、`idx_created_at(created_at)`。
- `orders`：`PRIMARY(id)`、`idx_user_created(user_id,created_at)`、`idx_status_created(status,created_at)`、`idx_product(product_id)`。
- **关键点**：`users.age`、`users.name`、`users.status`、`orders.amount` **都没有索引**——这几个就是后面实验的「对照组」。

**这个观察证明了什么**：索引失效实验的 5 个场景里，有 3 个要靠「故意不给列建索引」来构造；如果表上已经有索引，第 6~10 步的实验就做不出来。

### 步骤 2：全表扫描基线——一条没有索引可用的查询

**操作命令**（窗口 A）：

```sql
EXPLAIN SELECT id, name, email, age, city, status, created_at
FROM users
WHERE age = 30;
```

**预期观察**：

| 列 | 预期值 |
|---|---|
| `type` | `ALL` |
| `possible_keys` | `NULL` |
| `key` | `NULL` |
| `rows` | ≈ 200000 |
| `filtered` | ≈ 0.02 |
| `Extra` | `Using where` |

**这个观察证明了什么**：`type=ALL` 是「优化器认为没有更便宜的路径」，不是「SQL 写得烂」的必然。`rows=200000` 说明代价模型预估要扫全表；`filtered=0.02` 说明它知道只有约 2% 的行会通过过滤，但没有可用索引就只能硬扫。

### 步骤 3：给 100 万行的表建索引——`orders.amount`

**操作命令**（窗口 A）：

```sql
-- 建索引前
EXPLAIN SELECT COUNT(*) FROM orders WHERE amount > 5000;

-- 建索引（1 百万行，可能耗时几秒；记下实际耗时）
CREATE INDEX idx_lab_amount ON orders (amount);

-- 建索引后
EXPLAIN SELECT COUNT(*) FROM orders WHERE amount > 5000;
```

**预期观察**：同一查询，索引前 `type=ALL / key=NULL / rows≈1000000`；索引后 `type=range / key=idx_lab_amount / rows` 降到万级甚至更少，`Extra` 出现 `Using where` 或 `Using index condition`。

**这个观察证明了什么**：索引把「要访问的数据量」直接压下去。面试里问「索引有什么用」，答案不是「快了」，而是「**同样的谓词，能少访问多少行**」。

### 步骤 4：Handler 计数器——把「扫了多少行」变成硬数字

**操作命令**（窗口 A）：

```sql
-- 方案 A：先删掉索引，量一次全表扫描
DROP INDEX idx_lab_amount ON orders;
FLUSH STATUS;
SELECT COUNT(*) FROM orders WHERE amount > 5000;
SHOW SESSION STATUS LIKE 'Handler_read%';

-- 方案 B：建回索引，量一次索引扫描
CREATE INDEX idx_lab_amount ON orders (amount);
FLUSH STATUS;
SELECT COUNT(*) FROM orders WHERE amount > 5000;
SHOW SESSION STATUS LIKE 'Handler_read%';
```

**预期观察**：方案 A 里 `Handler_read_next` / `Handler_read_rnd_next` 接近 100 万；方案 B 里 `Handler_read_key` / `Handler_read_next` 只有几万。

**这个观察证明了什么**：`EXPLAIN` 的 `rows` 是**估算**，`Handler_read_*` 是**服务器真实计数**。生产上排查慢 SQL，看的是 handler 计数和 slow log，不是 EXPLAIN 的估算值。

### 步骤 5：覆盖索引 vs 回表——`Using index` 到底意味着什么

**操作命令**（窗口 A）：

```sql
-- Q1 覆盖索引：city、age 都在 idx_city_age 里
EXPLAIN SELECT city, age FROM users WHERE city = '北京';

-- Q2 需要回表：name 不在 idx_city_age 里
EXPLAIN SELECT city, age, name FROM users WHERE city = '北京';

-- Q3 回表 + 行上过滤：status 只能拿到行之后再判断
EXPLAIN SELECT city, age, name FROM users WHERE city = '北京' AND status = 1;

-- 用 EXPLAIN ANALYZE 看真正的执行树（8.0.18+）
EXPLAIN ANALYZE SELECT city, age FROM users WHERE city = '北京';
EXPLAIN ANALYZE SELECT city, age, name FROM users WHERE city = '北京';
```

**预期观察**：
- Q1 的 `Extra` 出现 `Using index`，且没有回表迹象。
- Q2 的 `Extra` **不再出现** `Using index`（8.0 下通常是空或 `Using where`；**以你实测为准**）。
- Q3 的 `Extra` 出现 `Using where`——说明过滤动作发生在**拿到行之后**。
- `EXPLAIN ANALYZE` 输出树里（9.2 实测）：覆盖索引那条是 `-> Covering index lookup on users using idx_city_age (city = '北京')`；回表那条是 `-> Index lookup on users using idx_city_age (city = '北京')`——**9.2 的执行树里没有单独的 `Table lookup on ... using PRIMARY` 这一层**，区别体现在 `Covering index lookup` 与 `Index lookup` 的措辞上；而且 **`EXPLAIN ANALYZE` 不输出 Extra 列**（Extra 要用普通 `EXPLAIN` 看）。**判断是否回表，看执行树里有没有额外的回表访问节点。**

**这个观察证明了什么**：`Using index` 的含义是「查询需要的列全在索引里，不用回聚簇索引」；`Using where` 的含义是「索引只帮到这里，剩余条件要等拿到行才能判断」。**覆盖索引 = 把回表这一跳省掉**，这是「加宽索引」而不是「多建一个索引」。

> 版本差异提示：5.7 与 8.0 的 `Extra` 措辞不完全一致。8.0.13+ 额外用 `Backward index scan` 标识反向索引扫描。**把两个版本的输出抄到结论表里，本身就是一次有价值的对照。**

### 步骤 6：最左前缀（一）——`(city, age)` 能用几列，看 `key_len`

**操作命令**（窗口 A）：

```sql
EXPLAIN SELECT city, age FROM users WHERE city = '北京';
EXPLAIN SELECT city, age FROM users WHERE city = '北京' AND age = 30;
EXPLAIN SELECT city, age FROM users WHERE age = 30;

-- 追加：需要回表时，skip scan 失效 → 退化为全表扫描
EXPLAIN SELECT name, email FROM users WHERE age = 30;
```

**预期观察**：
- 第 1 条：`key=idx_city_age`，`key_len≈130`（utf8mb4 的 `VARCHAR(32)` = 32×4 + 2 字节长度前缀），`Extra=Using index`。
- 第 2 条：`key_len≈131`（多出 `age` 的 1 字节）。
- 第 3 条（9.2 实测）：**并不是** `key=NULL / type=ALL`，而是 `type=range`、`key=idx_city_age`、`key_len=131`、`Extra=Using where; Using index for skip scan`——`city` 只有 8 个取值，优化器用 **skip scan**（先枚举 `city` 的低基数取值，再在每段里对 `age` 定位）把索引用上了。
- 第 4 条（追加）：想复现「`age` 单独查用不上索引」，就换成**需要回表**的查询：`type=ALL`、`key=NULL`、`possible_keys=NULL`（skip scan 只能用在覆盖索引上，因为回表会让「枚举 city」的优势荡然无存）。

**这个观察证明了什么**：联合索引不是「两个独立索引捆一起」，而是一棵**按 `(city, age)` 排序**的 B+ 树。跳过分隔列去查 `age`，树上的排序对 `age` 无效，**要回表时只能用全表扫描兜底**（9.2 的 skip scan 是个例外：它能在**覆盖索引**上枚举低基数的 `city` 来继续用索引）。`key_len` 是你判断「用到了第几列」的硬证据。

### 步骤 7：最左前缀（二）——建一个顺序相反的索引做对照

**操作命令**（窗口 A）：

```sql
-- 反序索引：(age, city)，让 age 成为最左列
CREATE INDEX idx_lab_age_city ON users (age, city);

EXPLAIN SELECT id FROM users WHERE age = 30;
EXPLAIN SELECT id FROM users WHERE age = 30 AND city = '北京';

-- 清理这个临时索引
DROP INDEX idx_lab_age_city ON users;
```

**预期观察**：同样查 `age=30`，这次 `key=idx_lab_age_city`、`type=ref`、`rows` 降到几千。

**这个观察证明了什么**：**「`age` 走不了索引」不是 `age` 这列的问题，是「`age` 不是最左列」的问题。**索引失效的第一类根因永远是「顺序」，不是「列本身」。

### 步骤 8：索引失效场景 1——对列使用函数

**操作命令**（窗口 A）：

```sql
-- 失效：函数包裹了索引列
EXPLAIN SELECT id, city FROM users WHERE DATE(created_at) = '2025-01-01';

-- 有效：改成范围条件，索引列保持裸奔
EXPLAIN SELECT id, city FROM users
WHERE created_at >= '2025-01-01 00:00:00' AND created_at < '2025-01-02 00:00:00';
```

**预期观察**：第 1 条 `type=ALL / key=NULL`（`idx_created_at` 存在却用不上）；第 2 条 `type=range / key=idx_created_at`。

**这个观察证明了什么**：B+ 树索引存的是**列值的排序结果**，不是列值本身。`DATE(created_at)` 算出来的东西没有顺序，只能逐行算——优化器唯一能做的就是全表扫描。**正确的写法是「把函数移到常量一侧」**。

### 步骤 9：索引失效场景 2——隐式类型转换（9.2 实测：索引没「失效」，但退化成了全索引扫描）

**操作命令**（窗口 A）：

```sql
-- 方向一：数字列 vs 字符串常量 → 常量被转成数字，索引仍然可用
EXPLAIN SELECT id FROM users WHERE id = '1';

-- 方向二：字符串列 vs 数字 → 按数值比较，列的值被转成数字
EXPLAIN SELECT id FROM users WHERE email = 123;

-- 方向二的最狠证据：所有 email 转成数字都是 0，于是「全命中」
EXPLAIN SELECT id FROM users WHERE email = 0;
SELECT COUNT(*) FROM users WHERE email = 0;          -- 预期 200000（全部）

-- 对照：字符串列 vs 字符串常量 → 索引可用（无匹配时走 const table）
EXPLAIN SELECT id FROM users WHERE email = '123';

-- 亲眼看转换方向（'abc' 与数字比较时被转成 0，'123abc' 则取数字前缀 123）
SELECT 'abc' = 0 AS abc_eq_zero, '123' = 123 AS str_eq_num, 123 = '123abc' AS num_eq_prefix;
```

**预期观察**（9.2 实测）：
- `id = '1'`：`key=PRIMARY`、`type=const`，**索引用上了**（常量被转成列的类型，是点查）。
- `email = 123`：`type=index`、`key=uk_email`、`key_len=514`、`Extra=Using where; Using index`——**索引仍然被用上了**，但不是点查（不是 `type=const`），而是**全索引扫描**；结果 **0 行**。
- `email = 0`：计划与上一条相同（`type=index` / `key=uk_email`），但 **命中 200000 行（全部）**——因为 `'user_N@sqlforge.io'` 转成数字就是 `0`。
- `email = '123'`：`key=uk_email`，实测 `Extra=no matching row in const table`（**不是** `type=ref`）。
- `'abc' = 0` 返回 `1`；`123 = '123abc'` 返回 `1`（字符串只取数字前缀）。

**这个观察证明了什么**：**数字常量 vs VARCHAR 列 → 按数值比较，列被转换成数字**——这才是隐式转换的根因，`email = 0` 命中全部 20 万行就是这个原因（所有 email 转成数字后都是 0）；`email = 123` 命中 0 行同理：没有任何 email 能转成 123。**8.0 起优化器仍可在唯一索引上做常量范围扫描（`type=index`），不再必然退化为全表扫描**，但代价是**全索引扫描**而不是点查（`type=const`）——所以这种写法**仍然不该这么写**。

> 如果你的 MySQL 版本给出的 `EXPLAIN` 与上面不同（例如优化器对某条常量做了额外处理），**以实测为准并把差异记进结论表**——「官方说法 vs 实测」本身就是一次有价值的对照，不同 8.0 / 9.x 小版本在常量折叠与索引扫描策略上并不完全一致。

### 步骤 10：索引失效场景 3——OR 混用

**操作命令**（窗口 A）：

```sql
-- 分支一：两个分支都有可用索引（但都是低区分度）
EXPLAIN SELECT id FROM orders WHERE user_id = 1 OR status = 2;

-- 分支二：其中一个分支没有可用索引（amount 无索引）
EXPLAIN SELECT id FROM orders WHERE user_id = 1 OR amount > 5000;

-- 分支三（对照）：两个分支都是高区分度的唯一索引 → 优化器会选 index_merge
EXPLAIN SELECT id FROM users WHERE email = 'user_1@sqlforge.io' OR id = 1;
```

**预期观察**：
- 第 1 条：**本例优化器并没有选 index_merge**（成本太高）：实测 `type=ALL`、`key=NULL`、`possible_keys=idx_user_created,idx_status_created`、`Extra=Using where`、`rows≈1000000`。
- 第 2 条：`type=ALL`、`key=NULL`。
- 第 3 条（对照）：`type=index_merge`、`key=uk_email,PRIMARY`、`Extra=Using union(uk_email,PRIMARY); Using where`。

**这个观察证明了什么**：`OR` 本身不必然导致索引失效，**但 index merge 也不是「每个分支都有索引就一定用」**——第 1 条两个分支明明都有索引，优化器仍选了全表扫描（100 万行、两个分支选择性都低，合并的代价高于直接扫）。真正触发 index merge 的条件是**合并后要访问的行数显著少于各分支单独扫的行数**（第 3 条：两个分支各只命中 1 行）。至于「只要有一个分支没有索引可用，整条语句就退化成全表扫描」——9.2 实测第 1、2 条都是 `type=ALL`，但**这是成本模型的结论，不是 OR 的语法必然**。**「用了 OR 就一定不用索引」和「每个分支都有索引就一定走 index merge」，这两句话都是半真半假。**

### 步骤 11：索引失效场景 4——前导 `%`

**操作命令**（窗口 A）：

```sql
-- 失效：前导通配符
EXPLAIN SELECT id FROM users WHERE email LIKE '%@sqlforge.io';

-- 有效：后缀通配符 → 范围扫描
EXPLAIN SELECT id FROM users WHERE email LIKE 'user_1@%';

-- 另一条经典失效：左边被 OR 撑开
EXPLAIN SELECT id FROM orders WHERE product_id = 1 AND user_id = 1 AND created_at > '2025-01-01';
```

**预期观察**：第 1 条 `type=ALL`、`key=NULL`；第 2 条 `type=range`、`key=uk_email`。第 3 条走 `idx_user_created`（`user_id` 等值 + `created_at` 范围）而不是 `idx_product`。

**这个观察证明了什么**：`LIKE '%x'` 的模式串没有前缀，**无法确定 B+ 树里的起点**，只能全扫；`'x%'` 则能定位到有序区间。**索引失效的本质永远是「无法利用有序性定位」**，不是因为「用了 LIKE/OR/函数」这些表面语法。

### 步骤 12：索引失效场景 5——ORDER BY 方向不一致

**操作命令**（窗口 A）：

```sql
-- 全同向：能用索引排序
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC, age ASC;

-- 全反向：也能用索引（反向扫描）
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city DESC, age DESC;

-- 混合方向 + 单列常量：9.2 实测仍是 Backward index scan，没有 filesort
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC, age DESC;

-- 真正触发 filesort：混合方向排序且没有等值条件（排序键方向与索引不一致）
EXPLAIN SELECT id FROM users ORDER BY city ASC, age DESC;

-- 不在最左列上排序：排序键用不上索引
EXPLAIN SELECT id FROM users ORDER BY age;

-- 单列索引的反向排序（orders.idx_status_created）
EXPLAIN SELECT id FROM orders WHERE status = 1 ORDER BY created_at DESC;
```

**预期观察**：
- 第 1 条：`Extra` 出现 `Using index`，**没有** `Using filesort`。
- 第 2 条：`Extra` 出现 `Using index` + `Backward index scan`，仍然没有 filesort。
- 第 3 条：**9.2 实测没有 filesort**——`type=ref`、`key=idx_city_age`、`Extra=Backward index scan; Using index`。因为 `city` 已被等值条件钉成单值，剩下的只是对 `age` 排序，反向扫一遍索引即可。
- 第 4 条（**这才是真正的 filesort**）：`type=index`、`key=idx_city_age`、`Extra=Using index; Using filesort`——没有等值条件时，索引只能正着扫，提供不了 `city ASC, age DESC` 这个顺序，只能把行捞出来再排。
- 第 5 条：`type=ALL` + `Using filesort`。
- 第 6 条：`key=idx_status_created`、`Using index` + `Backward index scan`。

**这个观察证明了什么**：索引能提供排序，前提是**扫描方向和索引的物理顺序一致（或完全相反）**。第 3 条为什么不用 filesort？因为 `city` 被等值条件钉成单值，只需对 `age` 排序。**真正触发 filesort 的是「排序键的方向无法沿索引得到」**（第 4 条：混合方向 + 无等值条件）。**MySQL 8.0 支持真正的降序索引**（`KEY idx (a ASC, b DESC)`），本实验的表没建，可以自己建一个验证：

```sql
CREATE INDEX idx_lab_city_age_desc ON users (city ASC, age DESC);
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC, age DESC;
DROP INDEX idx_lab_city_age_desc ON users;
```

### 步骤 13：EXPLAIN ANALYZE——真实耗时对比

**操作命令**（窗口 A）：

```sql
-- 1) 全表扫描的真实耗时
EXPLAIN ANALYZE SELECT COUNT(*) FROM orders WHERE amount > 5000;

-- 2) 索引范围扫描的真实耗时
EXPLAIN ANALYZE SELECT COUNT(*) FROM orders WHERE user_id = 1 AND created_at >= '2025-01-01';

-- 3) 覆盖索引 vs 回表的真实耗时
EXPLAIN ANALYZE SELECT city, age FROM users WHERE city = '北京';
EXPLAIN ANALYZE SELECT city, age, name FROM users WHERE city = '北京';
```

**预期观察**：
- 输出是树形结构，每行带 `actual time=... rows=... loops=...`；`loops=1` 的 `actual time` 是单次耗时。
- 第 1 条的 `rows` 量级 100 万，第 2 条只有几十到几千。
- 第 3 组里覆盖索引那条是 `Covering index lookup on users using idx_city_age`，回表那条是 `Index lookup on users using idx_city_age`——**9.2 的执行树里没有单独的 `Table lookup` 层**，有没有回表看树里是否出现了额外的回表访问节点；`EXPLAIN ANALYZE` 也不输出 Extra 列。

**这个观察证明了什么**：`EXPLAIN` 的 `rows` 是**估算**，`EXPLAIN ANALYZE` 的 `rows` 是**实际值**，两者差得远时说明**统计信息过期**（`ANALYZE TABLE users;` 更新）。线上排慢 SQL 的正确姿势是：EXPLAIN 看计划 → EXPLAIN ANALYZE 看真实耗时 → 对比估算与实际的差距 → 决定是否更新统计信息。

---

## 四、结论（自己填，别抄我的）

| 观察到的现象 | 我原本以为 | 实际结论 | 是否推翻了我的认知 |
|---|---|---|---|
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |
|  |  |  |  |

> 建议至少填满前 8 行；每行都要能对应到「步骤 N」。

---

## 五、延伸追问

1. `idx_city_age(city, age)` 和 `idx_age_city(age, city)` 在 `WHERE city='北京' AND age=30` 上表现一样吗？在 `WHERE age=30` 上呢？写 20 字说明为什么。
2. `SELECT * FROM users WHERE city='北京'` 和 `SELECT id, name FROM users WHERE city='北京'` 的回表次数分别是多少？用 `EXPLAIN ANALYZE` 的输出说明。
3. 联合索引 `(a,b,c)` 上，`WHERE a=1 AND c=3` 能用到 `c` 吗？`WHERE a=1 AND b=2 AND c>3` 能用到吗？分别说明 B+ 树上的定位过程。
4. 覆盖索引是不是意味着「以后这个查询都很快」？什么情况下覆盖索引反而更慢？
5. MySQL 8.0 的 `EXPLAIN` 和 `EXPLAIN ANALYZE` 会真的执行查询吗？对一个 `UPDATE` 语句用 `EXPLAIN ANALYZE` 会有什么后果？
6. 为什么「给每个查询字段都建单列索引」通常比「建一两个合适的联合索引」更差？用 `rows` 和 `possible_keys` 说。
7. 本实验里 `users.status` 有 3 个取值、`users.age` 有 43 个取值。给这两列建单列索引，优化器会选吗？你怎么在不建索引的情况下预判？
8. 如果线上 `EXPLAIN` 显示走了索引但仍然很慢，除了「回表次数多」还有什么可能？（提示：看第 4 步的 handler 计数）

---

## 六、清理

> **必须全部执行。** 本实验**结束后应当剩下 0 个 `idx_lab_` 前缀的临时索引**——
> `idx_lab_age_city`、`idx_lab_city_age_desc` 在步骤 7、12 里已就地删除，
> `idx_lab_amount` 留到最后由你手动删（步骤 4 要靠它做对比，别提前删）。
> 清理时先查残留、再按结果删除。

```sql
-- 1) 先查残留（应只有 idx_lab_amount）
SELECT TABLE_NAME, INDEX_NAME
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = 'dblab' AND INDEX_NAME LIKE 'idx_lab_%';

-- 2) 删除残留的临时索引
DROP INDEX idx_lab_amount ON orders;
-- 若上面查出了别的残留（如中途手动改过实验），按同样格式逐条删：
-- DROP INDEX idx_lab_age_city ON users;
-- DROP INDEX idx_lab_city_age_desc ON users;
```

> ⚠️ MySQL 的 `DROP INDEX` **没有 `IF EXISTS`**。索引本来就不存在时会报
> `ERROR 1091 (42000): Can't DROP 'idx_lab_amount'; check that column/key exists`，
> 这是正常现象，忽略即可；批量跑脚本时用 `mysql --force < queries.sql` 可跳过这类报错继续往下执行。

```sql
-- 3) 校验：确认没有 idx_lab_ 前缀的索引残留（应返回 0 行）
SELECT TABLE_NAME, INDEX_NAME
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = 'dblab' AND INDEX_NAME LIKE 'idx_lab_%';

-- 4) 校验：确认原始索引还在
SHOW INDEX FROM users;
SHOW INDEX FROM orders;

-- 5) 恢复统计信息为最新
ANALYZE TABLE users, orders;
```

```bash
# 6) 确认没有遗留的未提交事务与长事务（窗口 C）
mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SELECT trx_id, trx_mysql_thread_id, trx_state, trx_started, trx_query FROM information_schema.INNODB_TRX;"
```

**清理完成的判据**：`information_schema.STATISTICS` 里查不到任何 `idx_lab_%`；`SHOW INDEX FROM users/orders` 与实验开始时完全一致。
