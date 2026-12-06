# SQL 优化与执行计划（EXPLAIN / 索引 / DDL）

> 一句话本质：SQL 优化的本质是**减少执行期间触碰的页数**，而 `EXPLAIN` 告诉你优化器打算怎么走——先读懂执行计划，再决定是"改 SQL"还是"改索引"。

## 1. 是什么

### 1.1 EXPLAIN 的每个字段

```sql
EXPLAIN SELECT ...;
EXPLAIN FORMAT=JSON SELECT ...;   -- 含成本估算
EXPLAIN ANALYZE SELECT ...;        -- 8.0.18+，实际执行并给出真实行数/耗时（输出执行树，无 Extra 列）
```

| 字段 | 含义 | 怎么看 |
|---|---|---|
| **id** | 查询块编号 | 值越大越先执行；**id 相同时从上到下执行，id 不同时 id 大的先执行**。有子查询时 id 不同 |
| **select_type** | 查询类型 | 见下表 |
| **table** | 正在访问的表 | `<derived2>` = 第 2 个派生表；`<subquery2>` = 子查询 |
| **partitions** | 使用的分区 | 分区裁剪的结果 |
| **type** | **访问类型** | **最重要的一列**，见 1.2 |
| **possible_keys** | 优化器认为**可用**的索引 | 只是候选，不代表真的用 |
| **key** | 优化器**实际选用**的索引 | `NULL` = 没用索引 |
| **key_len** | 使用的索引**字节数** | 用于判断联合索引用到了几列，见 1.3 |
| **ref** | 与索引比较的对象 | `const`（常量）、`func`（函数）、`eq_ref`（唯一索引一对一）、具体列名 |
| **rows** | 优化器**估算**要扫描的行数 | 越小越好；与实际行数差异大说明统计信息失真 |
| **filtered** | 扫描后经过条件过滤的**剩余百分比** | `rows × filtered%` ≈ 最终返回行数 |
| **Extra** | 额外信息 | **最有信息量的一列**，见 1.4 |

**`select_type` 取值**：

| 值 | 含义 |
|---|---|
| `SIMPLE` | 简单查询（无子查询、无 UNION） |
| `PRIMARY` | 最外层的 SELECT |
| `SUBQUERY` | 非 FROM 子查询 |
| `DEPENDENT SUBQUERY` | 依赖外层查询结果的子查询（**相关子查询，性能杀手**） |
| `DERIVED` | 派生表（FROM 中的子查询） |
| `UNION` | UNION 之后的 SELECT |
| `UNION RESULT` | UNION 的结果集（临时表） |
| `MATERIALIZED` | 物化子查询（8.0 的优化子查询策略） |

### 1.2 `type` 的性能排序（从好到坏）

| type | 含义 | 扫描行数 | 说明 |
|---|---|---|---|
| **`system`** | 表只有一行 | 1 | 系统表 |
| **`const`** | 整个查询是常量匹配 | 1 | `WHERE id = 1` 命中主键/唯一索引且优化器判定为常量 |
| **`eq_ref`** | 索引等值匹配，**每次最多一行**（与其它表 JOIN 时） | ≤1 | 主键/唯一索引与其它表 JOIN 的典型 type |
| **`ref`** | 索引等值匹配（可能是多行） | 多行 | `WHERE city='北京'` 命中 `idx_city_age` |
| **`fulltext`** | 全文索引 | — | 8.0 的真全文索引 |
| **`ref_or_null`** | `ref` + 处理 NULL | 多行 | `WHERE col IS NULL OR col = ?` |
| **`index_merge`** | 多个索引取交/并 | 多行 | `Using union/intersect` |
| **`unique_subquery`** | 唯一索引上的 IN 子查询被转成 semi-join | — | 8.0 优化 |
| **`index_subquery`** | 非唯一索引上的 IN 子查询 | — | 性能差，需改写 |
| **`range`** | 索引范围扫描 | 多行 | `BETWEEN`、`>`、`<` |
| **`index`** | **全索引扫描** | 整个索引 | 比 `ALL` 好（覆盖索引，不需要回表），但仍是全扫 |
| **`ALL`** | **全表扫描** | 整张表 | 最差 |

**记忆线**：`const → eq_ref → ref → range → index → ALL`。
**判定标准**：`type` 至少要到 **`range`**，能到 **`ref`** 更好；出现 **`ALL` 或 `index`** 且扫描行数很大 = 需要优化。

**`index` vs `ALL` 的区别**（常被问）：
- `ALL`：全表扫描（读聚簇索引的所有行）。
- `index`：全索引扫描（读某个**二级索引**的所有条目）。因为索引比表窄，扫描成本低；如果是覆盖索引，连回表都省了。
- **所以 `type=index` 不一定是坏事**——`SELECT count(*) FROM orders` 在某些情况下走 `index`（扫描 `idx_product`）比走 `ALL` 更快，因为索引更窄、页更少。

### 1.3 `key_len` 的计算

`key_len` = **实际用于索引查找的索引列的字节数**（含变长字段的长度字节 + NULL 标记位）。

粗略公式：

| 类型 | key_len 贡献 |
|---|---|
| `TINYINT` | 1 |
| `SMALLINT` | 2 |
| `INT` | 4 |
| `BIGINT` | 8 |
| `CHAR(n)` utf8mb4 | `4n + 1`（+1 是 NULL 标记位） |
| `VARCHAR(n)` utf8mb4 | `4n + 2`（+2 = 长度字节 2 + NULL 标记 1） |
| `DATETIME` | 5 |
| `TINYINT(1)` | 1（MySQL 8.0.19+ 不再特殊显示为 1 以外的值） |

**`key_len` 的实战价值**：联合索引 `(city, age)` 中，若 `key_len` 只有 city 的长度，说明**只用到了一列**。

```sql
EXPLAIN SELECT id FROM users WHERE city='北京' AND age=30;
-- city VARCHAR(32) utf8mb4 = 4*32+2 = 130；age TINYINT = 1 → key_len ≈ 131
```

**关键知识点（高频面试点）：`key_len` 只统计"用于定位"的列，不含排序列。**

- `key_len` 反映的是"**拿索引列去定位行的范围**"用了多少字节，**不是**"这条语句用到了联合索引里的几列"。
- **排序列（`ORDER BY` 用的列）不计入 `key_len`**。例如 `EXPLAIN SELECT ... FROM orders o WHERE o.status = 0 ORDER BY o.created_at DESC` 走 `idx_status_created(status, created_at)`，实测 **`key_len = 1`**（只有 status 参与定位），而不是 1+5=6——`created_at` 只是被用来提供排序顺序，没有参与"定位"。
- 同理，`Extra` 出现 `Backward index scan` 就说明**排序是靠索引本身（反向扫描）完成的**，而不是 filesort。

```sql
EXPLAIN SELECT o.id, o.amount, u.name
FROM orders o JOIN users u ON o.user_id = u.id
WHERE o.status = 0 ORDER BY o.created_at DESC LIMIT 10;
-- 实测（9.2）：key=idx_status_created，key_len=1，Extra="Backward index scan"
```

### 1.4 `Extra` 常见值逐条解释

| Extra 值 | 含义 | 好/坏 | 解读与优化方向 |
|---|---|---|---|
| **`Using index`** | **覆盖索引**：查询所需列全在二级索引里，不用回表 | ✅ 好 | 覆盖索引的标志；配合 `Using where` 表示"索引内先过滤再回表" |
| **`Using where`** | 存储引擎返回数据后，Server 层还要再过滤 | ⚠️ | 单独出现不一定坏（说明没走 ICP）；若同时有 `Using index` 说明是索引内过滤 |
| **`Using index condition`** | **ICP 生效**：过滤条件被下推到存储引擎 | ✅ 好 | 减少回表次数；MySQL 5.6+ 默认开启 |
| **`Using filesort`** | **需要额外排序**（不是按索引顺序） | ❌ | 排序无法在索引上完成，多见于 `ORDER BY` 列不在索引或跨表 join |
| **`Using temporary`** | **需要临时表** | ❌ | 常见于 `GROUP BY` 与 `ORDER BY` 列不同、`DISTINCT` + `ORDER BY`、某些 UNION |
| **`Using join buffer (Block Nested Loop)`** | 用 Join Buffer 做 BNL 嵌套循环 | ❌ | 连接列没有索引，退化成全表 × 全表；**给连接列加索引** |
| **`Using join buffer (hash join)`** | 哈希连接 | ⚠️ | 8.0.18+ 的优化；没有索引时的兜底，通常优于 BNL |
| **`Using MRR`** | Multi-Range Read：先回表取主键排序，再按主键顺序读回 | ✅ | 减少随机 IO；配合 ICP 效果更好 |
| **`Using index for group-by`** | **Loose Index Scan**（松散索引扫描） | ✅ 极好 | GROUP BY 不需要读全部行。实测 `SELECT city, MIN(age) FROM users GROUP BY city` → `type=range` + `Using index for group-by`。**注意：普通的 `GROUP BY city` + `COUNT(*)` 在本环境是 `Using index`（全索引扫描），拿不到松散扫描**——松散扫描要求聚合是 `MIN/MAX` 或 `COUNT(DISTINCT 索引列)` 这类可增量计算的形态 |
| **`Using index for skip scan`** | **跳跃扫描（Skip Scan）** | ✅ | 联合索引前导列基数很低时，跳过前导列、用后续列定位。**9.2 实测输出就是 `Using index for skip scan`**（例：`EXPLAIN SELECT id FROM users WHERE age = 30` → `Using where; Using index for skip scan`，走 `idx_city_age` 的第二列） |
| **`Using where; Using join buffer`** | 同时有过滤和 BNL | ❌ | 优化连接索引 |
| **`Using sort_union(...)`** | Index Merge 的 UNION 分支需要排序去重 | ⚠️ | 通常说明索引选择不佳 |
| **`Using union/intersect`** | Index Merge | ⚠️ | 各分支索引区分度要足够高才划算 |
| **`Impossible WHERE`** | 恒假条件 | ⚠️ | 通常是逻辑 bug 或优化器推导出的常量 |
| **`Select tables optimized away`** | 无需访问表（如 `SELECT MIN(id) FROM t`） | ✅ | 优化器直接从索引取最值 |
| **`Range checked for each record`** | 每行都要检查范围（索引失效后的兜底） | ❌ | 典型的索引失效表现 |

> **版本差异**：官方早期文档用过 `Using index for jump scan` 这一拼写，**9.2 实例实测输出的是 `Using index for skip scan`**（官方已统一为 skip scan）。写"预期观察"时按当前实例的实际输出为准，别写 jump scan。

**组合解读**：
- `Using index` = 覆盖索引，不回表。
- `Using index; Using where` = 覆盖索引 + ICP/Server 层过滤。
- `Using index condition` = ICP。
- `Using where; Using filesort` = 没走上索引 + 额外排序，**最需要优化的组合**。
- `Using temporary; Using filesort` = GROUP BY + ORDER BY 经典组合，10 万行以上会非常慢。

### 1.5 索引失效清单及验证

见 `02-index.md` 第 1.7 节的完整表格。**核心五类**：

| 类别 | 例子 | 修复 |
|---|---|---|
| **表达式/函数** | `WHERE DATE(created_at)='2026-01-01'` | 改写为范围；或 8.0.13+ 建函数索引 |
| **隐式类型转换** | `WHERE email=123`（列是 VARCHAR） | 类型对齐 |
| **前导通配符** | `WHERE email LIKE '%@sqlforge.io'` | 后缀模糊 + 前缀等值；或全文索引 |
| **OR / 不等式** | `WHERE age != 30` | 优化器成本判断；用 UNION 或改语义 |
| **字符集不一致** | JOIN 两侧 collation 不同 | 统一 utf8mb4 / `utf8mb4_0900_ai_ci` |

### 1.6 深度分页的优化方案对比

**问题**：`SELECT * FROM orders ORDER BY id LIMIT 1000000, 20` 要**扫描并丢弃 100 万行**。

| 方案 | SQL | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| ** OFFSET + LIMIT（原始）** | `LIMIT 1000000, 20` | 简单 | 扫描 100 万行，**大量回表** | 数据量小 |
| **覆盖索引 + OFFSET** | `SELECT id FROM orders ORDER BY id LIMIT 1000000, 20` | 不回表，只扫二级索引 | 仍要扫 100 万个索引条目 | 中等 |
| **覆盖索引 + 延迟关联（延迟 join）** | `SELECT o.* FROM orders o JOIN (SELECT id FROM orders ORDER BY id LIMIT 1000000,20) t ON o.id=t.id` | **只对 20 行回表**，而不是 100 万行 | SQL 复杂；需要主键稳定 | **推荐** |
| **书签分页 / Seek 分页（Keyset）** | `SELECT * FROM orders WHERE id > 12345 ORDER BY id LIMIT 20` | **O(20)**，与页码无关，速度恒定 | 只能"下一页"，不能跳到任意页；需要业务支持游标 | **列表翻页首选** |
| **反向排序 + 负偏移** | `ORDER BY id DESC LIMIT 1000020, 20` → 先取 20 条再反转 | 适用于"最新 N 条" | 同样不能任意跳页 | 倒序列表 |
| **业务层限制页码** | 限制最大页码为 100 | 根本杜绝深分页 | 改变产品形态 | **很多系统的正解** |
| **搜索引擎（ES）** | 用 ES 做检索和分页 | 任意页码、深分页都快 | 引入额外组件与一致性成本 | 大数据量检索 |

**延迟关联（延迟 join）的执行计划**：

```sql
-- 原始
SELECT * FROM orders ORDER BY id LIMIT 1000000, 20;
-- 延迟关联
SELECT o.* FROM orders o
JOIN ( SELECT id FROM orders ORDER BY id LIMIT 1000000, 20 ) t
  ON o.id = t.id;
```

**为什么更快**：子查询只用**二级索引**（`PRIMARY` 的覆盖）扫描出 20 个 id（不回表），外层再对**这 20 个 id** 做聚簇索引查找（20 次回表）。总回表次数从 100 万降到 20。

### 1.7 大表 DDL 方案

**MySQL 8.0 的 `ALGORITHM` 选项**：

| ALGORITHM | 行为 | 是否需要重建表 | 是否允许 DML |
|---|---|---|---|
| `INSTANT` | 只改元数据（8.0.12+） | 否 | 是 |
| `INPLACE` | 原地修改，不移动数据行 | 否（但要重建索引） | 部分允许 |
| `COPY` | 复制整张表 | 是 | 否（阻塞） |

**各类操作的算法（8.0）**：

| 操作 | 算法 | 说明 |
|---|---|---|
| 加列（末尾，有默认值/可空） | `INSTANT` | 秒级 |
| 加列（中间位置） | `INPLACE` | 8.0.29+ 支持 INSTANT |
| 删列 | `INPLACE` | 需重建表 |
| 加索引 | `INPLACE` | 不阻塞 DML（但会占用 IO） |
| 删除索引 | `INPLACE` | 快 |
| 修改列类型 | `COPY`（多数情况） | **会重建全表** |
| 修改字符集 | `COPY` | **会重建全表** |
| 改引擎 | `COPY` | 会重建全表 |
| 加主键 | `INPLACE` | 需重建表（8.0 仍是 INPLACE，会重建数据） |
| 加外键 | `INPLACE` | 只改元数据 |

**验证方法**（**不猜，直接问优化器**）：

```sql
ALTER TABLE orders ADD COLUMN remark VARCHAR(64) NULL, ALGORITHM=INPLACE, LOCK=NONE;
-- 如果优化器判断无法用 INPLACE，会直接报错：
-- ERROR 1846 (HY000): ALGORITHM=INPLACE is not supported. Reason: ...
```

**三种大表 DDL 方案对比**：

| 方案 | 实现方式 | 是否需要触发器 | 是否阻塞 DML | 适合 |
|---|---|---|---|---|
| **原生 Online DDL** | InnoDB 自己原地改 | 否 | `LOCK=NONE` 时基本不阻塞 | **首选**：加索引、加列、删索引 |
| **gh-ost** | 建影子表 → 记录 binlog → 增量同步 → 原子 rename | 否（用 binlog） | 基本不阻塞 | **改列类型 / 改字符集 / 改引擎**等需要重建的操作 |
| **pt-osc** | 建影子表 → 触发器同步 → 原子 rename | **是**（需创建触发器） | 基本不阻塞（触发器有开销） | 需支持触发器的环境；有 binlog 限制时用 |

**三者的关键差异**：

| 维度 | Online DDL | gh-ost | pt-osc |
|---|---|---|---|
| 同步机制 | InnoDB 内部 | **binlog** | **触发器** |
| 需要 SUPER/binlog 权限 | 否 | 是（需 binlog + REPLICATION SLAVE） | 是（需 TRIGGER + SUPER） |
| 主从架构下的风险 | 低 | **gh-ost 会在主库和从库都建影子表**（从库也要执行相同 DDL），从库会额外消耗资源 | 触发器在从库也会生效，同样有额外开销 |
| 失败回滚 | 优化器保证原子性 | 中断后清理影子表 | 中断后清理 |
| 对外可见性 | 原地修改 | **最后 rename 瞬间原子可见** | 最后 rename 瞬间原子可见 |
| 适用场景 | 加索引/加列 | 复杂改表 | 复杂改表（无 binlog 场景） |

**gh-ost 的重要注意**：它会在**从库上也创建影子表**并做同样的操作（为了保证主从 DDL 一致）。这意味着从库会承受额外的 IO 压力，如果从库已经在追延迟，**在从库上执行 gh-ost 会雪上加霜**。生产上通常的做法是：先在从库上禁用该表的复制（`STOP REPLICA` → 做 DDL → `START REPLICA`）或使用 `--skip-approval` + 手动处理。

**通用 DDL 建议流程**：
1. 用 `ALGORITHM=INPLACE, LOCK=NONE` 试一把，报错说明不支持。
2. 不支持则评估 gh-ost / pt-osc。
3. **任何情况下先在从库上确认是否有长事务**（MDL 会排队）。
4. 大表操作前确认磁盘余量（影子表需要额外空间 ≈ 原表大小）。
5. 避开业务高峰；准备好回滚方案。

### 1.8 JOIN 优化

**JOIN 算法**：

| 算法 | 触发条件 | 说明 |
|---|---|---|
| **Index Nested-Loop Join (NLJ)** | 驱动表有索引，且连接列有索引 | 最优：驱动表每行到被驱动表做一次索引查找 |
| **Block Nested-Loop Join (BNL)** | 连接列**无索引** | 被驱动表数据分块读入 Join Buffer，内存中做全匹配；`Extra: Using join buffer (Block Nested Loop)` |
| **Hash Join** | 无可用索引（8.0.18+） | 构建哈希表，内存中匹配 |

**优化的核心只有一条：连接列必须有索引。**

```sql
-- 差：连接列无索引 → 全表扫描 + Join Buffer
-- ⚠️ employee.dept_id 在本环境**是有索引的**（KEY idx_dept (dept_id)），不能拿它当反例
--    真正没有索引的列是 products.updated_at / users.status
EXPLAIN SELECT p.name, u.name FROM products p JOIN users u ON u.status = p.stock;
-- 实测（9.2）：两张表 type=ALL，Extra = "Using where; Using join buffer (hash join)"

-- 好：给连接列建索引
CREATE INDEX idx_users_status ON users(status);

-- 单表过滤同理：条件列没索引 → type=ALL + Using where
EXPLAIN SELECT * FROM products WHERE updated_at > '2026-01-01';
-- 实测（9.2）：type=ALL，Extra = "Using where"，key=NULL
```

> **注意版本差异**：MySQL 8.0.18+ 在"连接列无索引"时优化器会优先选 **Hash Join**，所以 9.2 实测的 `Extra` 是 `Using join buffer (hash join)`，而不是老版本常见的 `Using join buffer (Block Nested Loop)`。**"用不用 Join Buffer"这个事实没变（都是"没走索引"），但具体标记要看当前实例。**

**JOIN 的其它优化点**：
- **驱动表选小表**：优化器自动选，但可以强制 `STRAIGHT_JOIN` 或用 `JOIN_ORDER` hint。
- **JOIN 的列类型/字符集必须一致**，否则隐式转换 → 索引失效。
- **尽量少 JOIN**：`JOIN` 数量增加会指数级放大执行计划复杂度；超过 3~4 个表就该考虑拆查询或在应用层拼装。
- **只 SELECT 需要的列**：`SELECT *` 会让优化器难以选覆盖索引。
- **子查询 vs JOIN**：8.0 对 `IN` 子查询做了 semi-join 改写优化；`NOT IN` + NULL 是经典陷阱（返回空集），改成 `NOT EXISTS`。
- **相关子查询**（`DEPENDENT SUBQUERY`）对外层每行执行一次 → 极慢，改写成 JOIN。

### 1.9 COUNT 优化

**`COUNT(*)` vs `COUNT(1)` vs `COUNT(列)`**：

| 写法 | 性能 | 说明 |
|---|---|---|
| `COUNT(*)` | **最优** | MySQL 有专门的优化路径：选最小的可用索引做**索引扫描**（甚至 `Select tables optimized away`），不读行数据 |
| `COUNT(1)` | 与 `COUNT(*)` 基本相同 | 优化器同样走索引扫描 |
| `COUNT(主键)` | 略慢 | 需要读索引并判断 NULL |
| `COUNT(非索引列)` | **最慢** | 必须读整行数据 |

**关键结论**：`COUNT(*)` **不需要扫描数据行**，只需要扫描**最小的二级索引**。所以：

```sql
-- 本环境实测：优化器给 COUNT(*) 选的是 idx_status_created（key_len=6），不是全表扫描
SELECT COUNT(*) FROM orders;
-- 显式指定另一个索引（key_len=8）
SELECT COUNT(*) FROM orders FORCE INDEX (idx_product);
```

**但这是危险的优化**：`FORCE INDEX` 把优化器的判断固定死了，索引变化后会出问题。更稳妥的做法是给统计场景准备一个**窄索引**：

```sql
ALTER TABLE orders ADD INDEX idx_stat (status, id);
-- COUNT 时可以走 (status, id) 的最左前缀
SELECT COUNT(*) FROM orders FORCE INDEX (idx_stat);
```

**大表 COUNT 的正解**：

| 方案 | 说明 |
|---|---|
| **预估计数（EXPLAIN 估算）** | `EXPLAIN SELECT COUNT(*) FROM orders;` 看 `rows` 列。InnoDB 的行数是**估算值**（基于采样统计），不是精确值，但用于监控和分页决策通常够用 |
| **维护计数表** | 业务表 + 一张汇总表，事务内更新。精确、可控，代价是写放大 |
| **Redis 计数器** | 写时 `INCR`，读时直接取。适合"总数"这类粗粒度统计 |
| **分区 + 分区计数** | 按天/月分区，`SELECT COUNT(*) FROM t PARTITION (p1)` 更快 |
| **近似计数** | `SHOW TABLE STATUS` 的 `Rows`（估算）、`information_schema.TABLES.table_rows` |
| **`COUNT(DISTINCT)` 优化** | MySQL 8.0 支持用索引完成部分 DISTINCT；`COUNT(DISTINCT a, b)` 会用临时表 |

**业务判断**：
- 需要**精确**且表很大 → 计数表或 Redis。
- 只需要**大概** → `information_schema.TABLES.table_rows` 或 EXPLAIN 估算。

### 1.10 批量写入优化

| 手段 | 做法 | 提升 |
|---|---|---|
| **多值 INSERT** | `INSERT INTO t (a,b) VALUES (1,1),(2,2),(3,3)` | 比 N 条单行快 N~N 倍（减少网络往返 + 语句解析 + binlog event 合并） |
| **合理的事务大小** | 每 500~1000 行提交一次 | 太大 → undo 膨胀、回滚慢、主从延迟；太小 → fsync 次数多 |
| **LOAD DATA INFILE** | 批量导入 CSV | 比 INSERT 快一个数量级 |
| **关闭/调低二级索引** | 大批量导入前删掉二级索引，导完再建 | 避免每次插入都维护索引 |
| **避免唯一约束冲突** | 预先排序去重 | 冲突检查很贵 |
| **调整 redo 刷盘策略** | 导入期间 `innodb_flush_log_at_trx_commit=2`（可接受丢数据的场景） | 减少 fsync |
| **主键顺序插入** | 自增主键 | 避免页分裂 |
| **避免大事务** | 分批提交 | 避免长事务和主从延迟 |

**LOAD DATA 示例**：

```sql
LOAD DATA LOCAL INFILE 'D:/data/users.csv'
INTO TABLE users
FIELDS TERMINATED BY ',' ENCLOSED BY '"'
LINES TERMINATED BY '\n'
IGNORE 1 LINES
(id, name, email, age, city);
```

### 1.11 连接池

**为什么需要连接池？** MySQL 建立连接的成本：TCP 握手 + 认证握手（`caching_sha2_password` 还需要更多往返）≈ 数毫秒到数十毫秒。QPS 1000 时，如果每个请求都新建连接，光握手就能打满 CPU。

| 参数 | 作用 | 建议 |
|---|---|---|
| `maxActive` / `maximumPoolSize` | 最大连接数 | 按 `CPU核数 × 2 + 磁盘数` 起步；**不要盲目设大** |
| `minIdle` | 最小空闲连接 | 与 maxActive 相同或略小，保持热连接 |
| `maxIdle` | 最大空闲连接 | 太小导致频繁建连，太大浪费 |
| `maxLifetime` | 连接最大存活时间 | **必须小于 MySQL 的 `wait_timeout`**，否则会拿到已被服务端关闭的连接（`Communications link failure`） |
| `maxWait` | 获取连接的等待时间 | 毫秒级，超时快速失败好过无限等待拖垮线程池 |
| `validationQuery` | 有效性检查 | 配 `testWhileIdle=true` + `validationQuery=SELECT 1` |
| `connectionTimeout` | 建连超时 | 5~10 秒 |

**关键坑**：
1. **连接数超过 MySQL 的 `max_connections`** → 新的连接被拒（`Too many connections`）。
2. **连接泄漏**：业务代码拿到连接后忘记归还（尤其是抛异常时）→ 连接池耗尽。必须在 `finally` 中归还。
3. **`maxLifetime` > `wait_timeout`** → 连接被服务端静默关闭，客户端以为还活着，报 `Communications link failure`。
4. **事务未提交就归还连接** → 连接被复用时带着未提交的事务，污染下一个请求。**归还前必须 `rollback` 并重置会话变量**（`autocommit`、`isolation`）。
5. **主从切换后连接池不刷新** → 拿到指向旧主的死连接。需要连接池支持"连接有效性校验"或"服务地址动态刷新"。

**InnoDB 的连接数公式**：`max_connections` 建议 = `(CPU核数 × 2) + 有效磁盘数`（这是 MySQL 官方建议的上限起点，不是拍脑袋的数字），再按业务调整。

### 1.12 慢查询日志与 sys schema

**本环境的慢日志配置**（来自 `scripts/local/mysql-master.cnf`，**本机实例不是 Docker**）：
```
slow-query-log = ON
long-query-time = 0.2
slow-query-log-file = G:/Sumire/sqlforge/.runtime/mysql/slow.log
log-output = FILE
```

> **实测**：本环境 `@@slow_query_log_file` = `G:/Sumire/sqlforge/.runtime/mysql/slow.log`（`@@long_query_time` = 0.2，`@@log_output` = FILE）。`/var/log/mysql/slow.log` 是 **Docker 场景**的路径，在本机实例上不存在。

在 PowerShell 里直接看慢日志：
```powershell
Get-Content .runtime\mysql\slow.log -Tail 50
```

**慢日志的内容**：每个慢查询记录 `Query_time`（执行时间）、`Lock_time`（锁等待时间）、`Rows_sent`（返回行数）、`Rows_examined`（扫描行数）—— **这三者的比值是优化的核心线索**：

| 现象 | 含义 | 方向 |
|---|---|---|
| `Rows_examined` 远大于 `Rows_sent` | 大量无效扫描 | 加索引 / 改写 SQL |
| `Lock_time` 占 `Query_time` 比例大 | 锁等待长 | 查锁（见 `04-locks.md`） |
| `Query_time` 大但 `Rows_examined` 小 | 单行耗时高 | 检查网络、临时表、外部调用 |

**常用 sys schema 视图**：

| 视图 | 用途 |
|---|---|
| `sys.statement_analysis` | 按 SQL 指纹聚合的耗时排行（总耗时、平均耗时、执行次数、扫描行数） |
| `sys.schema_tables_with_full_table_scans` | 全表扫描次数最多的表 |
| `sys.schema_unused_indexes` | 未被使用的索引（可安全删除的候选） |
| `sys.schema_table_statistics` | 表的 I/O 统计 |
| `sys.schema_index_statistics` | 索引的 I/O 统计 |
| `sys.statements_with_full_table_scans` | 执行了全表扫描的具体 SQL |
| `sys.statements_with_sorting` | 有额外排序的 SQL |
| `sys.statements_with_temp_tables` | 使用了临时表的 SQL |
| `sys.innodb_lock_waits` | 当前锁等待（比手工查 data_lock_waits 更直观） |
| `sys.schema_redundant_indexes` | 冗余索引（可被其它索引覆盖的索引） |
| `sys.digests` | SQL 摘要表（performance_schema 的归一化视图） |

**排查主流程**：

```
慢日志/performance_schema 找到 Top SQL
        ↓
EXPLAIN 看 type / key / Extra（"打算怎么走"）
EXPLAIN ANALYZE 看 actual rows / actual time（"实际走了多少"）
        ↓
判断：type 差？key=NULL？Extra 有 Using filesort/temporary？rows 太大？
        ↓
定位原因：无索引 → 建索引；深分页 → 延迟关联；JOIN 无索引 → 加连接列索引
        ↓
改完对比 Rows_examined 与耗时
        ↓
长期监控：sys.schema_unused_indexes 清理无用索引
```

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么 EXPLAIN 的 `rows` 只是估算？** 因为 InnoDB 统计信息是**采样**得到的（默认采样 20 个页），不是全量精确统计。精确统计的代价太高（每次 DML 都要维护）。代价是估算可能偏差很大——**这也是为什么 "EXPLAIN 说只扫 10 行，实际扫了 100 万行" 的情况很常见**。8.0 的 `EXPLAIN ANALYZE`（实际执行）能给出真实行数，是排查统计失真的利器。

**为什么 `COUNT(*)` 比 `COUNT(列)` 快？** 因为 `COUNT(*)` 的语义是"数多少行"，优化器可以选择扫描**任意一个覆盖索引**（选最小的），甚至在 `MIN/MAX` 场景下直接 `Select tables optimized away`。而 `COUNT(列)` 必须读出该列的值才能判断是否为 NULL，可能需要读聚簇索引的数据行。**这是"语义决定了执行路径"的典型例子。**

**为什么深度分页慢？** 因为 `OFFSET n` 的语义是"**跳过前 n 行**"。数据库必须真的产出并丢弃这 n 行，无法用索引定位直接跳到第 n 行（除非有"有序稀疏索引"这类特殊结构）。所以 OFFSET 的代价是**线性**的。**延迟关联**之所以快，是因为它把"跳过"这件事从"读整行"降级成"读索引条目"，代价从"n 次回表"变成"n 次索引扫描 + 20 次回表"。

**为什么 Keyset 分页能到 O(20)？** 因为它不"跳过"，而是"从某个已知位置往后取"。索引上有序，直接从 `id > 游标` 开始定位，扫描量 = 返回量。**代价是失去了"跳到第 N 页"的能力**——这是产品形态与性能的取舍，很多系统的正解是"限制最大页码"。

**为什么 Online DDL 还要有 gh-ost 这种外部工具？** 因为 InnoDB 的 Online DDL 只覆盖"不需要重建数据行"的场景（加索引、加列）。一旦要**改列类型、改字符集、改引擎**，就必须重建整张表（COPY 算法），期间要么阻塞写入，要么用"影子表 + rename"的方式做。而 InnoDB 自身不提供"影子表 + binlog 增量同步"的能力——这个能力需要外部工具（gh-ost 用 binlog，pt-osc 用触发器）来实现。

**为什么 gh-ost 用 binlog 而不是触发器？** 因为 binlog 是**行级的、事务有序的**，能精确捕获"哪些行被改了"，而触发器是**语句级的**（对 `INSERT ... ON DUPLICATE KEY UPDATE`、`REPLACE` 等语句，触发器里的 `NEW/OLD` 语义不完整）。此外触发器会显著增加主库的开销（每行都触发一次）。代价是 gh-ost 需要 binlog + 复制权限。

**为什么连接池的 `maxLifetime` 必须小于 `wait_timeout`？** 因为 MySQL 服务端在 `wait_timeout`（默认 8 小时）后会**单方面关闭**空闲连接（不发通知）。客户端连接池不知道这件事，还以为连接可用，取出来一用就报 `Communications link failure`。让客户端先于服务端主动关闭（`maxLifetime` < `wait_timeout`）就能避免。

**为什么需要慢查询日志 + sys schema 两条线？** 慢日志是**历史视角**（谁慢、慢多久、扫了多少行），sys schema 是**实时视角**（当前谁在跑、当前锁等待、当前全表扫描）。历史用于定位"长期慢的 SQL"，实时用于抓"偶发的尖刺"。

## 3. 怎么用 / 边界与退化场景

**边界**

- `EXPLAIN ANALYZE` 需要 8.0.18+，且它**会真的执行语句**（对 UPDATE/DELETE 要小心，用 `EXPLAIN ANALYZE` 包裹 DML 会实际修改数据）。
- **`EXPLAIN ANALYZE` 不输出 `EXPLAIN` 那张表**——它输出的是**执行树**（`->` 缩进），每个节点带 `cost=... rows=...`（估算）和 `actual time=... rows=... loops=...`（实测）。**`type` / `key` / `key_len` / `Extra` 这些列都不在 `EXPLAIN ANALYZE` 的输出里**：`type` 和 `Extra` 要用普通的 `EXPLAIN` 看，`actual ... rows` 才只有 `EXPLAIN ANALYZE` 给得出。**两者配合使用**：先用 `EXPLAIN` 看"打算怎么走"，再用 `EXPLAIN ANALYZE` 看"实际走了多少行"。
- `EXPLAIN FORMAT=JSON` 里的 `cost_info` 是优化器的估算成本，用于**横向比较同一查询的不同写法**，不是绝对时间。
- `Rows_examined` 包含从存储引擎读出的行数（包括被过滤掉的），是判断"扫描过多"的直接依据。
- 大表 DDL 的 `LOCK=NONE` 只保证**不阻塞大部分 DML**，DDL 本身仍会消耗大量 IO 和 CPU。
- `pt-osc` 需要创建触发器；**如果表上已有触发器，pt-osc 会直接失败**（gh-ost 没这个限制）。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| `type=ALL` + `rows` 巨大 | 全表扫描 | 缺索引 / 索引失效 | 按 1.5 排查；建索引 |
| `Using filesort` | 排序慢 | 排序列不在索引 | 建索引让排序在索引上完成；或减少排序列 |
| `Using temporary` | 临时表落盘 | GROUP BY / DISTINCT 与 ORDER BY 不一致 | 调整索引或拆分查询 |
| `Using join buffer (BNL)` | JOIN 极慢 | 连接列无索引 | 给连接列建索引 |
| `Rows_sent=0` 但 `Rows_examined` 百万 | 白扫 | 条件没走索引 | 同上 |
| 深分页超时 | 第 1000 页打不开 | OFFSET 线性代价 | 延迟关联 / Keyset / 限制页码 |
| 大表 DDL 锁等待 | 全库该表卡住 | MDL 排队 + 长事务 | 先查长事务；用 gh-ost |
| 统计信息失真 | EXPLAIN 估算离谱 | InnoDB 采样过期 | `ANALYZE TABLE orders;` |
| `COUNT(*)` 很慢 | 大表计数超时 | 需扫索引最窄的那个 | 计数表 / Redis / 预估 |
| 连接池耗尽 | `Connection is not available` | 泄漏 / maxActive 太小 | 排查泄漏；检查 `maxLifetime` |
| 慢日志没记录 | 该查的没查出来 | `long_query_time` 太高 / 未开 | 调低阈值；确认 `log_output` |
| 优化器选错索引 | 实际很慢 | 统计信息 or 索引相关性差 | `FORCE INDEX` 临时验证；根治靠统计信息或索引设计 |

## 4. 动手验证

### 组 1：EXPLAIN 逐字段解读

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
EXPLAIN SELECT o.id, o.amount, u.name
FROM orders o JOIN users u ON o.user_id = u.id
WHERE o.status = 0
ORDER BY o.created_at DESC
LIMIT 10;
"
```

**预期观察**：`o` 的 `type` 为 `ref`（`idx_status_created` 的 status 等值命中）；`possible_keys` 列出候选（`idx_user_created,idx_status_created`），`key` 实际选中 `idx_status_created`；**`key_len` = 1，只对应 status(TINYINT)**——**`key_len` 只统计"用于定位"的列，`created_at` 是排序列（`ORDER BY` 用）不是定位列，不计入**；`ref` 显示 `const`；`rows` 是估算行数（本环境约 44 万）；**`Extra` 出现 `Backward index scan`**——联合索引 `(status, created_at)` 本身就能提供 `ORDER BY o.created_at DESC` 的顺序，代价只是**反向扫描索引**，所以这里**不出现** `Using where`（没有额外过滤条件需要 Server 层再做一遍）。`u` 那一行则是 `type=eq_ref`、`key=PRIMARY`、`key_len=8`（BIGINT 主键）、`Extra` 为空。

**证明的结论**：EXPLAIN 的每一列都能对应到具体的执行行为；`key_len` 可反推用到了联合索引的哪几列——**但它只反映"定位"用到的列，排序列不算**。

### 组 2：type 的阶梯对比

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
-- const
EXPLAIN SELECT id FROM users WHERE id = 1;
-- eq_ref：被驱动表按主键做等值查找（右值来自另一张表的列，不是字面量）
EXPLAIN SELECT u.name, o.id
FROM orders o JOIN users u ON u.id = o.user_id
WHERE o.status = 0 LIMIT 10;
-- ⚠️ 反例：o.id = 1 是常量 → 被常量折叠 → 两张表都是 const，不是 eq_ref
EXPLAIN SELECT u.name FROM users u JOIN orders o ON o.user_id = u.id WHERE o.id = 1;
-- ref (等值命中二级索引)
EXPLAIN SELECT id FROM users WHERE city = '北京';
-- range
EXPLAIN SELECT id FROM users WHERE age BETWEEN 20 AND 30;
-- index (全索引扫描)
EXPLAIN SELECT city, age FROM users;
-- ALL (全表扫描)
EXPLAIN SELECT name, email FROM users;
"
```

**预期观察**：type 依次为 `const` → `eq_ref` → `const`（反例）→ `ref` → `range` → `index` → `ALL`。

**为什么反例里不是 `eq_ref`**：`eq_ref` 的定义是"用**主键或唯一索引**做等值查找，**每次最多命中一行**"。但如果等值条件里的值是**编译期常量**（`o.id = 1`），优化器会先把它**常量折叠**掉——`o` 变成 `const`，`o.user_id` 随之也成了已知常量，于是 `u` 也能直接按常量定位，同样是 `const`。**想稳定复现 `eq_ref`，等值匹配的右值必须来自另一张表的列**（`u.id = o.user_id`），而不是字面量——这样被驱动表才真的是"逐行按主键查找"。

**证明的结论**：type 是最直观的性能信号；`ALL`/`index` 出现在大表上必须处理。

### 组 3：Extra 逐条观察

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
-- Using index (覆盖索引)
EXPLAIN SELECT user_id, created_at FROM orders WHERE user_id = 100;
-- Using index condition (ICP)：条件无法用于范围定位，但能下推到引擎先过滤
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 100 AND YEAR(created_at) = 2026;
-- Using filesort
EXPLAIN SELECT id FROM orders WHERE user_id = 100 ORDER BY amount DESC;
-- Using temporary + Using filesort
EXPLAIN SELECT status, COUNT(*) FROM orders GROUP BY status ORDER BY COUNT(*) DESC;
-- Using join buffer (无索引的 JOIN)
EXPLAIN SELECT e.name, d.name FROM employee e JOIN dept d ON e.name = d.name;
-- Using index for group-by (松散索引扫描)：聚合必须是 MIN/MAX 或 COUNT(DISTINCT 索引列)
EXPLAIN SELECT city, MIN(age) FROM users GROUP BY city;
"
```

**预期观察**（本环境 9.2 实测）：

| 查询 | Extra 实测 | 说明 |
|---|---|---|
| 覆盖索引 | `Using index` | `user_id, created_at` 都在 `idx_user_created` 里，不回表 |
| ICP | `Using index condition` | `YEAR(created_at)=2026` 用不上范围定位，但**能下推到引擎**先过滤再回表 |
| 排序列不在索引 | `Using filesort`（**只有 filesort，没有 `Using where`**） | `user_id=100` 已把候选压到 5 行，Server 层不需要再过滤 |
| GROUP BY + ORDER BY 聚合 | `Using index; Using temporary; Using filesort` | 注意前面还带一个 `Using index` |
| JOIN 列无索引 | `Using where; Using join buffer (hash join)` | 9.2 优先选 Hash Join，不是老版本的 `Block Nested Loop` |
| 松散索引扫描 | `Using index for group-by` | `MIN(age)` / `COUNT(DISTINCT age)` 这类可增量计算的聚合才行 |

> **两个容易写错的预期**：
> 1. **`GROUP BY city` + `COUNT(*)` 拿不到 `Using index for group-by`**——实测 `EXPLAIN SELECT city, COUNT(*) FROM users GROUP BY city` 是 `type=index` + `Using index`（全索引扫描）。松散扫描要求聚合是 `MIN/MAX` 或 `COUNT(DISTINCT 索引列)` 这类形态。
> 2. **`Using index condition` 不是随便加个条件就有**——条件里的列必须**在索引里**，且该条件**不能**被用作范围定位（否则会直接变成 range 访问，见 `key_len` 的变化）。

**证明的结论**：Extra 直接指出了额外的性能开销来源；`Using temporary; Using filesort` 是最需要优先消除的组合。

### 组 4：深度分页的对比

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
-- 原始：OFFSET + LIMIT（慢）
EXPLAIN ANALYZE SELECT * FROM orders ORDER BY id LIMIT 100000, 20;
-- 延迟关联：只对 20 行回表
EXPLAIN ANALYZE SELECT o.* FROM orders o
  JOIN ( SELECT id FROM orders ORDER BY id LIMIT 100000, 20 ) t ON o.id = t.id;
-- Keyset 分页：O(20)
EXPLAIN ANALYZE SELECT * FROM orders WHERE id > 100000 ORDER BY id LIMIT 20;
"
```

**预期观察**：`EXPLAIN ANALYZE` 输出的是**执行树**（`->` 缩进），每行带 `cost=... rows=...`（估算）和 `actual time=... rows=... loops=...`（实测）——**注意它没有 `Extra` / `type` / `key` 这些列**。三条对比：

| 查询 | 执行树关键节点 | 实测 |
|---|---|---|
| ① OFFSET + LIMIT | `Index scan on orders using PRIMARY` | `actual rows=100020`——**10 万行全部回表** |
| ② 延迟关联 | `Covering index scan on orders using PRIMARY` + `Single-row index lookup on o using PRIMARY (id = t.id) ... loops=20` | 扫描仍是 10 万，但**是覆盖索引不回表**；外层只做 **20 次**主键查找 |
| ③ Keyset | `Index range scan on orders using PRIMARY over (100000 < id)` | **没有 Offset 节点**，扫描量接近返回量（20） |

**证明的结论**：深分页的代价在"回表"而非"扫描"；延迟关联把回表次数从 10 万降到 20；Keyset 是 O(20)。

### 组 5：COUNT 的三种路径

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
EXPLAIN SELECT COUNT(*) FROM orders;
EXPLAIN SELECT COUNT(id) FROM orders;
EXPLAIN SELECT COUNT(status) FROM orders;
EXPLAIN SELECT COUNT(*) FROM orders FORCE INDEX (idx_status_created);
SELECT table_name, table_rows FROM information_schema.TABLES
WHERE table_schema='dblab' AND table_name IN ('orders','users');
"
```

**预期观察**（本环境 9.2 实测）：**`COUNT(*)`、`COUNT(id)`、`COUNT(status)` 三者的 `type` 都是 `index`，Extra 都是 `Using index`，走的都是 `idx_status_created`（key_len=6）**——**`COUNT(status)` 不会退化成 `ALL`**：因为 `status` 正好是 `idx_status_created(status, created_at)` 的第一列，而 `id` 是主键（**隐含包含在每一个二级索引里**），三者的列都能被索引覆盖，不用回表。`FORCE INDEX (idx_status_created)` 强制走同一个索引；`FORCE INDEX (idx_product)` 则走 `idx_product`（key_len=8）。`information_schema.TABLES.table_rows` 返回的是**估算值**（与精确 COUNT 有差异）。

**证明的结论**：`COUNT(*)` 走索引扫描而非全表；**"走哪条路径"取决于被统计的列能不能被某个索引覆盖**——只有当该列不在任何二级索引里时才会退化成 `ALL`；`table_rows` 是估算，不精确。

### 组 6：sys schema 与慢日志

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT query, exec_count, total_latency, avg_latency, rows_examined_avg, tmp_tables
FROM sys.statement_analysis
ORDER BY total_latency DESC LIMIT 10;

SELECT * FROM sys.schema_unused_indexes WHERE object_schema='dblab';

SELECT * FROM sys.schema_tables_with_full_table_scans WHERE object_schema='dblab';

SHOW VARIABLES LIKE 'long_query_time';
SHOW VARIABLES LIKE 'slow_query_log';
"
```

**预期观察**：`statement_analysis` 按总耗时排出 Top SQL；`schema_unused_indexes` 列出候选删除的索引；`long_query_time=0.2`、`slow_query_log=ON`。

**证明的结论**：sys schema 把 performance_schema 的原始数据加工成"可执行的优化清单"；慢日志阈值与 sys schema 互补（历史 vs 实时）。

## 5. 面试追问链

**Q: EXPLAIN 里哪个字段最重要？**

`type`（访问类型）和 `Extra`（额外开销）最重要，其次是 `key`（实际索引）、`key_len`（用了几列）、`rows`（扫描量）。`possible_keys` 经常被误读——它只是**候选**，优化器可能因为成本估算放弃某个候选索引。

**Q: `rows` 是精确的吗？怎么验证？**

**不精确**。InnoDB 的行数是**采样统计**的估算值（`innodb_stats_persistent_sample_pages` 控制采样页数，默认 20）。数据分布倾斜时偏差极大。验证方法：用 `EXPLAIN ANALYZE`（8.0.18+）看**实际**行数，与 `EXPLAIN` 的 `rows` 对比；偏差大就 `ANALYZE TABLE` 重新采样。

**Q: `Using index` 和 `Using index condition` 有什么区别？**

`Using index` = **覆盖索引**，查询所需的列全在二级索引里，**完全不用回表**。`Using index condition` = **ICP**，部分列不在索引里，但过滤条件可以下推到存储引擎，先过滤再回表——**回表次数从"候选行数"降到"结果行数"**，但仍然要回表。两者可以同时出现（`Using index; Using index condition`）。

**Q: 什么是延迟关联？为什么它能优化深分页？**

把"分页 + 回表"拆成两步：内层子查询**只查索引列**（如主键 id）完成 OFFSET 扫描，外层再按这 20 个 id 做聚簇索引查找回表。OFFSET 的代价从"扫描 + 回表 10 万行"降为"扫描 10 万个索引条目"，回表只剩 20 次。**注意内层必须能覆盖排序键和过滤键，否则优化器会自己回表，延迟关联就白做了。**

**Q: Keyset 分页为什么比 OFFSET 快？**

OFFSET 的语义是"跳过前 n 行"，数据库必须真的产出并丢弃它们，代价是线性的。Keyset（`WHERE id > 游标 ORDER BY id LIMIT 20`）从已知位置往后取，扫描量等于返回量，与页码无关。**代价是只能顺序翻页，不能跳到任意页**——这是产品与性能的取舍，很多系统的正解是"限制最大页码"。

**Q: 大表加字段怎么选方案？**

先试原生：`ALTER TABLE t ADD COLUMN c INT NULL, ALGORITHM=INPLACE, LOCK=NONE;` 报错就说明不支持（优化器会直接告诉你原因）。加列（末尾）、加索引、删索引在 8.0 都支持 INPLACE。**改列类型 / 改字符集 / 改引擎必须重建表**，这时用 gh-ost（用 binlog，无需触发器）或 pt-osc（用触发器）。gh-ost 会在从库上也建影子表，从库压力大时要先 `STOP REPLICA` 再做。

**Q: 为什么 `COUNT(*)` 快于 `COUNT(列)`？**

`COUNT(*)` 只需知道"有多少行"，优化器会选**最小的可用索引**做索引扫描，甚至在 `MIN/MAX` 场景直接 `Select tables optimized away`。`COUNT(列)` 必须读取该列的值并判断是否为 NULL，若该列不在任何二级索引里，就得读聚簇索引的数据行。**结论：统计行数时永远用 `COUNT(*)`。**

**Q: `SELECT COUNT(*)` 在千万行表上很慢怎么办？**

① 用 `EXPLAIN SELECT COUNT(*)` 的 `rows` 拿估算值（InnoDB 本来就是估算，精确 COUNT 对业务价值有限）；② 维护一张计数表（写时更新）；③ 用 Redis 计数器；④ 给统计场景建一个窄索引（如 `(status, id)`）让 COUNT 走索引扫描。**先问业务：真的需要精确吗？**

**Q: JOIN 慢怎么排查？**

看 `EXPLAIN` 的 `Extra` 有没有 `Using join buffer`（9.2 上无索引时实测多为 `hash join`，老版本是 `Block Nested Loop`）。有 → 连接列**没有索引** → 全表 × 全表。解决：给连接列建索引（本环境可用 `users.status` / `products.updated_at` 这类**确实没有索引**的列做实验；注意 `employee.dept_id` 已有 `idx_dept`，不能拿它当反例）。其次检查两表的**列类型和字符集是否一致**（不一致会隐式转换导致索引失效）。最后检查 JOIN 表数量，4 个以上就该考虑拆解。

**Q: 批量导入 1000 万行怎么最快？**

① `LOAD DATA INFILE`（比 INSERT 快一个数量级）；② 导入前**删掉二级索引**，导完再建（避免每行维护索引）；③ **主键用自增**（顺序插入，不页分裂）；④ 每 5000~10000 行提交一次（不要一个大事务）；⑤ 大字段单独拆表；⑥ 导入期间可临时把 `innodb_flush_log_at_trx_commit` 调到 2（**注意这会牺牲持久性，导入完立刻改回**）。

**Q: 慢查询日志里最该看哪个指标？**

**`Rows_examined` vs `Rows_sent` 的比值**。比值大 = 扫得多、返回少 = 索引有问题。其次看 `Lock_time` 占 `Query_time` 的比例（大 = 锁问题，见锁章节）。`Query_time` 大但 `Rows_examined` 小的，通常不是 SQL 本身的问题，要查外部因素（网络、存储、阻塞）。

**Q: 连接池最重要的参数是哪些？**

**`maxLifetime`**（必须 < MySQL `wait_timeout`，否则出现 "Communications link failure"）、**`maxWait`**（获取连接超时，快速失败好过拖垮上游）、**`maxActive`**（不要盲目大，按 CPU 和磁盘推算）。另外**归还连接前必须回滚事务并重置会话状态**，否则会污染下一个请求。

**Q: 索引越多，写入越慢，这个权衡怎么算？**

每次 DML 要维护 聚簇索引 + N 个二级索引，**写放大 = N+1**。加上 redo/binlog 的量也随索引数增加。**优化的方向不是"少建索引"而是"用最少的索引覆盖最多的查询"**——把多个单列索引合并成一个覆盖索引，能同时提升读性能和降低写放大。

**Q: 怎么发现该删哪些索引？**

`sys.schema_unused_indexes`（自动过滤掉 InnoDB 强制使用的索引）、`sys.schema_redundant_indexes`（可被其它索引覆盖的冗余索引）、`performance_schema.table_io_waits_summary_by_index_usage`（按索引统计使用次数）。**删除前要确认该索引不是用于外键、复制或特定工具的**，并在低峰期执行、保留回滚方案（`ALTER TABLE ... ADD INDEX` 可以很快加回来，但要花时间重建）。

## 6. 推导 / 手写题

### 题 1：从慢日志反推优化方案

**题目**：某系统一张表 `order_detail`（5000 万行），慢日志出现如下记录：

```
# Query_time: 3.512345  Lock_time: 0.000112  Rows_sent: 20  Rows_examined: 4981233
SELECT * FROM order_detail WHERE order_no LIKE '%20260101%' ORDER BY id DESC LIMIT 20;
```

要求：给出根因分析、优化方案、以及验证方法。

> **解题思路**
>
> **1. 根因定位（从指标读出结论）**
> - `Rows_examined=4981233` vs `Rows_sent=20` → 比值 **24.9 万倍**，说明扫了几乎整张表只返回 20 行。
> - `Lock_time` 极小 → **不是锁的问题**（排除锁等待）。
> - `Query_time=3.5s` ≈ 扫描 500 万行的时间。
>
> **2. 为什么全表扫描？**
> - `LIKE '%20260101%'` → **前导通配符**，索引无法定位有序区间。
> - `ORDER BY id DESC` → 如果没有合适的索引满足排序，还会额外 filesort。
> - 即使有 `order_no` 索引，`%xxx` 也用不上。
>
> **3. 优化方案（按推荐度排序）**
>
> **(a) 改写查询语义（最佳）**
> ```sql
> -- 如果业务只需要"某天的单号"，用范围代替模糊
> SELECT * FROM order_detail
> WHERE created_at >= '2026-01-01 00:00:00' AND created_at < '2026-01-02 00:00:00'
> ORDER BY id DESC LIMIT 20;
> ```
> 需要 `(created_at)` 索引。**前提：业务上能接受"按时间"而不是"按单号后缀"。**
>
> **(b) 反转查询 + 覆盖索引**
> ```sql
> -- 如果确实要按单号后缀查：加反向生成列
> ALTER TABLE order_detail ADD COLUMN order_no_rev VARCHAR(64)
>    GENERATED ALWAYS AS (REVERSE(order_no)) STORED;
> CREATE INDEX idx_order_no_rev ON order_detail (order_no_rev);
>
> SELECT * FROM order_detail
> WHERE order_no_rev LIKE REVERSE('%20260101%')   -- 前缀变成后缀
> ORDER BY id DESC LIMIT 20;
> ```
> **生成列（Generated Column）+ 索引**是 MySQL 5.7+ 的标准解法。
>
> **(c) 用 ES / 全文索引**
> 大规模模糊检索交给搜索引擎，通过 binlog（CDC）同步。
>
> **(d) 业务层约束**
> 如果 `order_no` 是系统生成且有固定格式（如 `前缀+日期+序列`），**从源头保证可前缀匹配**——这是根本解。
>
> **4. 排序的额外优化**
> `ORDER BY id DESC LIMIT 20` 如果没有合适的索引会 filesort。方案：
> - 建 `(created_at, id)` 复合索引，MySQL 8.0 支持反向扫描，`ORDER BY id DESC` 可利用（但要确认能同时满足过滤与排序）。
> - 或用延迟关联：先在索引上取 20 个 id，再回表。
>
> **5. 验证方法**
> ```sql
> EXPLAIN ANALYZE <优化后的 SQL>;   -- 看执行树 + actual time/rows（无 Extra 列）
> EXPLAIN <优化后的 SQL>;            -- 看 type / key / key_len / Extra
> ```
> 检查：`EXPLAIN` 里 `type` 不再是 `ALL`；`key` 是新建的索引；`Extra` 无 `Using filesort`；`EXPLAIN ANALYZE` 里 `actual ... rows` 从 500 万降到几十；实际 `rows_examined` 与 `Rows_sent` 同量级。
>
> **6. 通用结论**：慢日志里 `Rows_examined/Rows_sent` 的比值是最快的抓手。**比值大 → 索引问题；比值小但 Query_time 大 → 锁/IO/外部依赖问题。**

### 题 2：手写「JOIN + COUNT + 索引合并」综合优化

**题目**：以下三个查询在 100 万行的 `orders` 表上都很慢，请分别给出优化方案和预期执行计划：

```sql
-- Q1
SELECT COUNT(*) FROM orders WHERE status = 0 AND created_at > '2026-01-01';
-- Q2
SELECT u.name, COUNT(o.id) FROM users u JOIN orders o ON o.user_id = u.id
WHERE u.city = '北京' GROUP BY u.id;
-- Q3
SELECT * FROM orders WHERE user_id = 100 OR status = 0 ORDER BY created_at DESC LIMIT 10;
```

> **解题思路**
>
> **Q1**：`COUNT(*)` 会走**最窄的可用索引**。现有索引中，`idx_status_created(status, created_at)` 可以覆盖整个 WHERE 条件 → **优化器大概率直接用它做索引扫描，不回表**。检查 `EXPLAIN`：`type=range`、`key=idx_status_created`、`Extra` 无 `Using where` 回表需求。
> - 优化点：如果优化器选了 `idx_status_created` 但 `rows` 很大，说明 status=0 的数据占比高（1/5 = 20 万行）→ 这是**数据分布问题**，加索引也没用。解法：用计数表/Redis 维护 `status=0` 的总数。
> - **记住**：`COUNT(*)` 只要能走一个覆盖索引就是索引扫描，成本是"扫描的索引条目数"，不是表行数。
>
> **Q2**：
> - 问题 1：JOIN 列 `o.user_id` 上 `idx_user_created` 存在（可用），`u.id` 是主键（可用）→ JOIN 本身能走 Index Nested-Loop。
> - 问题 2：`GROUP BY u.id` 需要分组，而 `users` 的筛选条件是 `u.city='北京'`（走 `idx_city_age`）→ 优化器要先取 city='北京' 的 2.5 万个 id，再对每个 id 查 users，然后对匹配到的 orders 分组。
> - 问题 3：`COUNT(o.id)` 需要读 orders 的列。
> - **优化方案**：
>   - 建覆盖索引让聚合在索引上完成：`ALTER TABLE orders ADD INDEX idx_user_id_cover (user_id, id);`（注意 `idx_user_created` 的第二列是 created_at，不是 id）。
>   - 或者改写为**先聚合再 JOIN**（子查询聚合上推）：
>     ```sql
>     SELECT u.name, t.cnt
>     FROM (SELECT user_id, COUNT(id) cnt FROM orders GROUP BY user_id) t
>     JOIN users u ON u.id = t.user_id
>     WHERE u.city = '北京';
>     ```
>     这样 orders 的聚合只用 `idx_user_created` 的最左前缀（user_id），**用覆盖索引直接出结果**，不需要 JOIN 前先过滤 users。**这个改写把"先过滤后聚合"变成"先聚合后过滤"，聚合阶段完全不回表**——实测通常快数倍。
>   - 检查 `Extra` 是否出现 `Using temporary`（分组时排序导致）——可用 `GROUP BY u.id` 与索引顺序对齐来消除。
>
> **Q3**：
> - `OR` 的两个分支：`user_id=100`（走 `idx_user_created`，选择度极高，命中行数少）和 `status=0`（走 `idx_status_created`，命中 20 万行）。
> - **优化器大概率不会用 index_merge**（因为第二个分支选择性太差，合并 20 万行不划算），而是选一个索引 + `Using where`。
> - **优化方案**：
>   - 方案 A：**UNION ALL + 延迟关联 + 去重**
>     ```sql
>     SELECT * FROM (
>       (SELECT id FROM orders WHERE user_id = 100 ORDER BY created_at DESC LIMIT 10)
>       UNION
>       (SELECT id FROM orders WHERE status = 0 ORDER BY created_at DESC LIMIT 10)
>     ) t JOIN orders o ON o.id = t.id ORDER BY o.created_at DESC LIMIT 10;
>     ```
>     **每个分支只取 10 个候选**，总量 ≤ 20，再排序取前 10。**关键是加了 LIMIT 让每个分支都走索引范围扫描而不回表。**
>   - 方案 B：建联合索引 `(status, user_id, created_at)` 或 `(user_id, status, created_at)`——但 OR 场景下联合索引只能覆盖一个分支，收益有限。
>   - 方案 C：**改写查询语义**——业务上"user_id=100 或 status=0"通常意味着"我的订单 或 所有待处理的订单"，后者单独查更合理。**很多 OR 查询的根因是业务语义被写成了 OR，应该拆成两个查询在应用层合并。**
>
> **通用方法论（这题的真正考点）**：
> 1. 看 `type` 和 `key` → 走了什么路径。
> 2. 看 `rows` → 扫描了多少行（估算）。
> 3. 看 `Extra` → 有没有 filesort / temporary / BNL。
> 4. 看 `Rows_examined/Rows_sent` → 实际扫描与返回的比值。
> 5. **优先改写 SQL（延迟关联、UNION ALL、聚合上推），其次才是加索引**——加索引解决不了"扫描行数本来就很大"的问题。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| `possible_keys` | "`possible_keys` 里有就说明用了索引" | 它只是**候选**；真正生效看 `key` 列，`key=NULL` 就是没用索引 | |
| `rows` | "`rows` 是实际扫描行数" | 是**优化器估算**；真实值要用 `EXPLAIN ANALYZE` 或看慢日志的 `Rows_examined` | |
| `Using index` | "`Using index` 表示走了索引" | 它特指**覆盖索引**（不回表）；普通走索引但要回表时**不出现**这个标记 | |
| `Using where` | "`Using where` 表示没走索引" | 它表示"结果还要再过滤一层"，与是否走索引无关 | |
| `type=index` | "`index` 比 `ALL` 好，没问题" | `index` 是**全索引扫描**，大表上同样不可接受；只有覆盖索引场景才合理 | |
| `COUNT(1)` vs `COUNT(*)` | "`COUNT(1)` 比 `COUNT(*)` 快" | 优化器把两者等价处理，性能基本相同；`COUNT(*)` 语义更标准 | |
| `COUNT(*)` | "`COUNT(*)` 会全表扫描" | 会走**最窄的可用索引**做索引扫描，不读数据行；可 `EXPLAIN` 验证 type=index | |
| 深分页 | "`LIMIT 1000000,20` 加个索引就快了" | 加索引只减少回表，不消除"跳过"的线性扫描；正解是延迟关联或 Keyset | |
| 延迟关联 | "延迟关联就是多写一个子查询" | 内层必须**覆盖排序与过滤键**且**只查索引列**，否则优化器自己回表，收益归零 | |
| Keyset | "Keyset 分页能跳到任意页" | 只能顺序翻页；任意页码需要保存游标或用延迟关联 | |
| `rows` 排序 | "`ORDER BY` 的列在索引里就不会排序" | 还要求排序方向与索引一致（或可反向扫描），且没有跨表 join 打断顺序 | |
| Online DDL | "8.0 的 DDL 都是在线的" | 只有部分操作支持 INPLACE；**改列类型/字符集/引擎会重建全表**，必须用 gh-ost/pt-osc | |
| `ALGORITHM` | "指定 `ALGORITHM=INPLACE` 就能强制在线" | 若优化器判断不支持，会**直接报错**而不是退化为 COPY——这正是它的价值（提前失败） | |
| gh-ost | "gh-ost 只在主库操作" | 会在**从库上也建影子表并同步 DDL**，从库压力大时要先 `STOP REPLICA` | |
| pt-osc | "pt-osc 比 gh-ost 更好" | pt-osc 依赖**触发器**（表上有触发器就会失败、开销大、语句语义有坑）；gh-ost 用 binlog 更精确 | |
| `EXPLAIN ANALYZE` | "它是安全的预览工具" | 它**真的执行**语句；对 UPDATE/DELETE 会真的改数据 | |
| `EXPLAIN ANALYZE` 的输出 | "它也会输出 type 和 Extra" | 它输出的是**执行树**（`cost=` + `actual time=` + `actual rows`），**没有 `type`/`key`/`key_len`/`Extra` 列**；`type` 和 `Extra` 要用普通 `EXPLAIN` 看 | |
| `key_len` | "`key_len` 是这条语句用到的索引列总长" | 它只统计**用于定位**的列，**排序列（`ORDER BY` 用的列）不计入**（实测 `key_len=1` 而非 1+5） | |
| `Extra` 里的跳跃扫描 | "输出是 `Using index for jump scan`" | 官方已统一为 **`Using index for skip scan`**，9.2 实例实测输出的是 skip scan | |
| JOIN 优化 | "JOIN 慢就加索引" | 先看是不是 BNL（连接列无索引）；还要检查两侧列的类型和字符集是否一致 | |
| 批量写入 | "批量插入就是拼一个大事务" | 大事务会导致 undo 膨胀、回滚慢、主从延迟；应**分批提交**（5000~10000 行一批） | |
| `LOAD DATA` | "LOAD DATA 会绕过事务" | 它是普通的 DML，在事务里；仍受 binlog/redo 约束 | |
| 连接池 | "`maxActive` 越大吞吐越高" | 超过 MySQL `max_connections` 会被拒；连接数过多反而增加上下文切换和锁竞争 | |
| `maxLifetime` | "设成 0 表示永不过期" | 0 = 永不复用连接；必须设成**小于 MySQL `wait_timeout`** 的值，否则拿到已被服务端关闭的死连接 | |
| 慢日志 | "慢日志里的 `Query_time` 就是 SQL 执行时间" | 它包含锁等待时间；纯执行时间 ≈ `Query_time - Lock_time` | |
| `table_rows` | "`information_schema.TABLES.table_rows` 是精确行数" | 是**估算值**（InnoDB 采样统计），与精确 `COUNT(*)` 有差异 | |
| 删除索引 | "不用的索引直接删" | 先确认它不是外键依赖、不是复制/工具所需；用 `sys.schema_unused_indexes` 并在低峰期操作 | |
| `FORCE INDEX` | "Force index 是很好的优化手段" | 它**绕过优化器**，索引变化后会变差；只用于临时验证或统计信息失真时的应急 | |
| GROUP BY | "GROUP BY 加了索引就自动有序" | 只有 GROUP BY 的列与索引顺序一致、满足最左前缀，**且聚合是 `MIN/MAX` 或 `COUNT(DISTINCT 索引列)` 这类形态**时，才能用 `Using index for group-by`（松散索引扫描）；普通的 `COUNT(*)` 分组仍是 `Using index` 全索引扫描 | |
