# 锁 / MVCC / SQL 优化 —— 专项强化训练题库（drill）

> **定位**：本文件不是第二份八股题库。`questions/mysql-qa.md` 解决"记不记得"，本文件解决"**追问到第三层还能不能自圆其说**"。
>
> **分工**：`mysql-qa.md` 覆盖 MySQL 全域（存储引擎 / 索引 / 事务 / 日志 / 复制 / 分库分表），题型是"知识点复述"；本文件只做 **锁 / MVCC / SQL 优化** 三块的深挖，题型只有四种——**追问链**（每题 ≥2 层，第 2 层必问"改了 X 会怎样"）、**组合场景**、**反直觉陷阱**、**现场推导**。本文件里每一道题在 `mysql-qa.md` 都能找到对应的知识点条目（如 M-052 / M-089 / M-092），但**问法、追问链、答案要点全部重写**，答案写的是**本机 9.2 实测值**，不是背结论。
>
> **怎么用这份专项**：
> 1. **限时**：单题 90 秒；第五节模考卷 20 分钟 / 8 题（≈150 秒一题），模考时**不查资料**。
> 2. **先口述再查库**：动笔前先用 5 句话讲清「是什么 → 为什么 → 怎么做 → 边界 → 踩坑」，再上机跑验证命令。**只贴 SQL 输出不解释因果 = 0 分**。
> 3. **答案要点里凡是带 `实测：` 前缀的都是本机跑出来的**。遇到与面经 / 旧笔记不一致的地方，**以实测为准**，并把差异记进错题位。
> 4. **计分**：答案要点每条 1 分、追问链每层 1 分、验证命令自己跑通 1 分 → 单题满分 10 分。
> 5. **及格硬门槛**：单题 ≥6 分**且第 2 层追问必须答对**。只答对第 1 层的，按 0 分记（这正是本文件存在的理由）。
> 6. 错的题进第六节错题位，按 **1 天 / 3 天 / 7 天 / 21 天** 四次重做，节奏见 `notes/00-learning-method.md`。
>
> **环境基线（本机实测，2026-12-06；答题前先跑一遍，别背默认值）**：
> - MySQL **9.2.0** / InnoDB。主库 `127.0.0.1:3307`（库 `dblab`），从库 `127.0.0.1:3308`（实测 `super_read_only=1`、`read_only=1`）。
> - 客户端：`& 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "<SQL>"`
>   （`-h` `-P` `-u` 与值之间**必须有空格**；PowerShell 会把 `-h127.0.0.1` 在第一个小数点处拆断，报 `Unknown MySQL server host '127'`。）
> - 隔离级别 `REPEATABLE-READ`；`innodb_lock_wait_timeout=10`；`lock_wait_timeout=31536000`；`innodb_rollback_on_timeout=OFF`；`innodb_autoinc_lock_mode=2`。
> - `optimizer_switch`（实测）：`hash_join=on, skip_scan=on, block_nested_loop=on, materialization=on, semijoin=on, firstmatch=on, derived_merge=on, prefer_ordering_index=on, hypergraph_optimizer=off, mrr=on, index_condition_pushdown=on, engine_condition_pushdown=on, index_merge*=on, batched_key_access=off, subquery_to_derived=off`。
> - 统计信息：`innodb_stats_persistent=ON`、`innodb_stats_persistent_sample_pages=20`、`innodb_stats_auto_recalc=ON`、`innodb_stats_method=nulls_equal`、`innodb_stats_transient_sample_pages=8`。
> - undo / purge：`innodb_undo_tablespaces=2`（实测表空间名 `innodb_undo_001` / `innodb_undo_002`，`ROW_FORMAT=Undo`）、`innodb_max_undo_log_size=1073741824`、`innodb_undo_log_truncate=ON`、`innodb_purge_threads=1`、`innodb_purge_batch_size=300`、`innodb_purge_rseg_truncate_frequency=128`。
> - 日志：`innodb_redo_log_capacity=67108864`（64M）、`binlog_format=ROW`、`binlog_row_image=FULL`。
> - `sql_mode=ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`。
> - 数据：`users` 200000 行（`city` 8 个取值，**北京 25000 行 = 12.5%**）、`orders` 1000000 行（**`user_id=1` 恰好 10000 行**；`created_at ∈ [2026-06-10 09:11:22, 2026-12-06 09:11:22]`）、`products` 5000 行、`account` 2 行、`stock` 3 行、`dept` 3 行、`employee` 4 行、`message_log` 0 行、`id_generator` 1 行。
> - **⚠️ 数据口径纠错**：本机 `users.email` 的真实值域是 `user_<n>@db-lab.io`，**不是** `scripts/init-mysql.sql` 里写的 `@sqlforge.io`。本文件所有示例用真实值 `@db-lab.io`。
> - **⚠️ 行数口径纠错**：`information_schema.TABLES.TABLE_ROWS` 与 `EXPLAIN.rows` 都是**采样估算**。实测 `users` 真实 200000，两者都给 **199110**；`orders` 真实 1000000，两者都给 **996726**；`products` 真实 5000，给 **5135**。
> - **⚠️ 实验环境只读**：本文件所有"验证命令"都只用 `SELECT` / `SHOW` / `EXPLAIN`。需要写操作才能复现的（造死锁、造长事务、造 undo 膨胀），一律标注 `【需写操作，本环境未实跑】`，并指向 `labs/mysql/lab02-transaction-isolation/` 与 `labs/mysql/lab03-locks-deadlock/`（那两个实验已经实跑过，命令可直接借用）。

---

## 一、锁（Lock）专项 · L-01 ~ L-20

### L-01. `performance_schema.data_locks` 是一张什么表？为什么 `X` 和 `X,REC_NOT_GAP` 是两回事，而不只是"X 加了个后缀"？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **它是一张"当前时刻的行锁快照"表**，不是历史表：每个 RECORD 锁占一行，`LOCK_TYPE` 分 `RECORD` / `TABLE` / `PAGE` / `PRECISION` / `SUBTRANSACTION`，真正描述锁形状的是 `LOCK_MODE`。
  2. **本机实测到的 9.2 LOCK_MODE 词汇表**：记录级 —— `X`（next-key，锁记录 + 它前面的间隙）、`X,REC_NOT_GAP`（只锁记录，不锁间隙）、`X,GAP`（只锁间隙，不锁记录）、`X,INSERT_INTENTION`（插入意向）、`S`、`S,REC_NOT_GAP`；表级 —— `IS`、`IX`。
  3. **因果**：能不能挡住 `INSERT` 取决于**间隙有没有被锁**。`X` 含间隙 → 挡住插入；`X,REC_NOT_GAP` 不含间隙 → **插入不被挡、但 UPDATE 会被挡**。这就是"同一个 X 锁，阻塞面完全不同"的根源。
  4. **实测 A**（RR，唯一主键等值命中）：`SELECT id FROM stock WHERE id=1 FOR UPDATE` → `TABLE IX` + `PRIMARY RECORD X,REC_NOT_GAP`，`LOCK_DATA=1`。
  5. **实测 B**（RR，主键范围）：`SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE` → **4 条** `PRIMARY RECORD X`，`LOCK_DATA` 分别是 `1`、`2`、`3`、**`supremum pseudo-record`**（最后一条代表"超出最大值的那个无穷间隙"）。
  6. **陷阱**：`data_locks` 是**全局视图**。本机实测时正好有另一个会话在 `users` 上持锁，`SELECT * FROM data_locks` 会把别人的锁一起列出来——**必须按 `OBJECT_NAME` 或 `ENGINE_TRANSACTION_ID` 过滤**，否则会得出完全错误的结论。
- **追问**：
  1. `X` 与 `X,REC_NOT_GAP` 分别会挡住 `UPDATE` / `INSERT` 中的哪一个？`X,GAP` 呢？
  2. **如果把所有范围查询都改成只加 `X,REC_NOT_GAP`（等价于把 RR 的加锁行为改成 RC 那种），并发写吞吐和死锁概率分别会怎么变？当前读"结果集不重复"的语义会丢掉什么？**
  3. `X` 和 `X,GAP` 能不能出现在同一个事务里？各写一条能同时产生它们的语句。
  4. 为什么 `LOCK_DATA` 对二级索引锁长成 `'数码', 0x800000010A, 10` 这种三段式？
- **验证**：
  ```bash
  # 会话 A
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_NAME='stock';"
  ```

### L-02. Record / Gap / Next-Key / Insert Intention 的冲突矩阵：为什么插入意向锁和间隙锁不互斥，而它和 X 记录锁互斥？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **冲突矩阵的四条边**：Record↔Record（X/X 冲突、X/S 冲突、S/S 兼容）、Record↔Gap（**不冲突**，两者管的是不同对象）、Record↔Insert Intention（**冲突**）、Gap↔Insert Intention（**不冲突**，插入意向锁不是"要占住间隙"，而是"我要往间隙里插"）。
  2. **为什么 Record↔Gap 不冲突**：间隙锁锁的是"两个已有记录之间的空隙"，记录锁锁的是"那一条记录本身"。一个 INSERT 要占的是间隙，一个 UPDATE 要占的是记录，两者物理上不重叠。
  3. **为什么 Record↔Insert Intention 冲突**：插入意向锁虽然不占间隙，但它要**落到某一条具体记录上**（插入后这条记录就存在了），所以必须和那条记录上的 X 锁互斥，否则会覆盖别人未提交的修改。
  4. **关键推论**：只要有间隙锁挡着，INSERT 就进不来；而间隙锁**不会**和另一个事务的间隙锁互斥——这正是"两个事务各自持有相邻区间、互相要插对方区间"时死锁的来源。
  5. **实测**：RR 下 `SELECT id FROM stock WHERE id=99 FOR UPDATE`（记录不存在）只产生 **1 条** `PRIMARY RECORD X`，`LOCK_DATA='supremum pseudo-record'` —— 这条**就是间隙锁**（挡在 `(3, +∞)`）。
  6. **别把 `X,GAP` 和 next-key 混为一谈**：实测 `products` 上 `WHERE category='数码' FOR UPDATE` 同时出现了 `X`（next-key，500 条）和 `X,GAP`（1 条，锁在 `'服饰'` 那条记录之前）——**前者锁记录+间隙，后者纯间隙**。
- **追问**：
  1. 用一句话解释"插入意向锁不是一种间隙锁"，并举一个它会被谁挡住、不会挡住谁的具体场景。
  2. **如果把间隙锁全部去掉（切到 RC），插入意向锁还和谁冲突？死锁的成因会从"间隙互撞"变成什么？**
  3. 唯一索引等值查找、记录不存在时，加的是间隙锁还是插入意向锁？为什么插入意向锁不能顶替它？
  4. `S` 记录锁和 `X` 记录锁在"能不能并发"这件事上，和间隙锁的规则一样吗？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT OBJECT_NAME, INDEX_NAME, LOCK_MODE, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_NAME IN ('stock','products');"
  ```

### L-03. 唯一索引等值命中时为什么只加记录锁？如果这条记录换成"非唯一索引"，锁的形状会变成什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **因果**：唯一索引等值查找最多命中 1 行，且这行**一定存在**。既然不存在"别人会插进来插到我前面"的缝隙，就没必要锁间隙——锁住记录本身就够了。
  2. **实测**：`SELECT id FROM stock WHERE id=1 FOR UPDATE`（RR）→ `PRIMARY RECORD X,REC_NOT_GAP`，`LOCK_DATA=1`。`REC_NOT_GAP` 就是在声明"我只锁这条记录，**不碰它前面的间隙**"。
  3. **非唯一索引的差别**：等值命中可能命中 N 行，且**未来可能有第 N+1 行插进这个区间** → 必须用 next-key（`X`），把区间边界也锁住。
  4. **实测**：`SELECT id FROM products WHERE category='数码' FOR UPDATE`（`idx_category_price` 是非唯一索引）→ **500 条** `idx_category_price RECORD X`（next-key）。
  5. **所以"唯一索引更安全"是个陷阱**：唯一索引加的锁更少（并发度更高），**不唯一索引加的锁更多**（更安全但更堵）。
  6. 推论：把 `stock.id`（PK，唯一）换成 `stock.sku`（非唯一二级索引）做 `FOR UPDATE`，被阻塞的并发 INSERT 会从 0 个变成一整段区间。
- **追问**：
  1. 为什么"唯一索引等值命中不加间隙锁"这件事，在**记录不存在**时就完全不成立？
  2. **如果把 `products.category` 从非唯一索引改成唯一索引（或者反过来），`FOR UPDATE` 的锁条数、并发 INSERT 是否被挡、扫描行数分别怎么变？**
  3. 唯一索引 + `FOR UPDATE` 时，别的会话对**同一行**做 `FOR SHARE` 会被挡吗？对**相邻行**呢？
  4. 同样的语句换成 `LOCK IN SHARE MODE`（8.0 已废弃）在 9.2 上是什么结果？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW INDEX FROM stock; SHOW INDEX FROM products; SHOW INDEX FROM users;"
  ```

### L-04. 唯一索引等值**未命中**（记录不存在）时加的是什么锁？为什么它会让两个并发 INSERT 互相等？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **结论**：加**间隙锁（gap lock）**，不是记录锁。因为"这行不存在"正是一个**未来会被别人插进来**的状态，锁住它才能保证当前读的"结果集不再变化"。
  2. **实测**：RR 下 `SELECT id FROM stock WHERE id=99 FOR UPDATE` → **1 条** `PRIMARY RECORD X`，`LOCK_DATA='supremum pseudo-record'`。注意：**只有 1 条**，没有 `X,REC_NOT_GAP` —— 说明它是纯间隙语义。
  3. **为什么两个并发 INSERT 会互相等**：两个会话都执行 `INSERT ... VALUES (99)`，都要往 `(3, +∞)` 这个间隙里放记录；间隙被对方锁住 → 插入意向锁被间隙锁挡住 → 互相等。
  4. **这是"重复键"竞争的唯一防线**：如果没有这把间隙锁，两个 INSERT 都能插进去（先到先得），第二个在唯一索引上会撞 `1062 Duplicate entry`；有间隙锁则第二个被挡在门外，等第一个提交后才继续并撞唯一键。
  5. **RC 下的例外**：RC 下间隙锁基本不出现（唯一索引等值未命中**仍会加**，防止并发插入重复键，这是唯一例外）。RC 范围查询只加记录锁——见 L-07 实测。
  6. **业务含义**："查不到就先锁住这个坑" 是 `SELECT ... FOR UPDATE` 的隐藏语义。很多 ORM 的 `findForUpdate` 在查不到记录时返回 null，**但锁已经加上了**，这会挡住后续 INSERT。
- **追问**：
  1. 为什么"记录不存在"时不能用普通的 `X,REC_NOT_GAP`？它锁的是哪一条记录？
  2. **如果这条语句改成 RC 隔离级别，唯一索引等值未命中的间隙锁还在吗？为什么这个例外被保留下来？**
  3. 业务上"先 `SELECT ... FOR UPDATE` 查库存，查不到就插入"这种写法，在 RR 和 RC 下分别会遇到什么并发问题？
  4. 如果把 `stock.id` 换成 `stock.sku`（非唯一），"查不到"时加的锁形状会怎么变？
- **验证**：
  ```bash
  # 会话 A
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id=99 FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT INDEX_NAME, LOCK_MODE, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_NAME='stock';"
  ```

### L-05. 二级索引等值查询做 `FOR UPDATE`，到底锁了几层？"锁了 500 行"和"锁了 501 个区间"是两回事吗？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **要锁三层**：二级索引记录 → 聚簇索引记录（回表定位到的行）→ 表级意向锁。少一层都不成立。
  2. **实测**（RR）：`SELECT id FROM products WHERE category='数码' FOR UPDATE` →
     - `products / NULL / TABLE / IX` —— 表级意向排他锁；
     - `products / idx_category_price / RECORD / X` —— **500 条** next-key 锁；
     - `products / idx_category_price / RECORD / X,GAP` —— **1 条**纯间隙锁，`LOCK_DATA='服饰', 0x8000000101, 1`（锁在下一个 category 值之前）；
     - `products / PRIMARY / RECORD / X,REC_NOT_GAP` —— **500 条**对应的主键记录锁。
  3. **为什么多出那 1 条 `X,GAP`**：next-key 锁"记录 + 它前面的间隙"，最后一个匹配记录的**后继间隙**没有对应的 next-key 锁覆盖，所以 InnoDB 额外加一条纯间隙锁把区间尾巴封住。
  4. **为什么主键上是 `X,REC_NOT_GAP` 而二级索引上是 `X`**：二级索引项不是最终数据行，必须锁住间隙防止插入；聚簇索引是最终数据，等值定位唯一，只需要锁记录。
  5. **代价量级**：锁条数 ≈ `2 × 命中行数 + 1`。命中 500 行 → 1001 条锁。命中行数越多，锁结构越大，`trx_lock_structs` 越大，事务回滚/提交越慢。
  6. **推论**：在高并发下对一张 50 万行的表做二级索引 `FOR UPDATE`，等于**串行化整张表**——这不是"行锁"，这是"批量行锁"。
- **追问**：
  1. 为什么二级索引上要锁"间隙"，而主键上不用？把主键锁也改成 next-key 会有什么后果？
  2. **如果 `category` 上再多一个过滤条件（例如 `AND price > 500`），命中行数降到 100，锁条数、阻塞面、并发度分别怎么变？**（提示：next-key 的区间会不会变小）
  3. `X,GAP` 这条锁挡住的是"插入什么值"？插入 `category='服饰'` 会被挡吗？插入 `category='数码'` 呢？
  4. 如果这次查询走的是**覆盖索引**（只查 `id`），还需要锁聚簇索引吗？
- **验证**：
  ```bash
  # 会话 A
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM products WHERE category='数码' FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B（按 LOCK_MODE 聚合，避免刷屏）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, COUNT(*) AS cnt FROM performance_schema.data_locks WHERE OBJECT_NAME='products' GROUP BY INDEX_NAME, LOCK_TYPE, LOCK_MODE;"
  ```

### L-06. 二级索引**范围**查询锁的范围比命中行数大多少？为什么比等值查询更危险？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **实测**（RR）：`SELECT id FROM orders WHERE user_id=1 FOR UPDATE` → `idx_user_created RECORD X` **10025 条**、`idx_user_created RECORD X,GAP` **1 条**、`PRIMARY RECORD X,REC_NOT_GAP` **10000 条**。
  2. **10025 是怎么来的**：命中 10000 行（`orders` 里 `user_id=1` 恰好 10000 行，因为生成规则是 `n % 100 == 0` 的行映射到 `user_id = (n%100)+1`），加上 **25 个区间边界**——因为 `user_id=1` 的行在索引里**不连续**（夹着 `user_id=11, 21, 31...`），每跨一个值就多一条 next-key 锁。
  3. **等值查询只锁 1 个区间，范围查询锁的是"一串区间"**：这就是范围查询 `FOR UPDATE` 更容易变成"半张表"的原因。
  4. **回表锁是等量的**：`PRIMARY X,REC_NOT_GAP` 10000 条 → 这 10000 行对应的任何 UPDATE 都会被挡住。
  5. **规划提示**：`EXPLAIN` 对同一条查询给 `rows=21432`（估算），**实际命中 10000**——**估算高估了 2.14 倍**，这直接影响优化器选不选得上索引。
  6. **业务含义**：热点用户（`user_id=1` 有 10000 单）上做 `FOR UPDATE` 范围扫描 = **一次锁住 10000 行**。这种"热点行"是死锁与 1205 的主要来源。
- **追问**：
  1. 为什么 `user_id=1` 的行在 `idx_user_created` 上不连续？这和 `orders` 的数据生成规则（`n % 10 = 0` 是热点）有什么关系？
  2. **如果把 `user_id=1` 的查询改成 `user_id=1 AND created_at >= '2026-12-01'`（加一个范围条件），锁条数会怎么变？是变多还是变少？为什么？**
  3. 如果 `orders` 的索引改成 `(user_id, created_at)` 之外再加一个 `(user_id, id)`，锁条数会变吗？
  4. 10000 条主键记录锁里，有多少是"必要"的？有没有办法减少？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT user_id, COUNT(*) AS cnt FROM orders WHERE user_id <= 3 GROUP BY user_id; EXPLAIN SELECT id FROM orders WHERE user_id=1;"
  ```

### L-07. RC 与 RR 的间隙锁差异：为什么 MySQL 敢在 RC 下把间隙锁拿掉？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **实测对比**：同一条 `SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE`，
     - **RR**：`PRIMARY RECORD X` × **4**（`1`、`2`、`3`、`supremum pseudo-record`）——含 next-key 与间隙；
     - **RC**：`PRIMARY RECORD X,REC_NOT_GAP` × **2**（`1`、`2`）——**只有记录锁，一条间隙锁都没有**。
  2. **因果**：间隙锁存在的唯一目的是"防止当前读的结果集发生变化"。RC 的语义是"每条语句读最新已提交数据"，**本来就不承诺语句之间结果集不变**，所以不需要这层保护。
  3. **代价换收益**：去掉间隙锁 → 并发 INSERT 不再被范围查询挡住 → 并发度显著上升，**死锁概率显著下降**。这就是"很多系统把 RR 降成 RC"的主要动机。
  4. **唯一例外**：唯一索引等值查找且记录不存在时，RC **仍然加间隙锁**（L-04）——因为那里防的是"并发插入重复键"，不是"结果集变化"。
  5. **另一个后果**：RC 下 `SELECT ... FOR UPDATE` 范围查询会**幻读**（别人插进来的新行我这边当前读能看到）。RR 下靠 next-key 挡住。
  6. **降级不是免费的**：RC 的代价是"同一事务内两次读可能不同值"，应用层"先查后改"的逻辑要重新审计。
- **追问**：
  1. 用一句话说明"间隙锁是为了当前读的结果集稳定性服务的"。
  2. **如果把 RR 降成 RC，上面的 L-05 / L-06 两题（二级索引等值 / 范围 `FOR UPDATE`）的锁条数分别会变成多少？降级后最可能出现的新故障是什么？**
  3. RC 下"两个并发 INSERT 同一主键"会发生什么？为什么 RC 不能把唯一索引那条例外也去掉？
  4. 如果业务既要高并发又要"当前读不幻读"，还有别的办法吗？
- **验证**：
  ```bash
  # 会话 A：把 REPEATABLE READ 换成 READ COMMITTED 再跑一遍，对比 LOCK_MODE
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION; SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT INDEX_NAME, LOCK_MODE, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_NAME='stock' ORDER BY LOCK_MODE, LOCK_DATA;"
  ```

### L-08. 死锁的四个必要条件是什么？InnoDB 的检测机制代价在哪里？为什么它比"等锁超时"更糟？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **四要素**：① 互斥（同一资源不能同时被两个事务持有）；② 持有并等待（持有 A 的同时等 B）；③ 不可剥夺（不能强行抢走别人的锁）；④ 循环等待（等待关系成环）。**缺一不可**，所以治理手段都是"破坏其中一条"。
  2. **InnoDB 的检测**：靠 `Wait-for graph` —— 每条事务持有一个**唯一标识**，锁请求挂在"持有者"下面，形成等待图；一旦出现环就判定死锁。
  3. **代价在哪**：检测本身要遍历等待图、给事务加权（`trx_weight`，行锁多的事务权重高），并**回滚整个牺牲者事务**——不是回滚一条语句。
  4. **牺牲者选择**：`innodb_deadlock_detect=ON`（本机默认）时选**权重最小**的事务回滚，让"改的行少"的那个承担代价。
  5. **比锁超时更糟在哪**：超时（1205）只让**一条语句**失败，业务可以重试；死锁（1213）让**整个事务**回滚，事务里所有已完成的工作全部作废。
  6. **实测观测点**：`performance_schema.events_errors_summary_global_by_error` 本机实测 `ERROR_NUMBER=1213` 的 `SUM_ERROR_RAISED=0`，而 `1205` 的 `SUM_ERROR_RAISED=2`、`ERROR_NAME=ER_LOCK_WAIT_TIMEOUT`、`SQL_STATE=HY000`、`FIRST_SEEN=2026-12-06 18:52:15` —— 说明本机跑的是"等锁超时"而不是"死锁"路径。
- **追问**：
  1. 说出死锁四要素后，指出"只给一张表的两个不同行加 X 锁"这种场景为什么**不会**死锁。
  2. **如果把 `innodb_deadlock_detect` 关掉会发生什么？死锁会消失吗？代价转移到哪里？**
  3. 为什么"牺牲者选权重小的"这个策略在**批处理事务**里反而可能选错？
  4. 怎么区分"业务上偶发一次死锁"和"系统正在死锁风暴"？看哪个指标？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT ERROR_NUMBER, ERROR_NAME, SQL_STATE, SUM_ERROR_RAISED, FIRST_SEEN, LAST_SEEN FROM performance_schema.events_errors_summary_global_by_error WHERE ERROR_NUMBER IN (1205,1213); SHOW VARIABLES LIKE 'innodb_deadlock_detect';"
  ```
  > 注：`events_errors_summary_global_by_error` **没有 `QUERY_SAMPLE` 列**（本机 9.2 实测 `DESCRIBE` 确认），别照抄网上 8.0 的写法。

### L-09. 死锁治理的四种手段：每一种分别破坏了死锁四要素中的哪一条？各有什么副作用？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **统一加锁顺序**（破坏"循环等待"）：所有路径按同一顺序（如按主键升序）申请锁。副作用：需要全链路配合，且**分库分表后跨分片顺序无法统一**，此时只能靠业务分片键隔离。
  2. **降低事务粒度 / 缩短事务**（破坏"持有并等待"）：把长事务拆短，把"读"移出写事务。副作用：失去原子性，需要用幂等 + 最终一致补齐。
  3. **降级到 RC**（破坏"间隙互斥"这一类死锁）：实测 RC 下范围 `FOR UPDATE` **一条间隙锁都没有**（L-07），死锁面显著收窄。副作用：当前读会幻读、语句间读值可能变化。
  4. **用 `NOWAIT` / `SKIP LOCKED` 主动避让**（把"等待"变成"放弃"）：`SKIP LOCKED` 让任务队列认领天然无死锁。副作用：语义从"必须处理"变成"可能漏掉"，必须配补偿。
  5. **死锁重试**（最后手段，不是治理）：捕获 1213 → 回滚 → 随机退避 → 重试。副作用：活锁风险 + 事务必须可重放。
  6. **优先级**：1 > 2 > 3 > 4 > 5。**先改加锁顺序和事务边界**，别一上来就写重试。
- **追问**：
  1. 四种手段里，哪一种在**分库分表**后基本失效？为什么？
  2. **如果把"统一加锁顺序"改成"按时间戳排序"，会破坏哪个要素？为什么这样更危险？**
  3. `SKIP LOCKED` 用在"订单扣库存"和"定时任务扫描"两类场景里，分别有什么隐患？
  4. 死锁重试的次数上限怎么定？和"锁等待超时"的关系是什么？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  # 语法在 9.2 可用（EXPLAIN 只解析不执行加锁）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM stock WHERE id=1 FOR UPDATE NOWAIT; EXPLAIN SELECT * FROM stock WHERE id=1 FOR UPDATE SKIP LOCKED;"
  ```

### L-10. `lock_wait_timeout`、`innodb_lock_wait_timeout`、`NOWAIT`、`SKIP LOCKED` 四个超时/避让机制分别管什么？默认值是多少？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **`lock_wait_timeout`（本机实测 31536000 秒 = 365 天）**：管的是**元数据锁（MDL）**等待。默认几乎等于"永久等"，所以**一个 DDL 卡住能拖垮整张表**。它不属于 InnoDB，是 server 层变量。
  2. **`innodb_lock_wait_timeout`（本机实测 10 秒）**：管的是**行级锁 / 事务锁**等待。超时 → 报 **1205**。
  3. **`NOWAIT`**：不等。拿不到锁**立刻**报错（也是 1205 家族，但耗时是毫秒级而不是 10 秒）。它改的是"等待时长"而不是"超时阈值"。
  4. **`SKIP LOCKED`**：不等且**不报错**，直接跳过被锁住的行。语义从"必须处理这一行"变成"只处理我现在能拿到的"。
  5. **选型**：`NOWAIT` 用于"我必须拿到，拿不到就整个请求失败"（如幂等写入）；`SKIP LOCKED` 用于"队列消费，谁抢到谁干"（如任务分派）。
  6. **两个超时的量级差是事故的常见原因**：有人以为"10 秒超时"能兜住所有阻塞，结果 MDL 等待根本没被这个参数管住——**本机 `lock_wait_timeout=31536000` 意味着 DDL 场景下要等一年**。
- **追问**：
  1. 为什么 MySQL 把 MDL 超时和行锁超时分成两个变量、各自独立调？
  2. **如果把 `innodb_lock_wait_timeout` 从 10 改成 300，业务上会出现什么新问题？把 `lock_wait_timeout` 从 365 天改成 60 秒又会把什么问题从"卡死"变成"报错"（可能更糟）？**
  3. `NOWAIT` 报出来的错误码和 `innodb_lock_wait_timeout` 超时是同一个吗？应用层能区分吗？
  4. 如果应用层同时有"10 秒行锁超时"和"3 秒 HTTP 超时"，哪个先触发？后果有什么不同？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'lock_wait_timeout'; SHOW VARIABLES LIKE 'innodb_lock_wait_timeout'; SHOW VARIABLES LIKE 'innodb_rollback_on_timeout';"
  ```

### L-11. 1205 与 1213 的区别是什么？`innodb_rollback_on_timeout`（本机 OFF）改变了什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **1205（`ER_LOCK_WAIT_TIMEOUT`，SQL_STATE `HY000`）**：等行锁超时，**只回滚当前语句**，事务本身还活着，可以 `COMMIT` 或 `ROLLBACK`。本机实测 `ERROR_NAME=ER_LOCK_WAIT_TIMEOUT`、`SUM_ERROR_RAISED=2`。
  2. **1213（`ER_LOCK_DEADLOCK`，SQL_STATE `40001`）**：检测到死锁，**整个事务被回滚**，必须从头重试。本机实测 `SUM_ERROR_RAISED=0`。
  3. **应用层处理策略不同**：1205 → 通常是"稍后重试这一条"；1213 → **必须整个事务重放**，且要有重试上限 + 幂等保障。
  4. **`innodb_rollback_on_timeout`**（本机实测 `OFF`）：默认 OFF → 超时只回滚语句；**ON → 超时回滚整个事务**。ON 的意义是"避免语句回滚后事务处于半完成状态"，但代价是**一次超时会作废整个事务的工作量**。
  5. **一个容易忽略的点**：`ON` 时 1205 的语义就变了（整个事务没了），所以**不能盲目打开**——它会让应用层"只重试这一条"的逻辑失效。
  6. **另一个坑**：1205 的 SQL_STATE 是 `HY000`（通用错误），而 1213 是 `40001`（序列化失败）——**用 SQL_STATE 判断比用错误码更稳**。
- **追问**：
  1. 为什么 1205 的 SQL_STATE 不是 `40001`？这会影响什么框架的行为？
  2. **如果把 `innodb_rollback_on_timeout` 从 OFF 改成 ON，1205 和 1213 在应用层还有区别吗？要不要改应用层？**
  3. 事务里第一条语句超时了（1205），事务还能不能 `COMMIT` 提交之前的修改？
  4. 1213 的重试上限设成几次合理？和 `innodb_lock_wait_timeout=10` 怎么配合？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT ERROR_NUMBER, ERROR_NAME, SQL_STATE, SUM_ERROR_RAISED, SUM_ERROR_HANDLED, FIRST_SEEN, LAST_SEEN FROM performance_schema.events_errors_summary_global_by_error WHERE ERROR_NUMBER IN (1205,1213);"
  ```

### L-12. `metadata_locks` 和 `data_locks` 是两套完全不同的东西：MDL 阻塞和行锁阻塞分别怎么定位？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **MDL 保护"表结构"，data_locks 保护"数据行"**。MDL 在语句**开始解析时**就要拿，且是**表级**的；行锁在执行到具体行时才拿。
  2. **本机实测 `performance_schema.metadata_locks` 的列**：`OBJECT_TYPE, OBJECT_SCHEMA, OBJECT_NAME, COLUMN_NAME, OBJECT_INSTANCE_BEGIN, LOCK_TYPE, LOCK_DURATION, LOCK_STATUS, SOURCE, OWNER_THREAD_ID, OWNER_EVENT_ID`。其中 `LOCK_TYPE` 取 `SHARED_WRITE` / `SHARED_READ` / `SHARED_UPGRADABLE` / `EXCLUSIVE` 等；`LOCK_DURATION` 取 `TRANSACTION` / `STATEMENT`。
  3. **本机实测**：跑批期间 `dblab.orders` 上就挂着一条 `LOCK_TYPE=SHARED_WRITE, LOCK_DURATION=TRANSACTION, LOCK_STATUS=GRANTED` 的 MDL —— 证明 MDL 会**跨语句长期持有**（事务开始时拿的普通 SELECT 也会留下 SHARED_WRITE MDL）。
  4. **致命组合**：一个长事务（哪怕只是 `SELECT`）持着 SHARED MDL → 后续 `ALTER TABLE` 要 EXCLUSIVE MDL → 排队 → **后面所有普通 SELECT 也要排队等 MDL** → 整张表"假死"。
  5. **与行锁阻塞的排查路径完全不同**：行锁看 `performance_schema.data_locks` + `data_lock_waits`；MDL 看 `metadata_locks` + `sys.schema_table_lock_waits`。
  6. **一句话判据**：**"改不动" = MDL；"查得慢 / 写不进去" = 行锁**。
- **追问**：
  1. 为什么普通 `SELECT` 也要拿 MDL？如果它只拿 SHARED_READ，DDL 还会排队吗？
  2. **如果把 DDL 改成 `ALGORITHM=INSTANT`（只改元数据），MDL 的持有时间会变吗？还是一样长？**
  3. 怎么在**不重启**的情况下确认"是谁"持有那个阻塞全库的 MDL？
  4. 为什么 `mysqldump --single-transaction` 在备份期间不会被 DDL 卡住？它到底躲掉了什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT OBJECT_TYPE, OBJECT_SCHEMA, OBJECT_NAME, LOCK_TYPE, LOCK_DURATION, LOCK_STATUS, SOURCE, OWNER_THREAD_ID FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA='dblab' ORDER BY OBJECT_NAME; SELECT * FROM sys.schema_table_lock_waits;"
  ```

### L-13. 外键检查在 InnoDB 里会加什么锁？为什么它比想象中更容易造成锁升级？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **前提说明（本环境的真实情况）**：`scripts/init-mysql.sql` 建的表**没有任何物理外键**——`information_schema.REFERENTIAL_CONSTRAINTS` 为空。`orders.user_id` / `employee.dept_id` 只是**逻辑关联**，所以本机**无法实测外键锁**。本题按 InnoDB 官方行为作答，并在验证命令里给出如何确认"本库有没有外键"。
  2. **外键检查 = 父表上的 S 锁**：插入子表行时，InnoDB 会对父表对应行加**共享记录锁**（`S,REC_NOT_GAP`）；删除/更新父表行时，对子表加 `X` 锁。这是为了防止"父行在检查期间被别人改掉"。
  3. **锁会跨到别的索引上**：父表被引用的列**必须有索引**，否则 InnoDB 会对父表**全表加 S 锁** → 一条子表 INSERT 锁住整张父表。
  4. **级联删除最凶**：`ON DELETE CASCADE` 会先对子表做**范围扫描 + 逐行 X 锁**，再删父行——锁的量级和"删除一个订单"完全不成比例。
  5. **工程结论**：高并发写入的表**不要用物理外键**，用应用层保证 + 定期对账。代价是"数据可能不一致"，收益是"锁行为可控"。
  6. **反过来看**：没有外键时，"孤儿行"不会被数据库拦住，必须靠应用与巡检兜底——**这是取舍不是免费午餐**。
- **追问**：
  1. 为什么"父表的被引用列必须有索引"？没有索引时 InnoDB 具体会怎么加锁？
  2. **如果把 `orders.user_id` 加上物理外键指向 `users.id`，在 `orders` 上做批量 INSERT 时会多锁住什么？`users` 表上会出现什么锁类型？**
  3. 级联删除 vs 应用层删除，在锁和性能上差多少量级？
  4. 没有外键时，怎么发现已经产生的孤儿行？需要什么索引？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT COUNT(*) AS fk_cnt FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA='dblab'; SHOW CREATE TABLE orders;"
  ```

### L-14. `FOR UPDATE` 与 `FOR SHARE`：共享锁真的"不阻塞别人"吗？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **实测**：RR 下 `SELECT id FROM stock WHERE id=1 FOR SHARE` → `TABLE IS` + `PRIMARY RECORD S,REC_NOT_GAP`；对应的 `FOR UPDATE` 是 `TABLE IX` + `X,REC_NOT_GAP`。
  2. **S 锁的阻塞面**：S 与 S **兼容**（多读并发没问题），但 **S 与 X 冲突** → 别人来 `FOR UPDATE` / `UPDATE` 就会被挡。
  3. **更隐蔽的一条**：S 记录锁**同样不含间隙**（`REC_NOT_GAP`），但**表级是 IS 而非 IX** → 别人拿 IX 时，IS 与 IX **兼容**，所以不会互相阻塞；但一旦有人要拿**表级 X**（如 `FLUSH TABLES WITH READ LOCK`），IS 会挡住。
  4. **所以 `FOR SHARE` 的正确用途是"读并保护这一行不被改"，不是"读多写少就随便加"**。它挡的是写，不是读。
  5. **`FOR SHARE` 也会走 InnoDB 的锁系统**，不是 MVCC 的快照读——它**看最新已提交数据**，这一点和普通 `SELECT` 完全不同。
  6. **8.0 的 `LOCK IN SHARE MODE` 已废弃**，9.2 上应统一写 `FOR SHARE`（本机 `FOR SHARE` 实测正常）。
- **追问**：
  1. `FOR SHARE` 和普通 `SELECT` 在"看到的数据"上有什么不同？在"加什么锁"上有什么不同？
  2. **如果把 `FOR SHARE` 换成普通 `SELECT`，会出现什么正确性问题？换成 `FOR UPDATE` 又多了什么阻塞？**
  3. `IS` 和 `IX` 之间的兼容性是怎样的？为什么 `FOR SHARE` 不会阻塞别人的 `FOR UPDATE`（行级）？
  4. 一个"读多写少"的缓存预热场景，`FOR SHARE` 比普通 `SELECT` 多承担了什么风险？
- **验证**：
  ```bash
  # 会话 A
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id=1 FOR SHARE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_NAME='stock';"
  ```

### L-15. 乐观锁和悲观锁怎么选？`account` 表的 `version` 列是给哪种锁用的？它的重试风暴怎么防？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **悲观锁 = 提前把行锁住**（`SELECT ... FOR UPDATE`）：不需要重试，但**持锁时间 = 事务时长**，热点行上吞吐上限 = `1 / 事务时长`。
  2. **乐观锁 = 靠版本号事后检测冲突**（`account.version` 列正是为此准备的）：`UPDATE account SET balance=?, version=version+1 WHERE id=? AND version=?`；`affected_rows=0` 就是冲突。
  3. **实测**：`account` 表结构为 `id / name / balance / version`，只有 PRIMARY(id)，**没有唯一约束保护余额**——所以余额的正确性完全靠应用层保证。
  4. **乐观锁的前提**：更新条件里**必须带版本号**。漏掉 `AND version=?` 的乐观锁是假的（退化成"最后写者赢"）。
  5. **重试风暴**：冲突率高时（比如抢同一热点行）乐观锁会产生大量重试 → 大量无效写放大。防法：**指数退避 + 抖动**、**限制重试次数**、**冲突率超阈值时降级为悲观锁**。
  6. **选型判据**：**冲突率低 → 乐观锁；冲突率高 → 悲观锁**。但真正的解法通常是"减少冲突"（拆热点、分段、排队），而不是在两种锁之间选。
- **追问**：
  1. 为什么"乐观锁的重试次数"必须和"冲突率"挂钩，而不是固定 3 次？
  2. **如果把乐观锁改成悲观锁（`SELECT ... FOR UPDATE`），`account` 表上两个转账事务同时改 `id=1` 时，锁条数、死锁概率、吞吐上限分别怎么变？**
  3. 悲观锁的事务边界怎么设计才能让"持锁时间"最短？举一个转账的正确写法。
  4. 为什么"乐观锁 UPDATE 语句"本身就是一条原子操作，还需要在事务里包一层？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW CREATE TABLE account; SELECT * FROM account;"
  ```

### L-16. 死锁现场怎么读？给出"从现象到根因"的完整命令链。

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **第 1 步 · 确认类型**：`performance_schema.events_errors_summary_global_by_error` 看 `ERROR_NUMBER=1213` 的 `SUM_ERROR_RAISED` 与 `LAST_SEEN`——判断是偶发还是风暴（本机实测 1213 为 0，1205 为 2）。
  2. **第 2 步 · 拿死锁报告**：`SHOW ENGINE INNODB STATUS` 的 **LATEST DETECTED DEADLOCK** 段落，含 `LATEST DETECTED DEADLOCK` 时间戳、`*** (1) TRANSACTION:` 两个事务块、每个事务的 `SETTINGS`、`HOLDS LOCK(S)` / `WAITING FOR LOCK(S)`，以及最后 `*** WE ROLL BACK TRANSACTION (1)`。
  3. **第 3 步 · 读懂"持有的锁"**：报告里写的是 `RECORD LOCKS space id 5 page no 4 n bits 72 index `PRIMARY` of table `dblab`.`stock` lock_mode X locks rec but not gap`——`lock_mode X locks rec but not gap` 就是 `X,REC_NOT_GAP`，`lock_mode X, next key` 就是 next-key。
  4. **第 4 步 · 定位活着的等待环**（死锁已结束、看不到现场时）：`performance_schema.data_lock_waits` 的 `REQUESTING_*` / `BLOCKING_*` 两组列，配合 `data_locks` 看 `LOCK_MODE` 和 `LOCK_DATA`。
  5. **第 5 步 · 现成的汇总视图**：`sys.innodb_lock_waits`（本机实测存在，实测行数 0）把等待关系整理成人能读的表；`sys.schema_table_lock_waits` 看 MDL。
  6. **长期视角**：`performance_schema.events_statements_summary_by_digest`（`sys.statement_analysis`）看哪条 SQL 的死锁/超时最多——**这是找根因 SQL 的入口**。
- **追问**：
  1. 报告里 `lock_mode X locks rec but not gap` 和 `lock_mode X, next key` 分别对应 `data_locks` 里的哪个 `LOCK_MODE` 值？
  2. **如果死锁发生在凌晨 3 点、当时的 `SHOW ENGINE INNODB STATUS` 已经被新的死锁覆盖了，还有哪些历史证据可用？**
  3. 怎么从 `sys.statement_analysis` 里筛出"死锁元凶"？和慢查询榜怎么区分？
  4. 拿到死锁报告后，第一件事是改代码还是改参数？给出判断顺序。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT COUNT(*) AS innodb_lock_waits FROM sys.innodb_lock_waits; SELECT * FROM sys.schema_table_lock_waits; SELECT digest_text, count_star, sum_errors, sum_lock_time FROM performance_schema.events_statements_summary_by_digest ORDER BY sum_errors DESC LIMIT 5;"
  ```

### L-17. `innodb_autoinc_lock_mode=2`（本机实测）意味着什么？它和"自增 ID 是热点"这个说法矛盾吗？

- **难度**：★★★☆☆　**频率**：低频
- **参考答案要点**：
  1. **mode 2 的语义**：`INSERT ... VALUES`（**已知行数**）走"轻量互斥锁"分配 ID——**每个语句一次**，不预分配；`INSERT ... SELECT`（行数未知）走"表级自增锁"，**持有到语句结束**。
  2. **实测**：本机 `@@innodb_autoinc_lock_mode=2`（9.2 的内建默认；8.0 的默认是 1）。mode 1 是"预分配一批 ID，语句结束释放"，吞吐更好但 `INSERT ... SELECT` 会退化成表级锁。
  3. **和"自增 ID 是写入热点"的关系**：**热点来自 B+ 树最右端页的争用，不来自 ID 分配器**。mode 2 的分配器是一次极短的 mutex；真正的争抢点是**插入位置**——所有新行都插到聚簇索引最右端，页分裂与 latch 竞争在此发生。
  4. **所以"换 UUID 就没热点了"是错的**：UUID 消除了"最右端插入"，但引入了**随机插入的页分裂 + 二级索引变宽**（`notes/mysql/01` 与 `02` 有推导）。
  5. **真正的解法**：分库分表用号段模式（`id_generator` 表正是为此建的，`uk_tag(biz_tag)` 唯一索引）；单库场景用自增 + 分段预留。
  6. **mode 2 的代价**：`INSERT ... SELECT` 会在语句期间持有表级自增锁 → **和该表的所有插入互斥**（实测参数下）。大批量导入时应显式指定 ID 或用 `INSERT ... SELECT` 之外的方式。
- **追问**：
  1. mode 1 / 2 / 3 的区别各是什么？9.2 保留哪些、废弃了哪些？
  2. **如果把 `innodb_autoinc_lock_mode` 从 2 改成 1（8.0 的默认），`INSERT ... SELECT` 的并发行为会变好还是变坏？`INSERT ... VALUES` 呢？**
  3. 自增主键的"热点"和 B+ 树最右端页的关系是什么？页里放不下时会发生什么？
  4. 号段模式（`id_generator`）是怎么绕开这个热点的？它自己会不会成为新热点？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'innodb_autoinc_lock_mode'; SHOW CREATE TABLE id_generator; SELECT * FROM id_generator;"
  ```

### L-18. 行锁什么时候会变成"表级阻塞"？四个候选：意向锁、MDL、`LOCK TABLES`、全表扫描加锁。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **InnoDB 没有"行锁升级成表锁"这回事**——行锁永远是行级的。真正"变表级"的是**表级锁/MDL**，它们与行锁通过**意向锁**协调。
  2. **实测**：任何带 `FOR UPDATE` 的语句都会先在表上放一个 `TABLE IX`（意向排他锁）。`IX` 与 `IX`/`IS` **兼容**，所以多个行级事务互不阻塞——这是"行级并发"能成立的前提。
  3. **但 `IX` 会挡住表级 X**：例如 `FLUSH TABLES WITH READ LOCK`、`LOCK TABLES ... WRITE`、以及需要 EXCLUSIVE MDL 的 DDL。这时**整张表的所有访问都要排队**。
  4. **更隐蔽的一条：全表加锁**。没有合适索引的 `SELECT ... FOR UPDATE` 会**扫描并锁住整张表的每一行**（`LOCK_MODE` 是 `X,REC_NOT_GAP`，但条数 = 全表行数）——**行为上等价于表锁，机制上仍是行锁**。`orders` 100 万行时这是灾难。
  5. **判定方法**：看 `data_locks` 里 `LOCK_MODE='X,REC_NOT_GAP'` 的条数——**接近表行数 = 全表加锁**。本机 `orders` 真实 100 万行，若某事务锁了 100 万条 `PRIMARY` 记录，就是这种情况。
  6. **治理**：给 `FOR UPDATE` 的查询条件**补上索引**（让它走 `ref`/`eq_ref` 而非 `ALL`），并用 `EXPLAIN` 先确认 `type` 不是 `ALL`。
- **追问**：
  1. 为什么"行锁升级成表锁"这个说法在 InnoDB 里是错的？在哪些引擎里是对的？
  2. **如果 `SELECT ... FOR UPDATE` 的 WHERE 条件没有可用索引（`type=ALL`），它会锁住多少行？和 `LOCK TABLES` 的区别在哪？**
  3. `IX` 意向锁本身在什么时候会成为瓶颈？
  4. 怎么在**执行前**（而不是事后看 data_locks）就判断"这条 `FOR UPDATE` 会锁爆"？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM orders WHERE amount = 13.37 FOR UPDATE; EXPLAIN SELECT * FROM orders WHERE id = 12345 FOR UPDATE;"
  ```

### L-19. 锁等待是排队还是抢占？会发生饿死吗？`trx_weight` 在这里起什么作用？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **排队，不抢占**：InnoDB 的行锁是**队列模型**——后来的请求排在后面，前面释放了才轮到后面。不会像 Java `synchronized` 那样" barge"（插队）。
  2. **不死锁**：因为是**公平队列**，不会出现"后来的饿前面的"。`InnoDB` 的锁队列是 FIFO 的。
  3. **但会被"大事务"拖死**：一个持有 10000 条锁的事务（在 `orders` 上做热点用户 `FOR UPDATE`）会让后面所有请求等它提交，**它一慢，全体超时**。这是"饿死"的现实版本——不是抢不到锁，是**等太久**。
  4. **`trx_weight`**：InnoDB 给每个事务一个权重（`information_schema.INNODB_TRX.trx_weight`，实测列为 `trx_weight bigint unsigned`），**权重小的优先被选为死锁牺牲者**。权重与它持有的锁数量 / undo 大小相关。
  5. **所以"批处理事务"最危险**：它持有的锁多、undo 大，权重高 → 在死锁中**不容易被牺牲** → 别的业务事务反复被牺牲并重试。
  6. **治理**：把批处理拆成小事务（每批几千行就提交），既减小权重也缩短持锁时间。
- **追问**：
  1. 为什么"公平队列"反而意味着大事务的破坏力更大？
  2. **如果把批处理事务从"一次锁 100 万行"改成"每 1000 行提交一次"，`trx_weight`、死锁牺牲概率、undo 体积分别怎么变？**
  3. 队列里等锁的事务，在等待期间**持不持有**已经拿到的锁？（提示：它们的快照读还是可用的）
  4. 怎么观测"当前锁队列有多长"？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT trx_id, trx_state, trx_weight, trx_rows_locked, trx_lock_structs, trx_mysql_thread_id, LEFT(trx_query,80) AS q FROM information_schema.INNODB_TRX; SHOW GLOBAL STATUS LIKE 'Innodb_row_lock%';"
  ```

### L-20. 实操陷阱：`data_locks` 读错会得出完全相反的结论。本机就踩到了。

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **陷阱本体**：`performance_schema.data_locks` 是**全局视图**，返回**当前所有会话**持有的锁。本机实测：在跑锁实验时，**另一个会话**（thread 94，`SELECT SLEEP(50)`）正持有 `users` 表的 `PRIMARY RECORD X,REC_NOT_GAP`（`LOCK_DATA` 一度是 1、后来变成 2，说明它在**逐行推进**）。我第一次查 `data_locks` 看到的 `users` 锁**根本不是我自己的事务**。
  2. **两个必须做的过滤**：按 `OBJECT_NAME`（看某张表）或按 `ENGINE_TRANSACTION_ID` / `THREAD_ID`（看某个事务）。后者更精确。
  3. **配套手段**：用 `information_schema.INNODB_TRX` 的 `trx_mysql_thread_id` 把事务和线程对上；用 `performance_schema.threads` 把线程和连接对上。
  4. **另一个坑**：`data_locks` 只有**持有中**的锁。**等锁的事务在 `data_lock_waits` 里，不在 `data_locks` 里**（`data_locks` 里看到的是它**已经拿到**的那些锁）。
  5. **再一个坑**：`SHOW ENGINE INNODB STATUS` 的 `LIST OF TRANSACTIONS FOR EACH SESSION` 里，会出现一堆 `---TRANSACTION 282799228656792, not started` —— 那些是 server 层的**内部只读事务**，不是你的业务事务，**不要被它们的 trx_id 吓到**（本机实测它们的 trx_id 是 18 位大数，与 InnoDB 的 trx_id counter 完全是两套编号）。
  6. **口径提醒**：本机实测 InnoDB 状态里同时有 `Trx id counter 5697`（InnoDB 事务 ID，6~7 位）和 `282799228656792`（server 内部事务 ID，15 位）——**两套 ID 不要混用**。
- **追问**：
  1. `data_locks` 里 `LOCK_STATUS` 还有什么取值？`GRANTED` 之外的是什么？
  2. **如果一个事务在等锁，它的锁在 `data_locks` 里能看到吗？应该去哪里看？**
  3. 为什么 `SHOW ENGINE INNODB STATUS` 里的 `Trx id counter` 和 `information_schema.INNODB_TRX.trx_id` 是一套，而 `LIST OF TRANSACTIONS` 里的 15 位 ID 是另一套？
  4. 想精确观测"我的事务"持有的锁，最省事的过滤条件是什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT ENGINE_TRANSACTION_ID, THREAD_ID, OBJECT_NAME, INDEX_NAME, LOCK_MODE, LOCK_STATUS, LOCK_DATA FROM performance_schema.data_locks WHERE OBJECT_SCHEMA='dblab' ORDER BY OBJECT_NAME, ENGINE_TRANSACTION_ID;"
  ```

---

## 二、MVCC 专项 · V-01 ~ V-18

### V-01. 四种隔离级别分别禁止什么、允许什么？为什么 `SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE-READ` 会直接语法报错？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **四种级别**（MySQL 默认 RR）：RU 允许脏读、允许不可重复读、允许幻读；RC 禁止脏读、允许不可重复读、允许幻读；RR 禁止脏读、禁止不可重复读、**"幻读"由 next-key 锁物理阻止**（快照读看不见）；SERIALIZABLE 把所有读变成当前读 + 表级 S 锁。
  2. **语法坑（本机实测）**：`SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE-READ` → `ERROR 1064 (42000) ... near '-READ' at line 1`。**必须写成 `REPEATABLE READ`（空格）**。连字符形式只在 `@@transaction_isolation` 的**变量值**里出现（实测值就是 `REPEATABLE-READ`）。
  3. **作用域三档**：`SET GLOBAL`（新连接生效）、`SET SESSION`（本连接生效）、`SET TRANSACTION`（**下一个**事务生效，仅影响随后开始的事务）。本机实测 `@@transaction_isolation=REPEATABLE-READ`。
  4. **改隔离级别不是免费的**：RR→RC 会改变"同一事务内两次读是否同值"这个**应用层可观测语义**，必须审计"先查后改"的逻辑。
  5. **SERIALIZABLE 不是"更安全"就更好**：它把普通 SELECT 变成加锁读，吞吐直接塌掉，通常只用于极短的对账事务。
  6. **应用层连接池要特别注意**：`SET SESSION` 只在**建立连接时**设置一次才有效；如果连接池复用连接而没重置会话状态，一个连接上的 `RC` 会污染后续所有借用者。
- **追问**：
  1. 为什么 `SET TRANSACTION ISOLATION LEVEL` 必须在事务开始前执行？在事务中执行会报什么错？
  2. **如果把一个连接池的隔离级别从 RR 改成 RC，哪些"看起来没问题"的业务会突然出现偶发数据不一致？举一个具体的算账场景。**
  3. `SET SESSION TRANSACTION READ ONLY` 和 `SET TRANSACTION ISOLATION LEVEL` 能不能在一个语句里一起写？
  4. 为什么 `@@transaction_isolation` 的值带连字符，而 `SET` 语句里的关键字不带？哪个才是官方语法？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT @@transaction_isolation, @@session.transaction_isolation, @@global.transaction_isolation; SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE-READ;"
  ```
  > 最后一条会报 1064，这是**故意的**——对照一下正确写法 `SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;`。

### V-02. Read View 的四个字段是什么？为什么 `max_trx_id` 取"下一个将要分配的事务 ID"？本机能直接看到它吗？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **四字段**：`m_ids`（创建 read view 时**尚未提交**的活跃事务 ID 列表）、`min_trx_id`（`m_ids` 中最小值）、`max_trx_id`（**下一个将要分配**的事务 ID）、`creator_trx_id`（创建者自己的事务 ID）。
  2. **判定流程**：`trx_id == creator_trx_id` → 可见（读己之写）；`trx_id >= max_trx_id` → 不可见；`trx_id < min_trx_id` → 可见；否则查 `m_ids` 名单，命中即不可见。
  3. **为什么 max 是"下一个"**：事务 ID 是**先分配后执行**的。记"当前最大 ID"无法区分"ID=100 的事务在快照时已提交"和"刚分配还没跑"。取"下一个"后，所有 `>= max_trx_id` 的事务**必然尚未开始**，一步判定不可见，不必进 `m_ids`。
  4. **本机能直接看到它！**：`SHOW ENGINE INNODB STATUS` 的每个事务块里有一行 **"Trx read view will not see trx with id >= 5701, sees < 5701"** —— 这就是 `max_trx_id=5701` 的人类可读形式（本机实测，原文照抄）。
  5. **同一段还有一句"0 read views open inside InnoDB"**——这是该事务当前打开的 read view 个数。实测：RR 下做过快照读的事务 = **1**，RC 下 = **0**（语句结束即释放），只做过当前读没做快照读的 = **0**。
  6. **所以 `max_trx_id` 的语义可以直接被验证**：它是"快照时刻的全局事务 ID 水位线"，不是任何一条真实事务的 ID。
- **追问**：
  1. `min_trx_id` 在 `m_ids` 为空时取什么值？这个分支为什么不会出错？
  2. **如果 `creator_trx_id` 不在 `m_ids` 里（自己已提交），可见性判断里"自己可见"这条还要保留吗？为什么？**
  3. 用 "Trx read view will not see trx with id >= 5701, sees < 5701" 这一行，推断当时**有没有**别的事务正在跑（活跃但未提交）？
  4. 为什么 `max_trx_id` 能作为"水位线"，而 `m_ids` 不能？
- **验证**：
  ```bash
  # 会话 A（制造一个带 read view 的事务）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id=1 FOR UPDATE; SELECT COUNT(*) FROM account; SELECT SLEEP(25); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'Trx read view|read views open|ACTIVE \d+ sec' -Context 0,0
  ```

### V-03. 快照读、当前读、半一致读（semi-consistent read）分别是什么？半一致读到底在什么场景出现？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **快照读（consistent read）**：普通 `SELECT`，走 MVCC 读版本链，**不加行锁**，看到的是 read view 决定的历史版本。实测：RR 下 `SELECT id FROM stock WHERE id=1`（事务中）→ `data_locks` 里 `stock` **一条锁都没有**。
  2. **当前读（locking read / current read）**：`SELECT ... FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`，以及所有 `UPDATE` / `DELETE` / `INSERT`。读**最新已提交版本**，并且**加行锁**。实测：`FOR UPDATE` → `TABLE IX` + `X,REC_NOT_GAP`。
  3. **半一致读**：MySQL 特有的折中——`UPDATE` 扫描到一条**被别的事务锁住且未提交**的行时，**先不做等待判定**，用"最新已提交版本"判断 WHERE 条件是否仍然成立；**不成立就跳过（不等待）**，成立才去等锁。
  4. **半一致读的价值**：让 `UPDATE` 在**半一致读（semi-consistent read）**下能跳过"反正会被别人回滚掉"的行，减少无谓的锁等待与死锁。它**只存在于 UPDATE 的扫描阶段**，不是一种独立的读类型。
  5. **记忆锚点**：**快照读 = MVCC + 无锁；当前读 = 锁 + 最新版；半一致读 = UPDATE 扫描时的"先看最新版再决定要不要等"**。
  6. **关键推论**：因为 `UPDATE` 走当前读而"校验"常走快照读，**混用会让同一个事务对同一行看到两个值**——这是算错钱的根源（见 V-17）。
- **追问**：
  1. 半一致读能不能让 `UPDATE` 绕过"行被锁住"这件事？不能的话它到底优化了什么？
  2. **如果一条 UPDATE 的 WHERE 条件用快照读判断、而实际加锁用当前读，会出现什么"明明校验通过却被覆盖"的情况？**
  3. 为什么 `INSERT` 属于"当前读"？它读的是什么？
  4. `SELECT ... FOR UPDATE` 在 RC 和 RR 下，"读最新值"这一点有区别吗？
- **验证**：
  ```bash
  # 快照读不加锁
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id=1; SELECT SLEEP(15); ROLLBACK;"
  # 另一个会话观察：stock 上无锁
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT COUNT(*) AS stock_locks FROM performance_schema.data_locks WHERE OBJECT_NAME='stock';"
  ```

### V-04. RC 和 RR 的 read view 在**什么时候**创建？本机怎么直接测出来？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **RR**：**第一次快照读语句**时创建一次，整个事务复用。**`START TRANSACTION` 本身不创建 read view**。
  2. **RC**：**每条快照读语句**都创建一个新 read view，语句结束后立即释放。
  3. **本机实测方法（这是本文件最有用的一条验证）**：让事务先做一次当前读（这样它会被登记进 InnoDB 事务列表，能在 `SHOW ENGINE INNODB STATUS` 里被看到），再做一次快照读，然后看状态里的 read view 计数：
     - **RR**：`1 read views open inside InnoDB`；
     - **RC**：`0 read views open inside InnoDB`；
     - **只做当前读、没做快照读**：**`0 read views open inside InnoDB`**。
  4. **第三行最有价值**：它直接证明了"**read view 是在第一次快照读时创建的，不是 `BEGIN` 时创建的**"。
  5. **为什么 RC 看不到 read view**：RC 的 read view 生命周期只有一条语句，语句结束就释放了，所以观测时早已归零。
  6. **业务推论**：RC 下**每条 SELECT 都是一次"最新快照"**，所以不能依赖"事务内读到的值不变"做任何假设。
- **追问**：
  1. 为什么纯快照读的 RR 事务在 `SHOW ENGINE INNODB STATUS` 的 TRANSACTIONS 列表里**根本看不到**？它连事务 ID 都没有吗？
  2. **如果一个 RR 事务先做了 30 秒的写、然后才第一次读，它的 read view 会在什么时刻建立？能看到这 30 秒内别人提交的数据吗？**
  3. RC 下"每条语句一个新 view"会带来什么 undo 回收上的差异？
  4. 怎么用一条只读 SELECT 就能判断"当前连接的事务里有没有正在使用的 read view"？
- **验证**：
  ```bash
  # RR：FOR UPDATE（进事务列表）+ 快照读
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id=1 FOR UPDATE; SELECT COUNT(*) FROM account; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'read views open inside InnoDB'
  # 把 REPEATABLE READ 换成 READ COMMITTED 重跑，读 views 数变成 0
  ```

### V-05. MVCC 的多版本从哪来？为什么放在 undo 而不是单独建一张版本表？版本链是怎么串起来的？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **版本藏在行记录里**：每行有两个隐藏列 `DB_TRX_ID`（6 字节，最后修改该行的事务 ID）和 `DB_ROLL_PTR`（7 字节，指向 undo 里的旧版本）。undo 记录自己也有 `DB_ROLL_PTR`，于是**版本链**自然形成。
  2. **不放独立版本表的三个理由**：① 独立表需要维护"行 ID → 版本列表"的映射，**每次读都多一次随机 IO**；② 版本表与主表分离，**破坏聚簇索引的局部性**；③ undo 按事务分组存放，**同一行的历史版本天然聚集**，沿链遍历是顺序读。
  3. **遍历代价 = O(链长)**：一行被更新 N 次，快照读可能要沿链走 N 层。这就是"长事务 + 高频更新 = 读越来越慢"的机制。
  4. **链走到头**：说明这行在快照时刻"还不存在"（或是本事务插入后又删除）→ 返回"该行不存在"。
  5. **undo 的双重身份**：既是**回滚**的依据（逆操作），也是 **MVCC 的版本来源**。它和 redo 的分工是：redo = 物理、崩溃恢复；undo = 逻辑、回滚 + MVCC。
  6. **实践含义**：undo 的体积直接等于"未回收的历史版本总量"。长事务会让它只增不减（见 V-09）。
- **追问**：
  1. 为什么 undo 里存的是"完整的行镜像"而不是"差量"？差量在什么情况下更省？
  2. **如果一行被更新了 1000 次而事务一直不提交，undo 会膨胀到多大？快照读这一行要遍历多少次？**
  3. undo 是"物理"还是"逻辑"日志？和 redo 的区别用一句话说清。
  4. 为什么"读己之写"在版本链上一定能找到自己的版本？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT name, count FROM information_schema.INNODB_METRICS WHERE name LIKE '%history%' OR name LIKE '%undo%' ORDER BY name; SHOW VARIABLES LIKE 'innodb_max_undo_log_size'; SHOW VARIABLES LIKE 'innodb_undo_log_truncate'; SHOW VARIABLES LIKE 'innodb_undo_tablespaces';"
  ```

### V-06. RC 和 RR 的实际差异到底是什么？除了"能不能重复读"，还有什么被改变了？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **表面差异**：RC 每次快照读新建 view → 同一事务内两次读可能不同值；RR 全程复用 → 同一事务内快照读恒定。
  2. **更深的差异一：锁**。实测：RC 下 `SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE` **只有 2 条 `X,REC_NOT_GAP`**，RR 下有 **4 条 next-key**（含间隙）→ RC 的当前读**不阻止区间内插入** → **当前读也会幻读**。
  3. **更深的差异二：undo 回收**。RC 的 read view 生命周期只有一条语句 → 旧的 view 很快失效 → purge 条件更容易满足 → **undo 回收更快**。
  4. **更深的差异三：gap lock**。RR 才有 gap lock / next-key lock（唯一索引等值未命中的那条间隙锁除外）→ **RC 的死锁概率显著更低**。
  5. **更深的差异四：主从一致性读**。`START TRANSACTION WITH CONSISTENT SNAPSHOT` 在 RC 下**不生效**（实测语法可用，但语义上 RC 本来就每语句新建 view）。
  6. **结论**：RR→RC 的代价不只是"可能读到新值"，而是**语义面整体变松**：锁更少、undo 回收更快、死锁更少，代价是**一致性保证变弱**。选型要看业务对"同事务内数据一致"的依赖有多强。
- **追问**：
  1. RC 下"当前读幻读"具体怎么复现？和 RR 的差别在 `data_locks` 里看得到吗？
  2. **如果把一个 RR 事务改成 RC，undo 表空间的膨胀速度会变快还是变慢？依据是什么？**
  3. RC 的"每语句新 view"对**长事务**的 undo 影响还剩多少（是不是完全消除了）？
  4. 哪些业务**必须**留在 RR？举两个具体的。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'transaction_isolation'; SELECT @@session.transaction_isolation; SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED; SELECT @@session.transaction_isolation;"
  ```

### V-07. MySQL 的 RR 到底解决没解决幻读？官方口径和 InnoDB 实现分别怎么说？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **官方口径**：MySQL 文档在 RR 下写的是"不会出现幻读（phantom）"，但同时在同一节的对照表里标注：InnoDB 在 RR 下用 **next-key / gap lock** 阻止"当前读"的幻读，而**快照读**的幻读是靠 MVCC 让新行**不可见**。
  2. **快照读的幻读 = 看不见，不是被阻止**。别人可以插入新行，只是本事务的 read view 冻结了，看不到 → 两次 `COUNT(*)` 返回同样的行数。
  3. **当前读的幻读 = 被物理阻止**。实测支撑：`stock` 上 `BETWEEN 1 AND 2` 的 next-key 锁把 `(1,2]`、`(2,3]` 连同 supremum 都锁住 → 别人插不进来 → 当前读看到的行集合不变。
  4. **RC 下例外**：RC 只有记录锁（实测 2 条 `X,REC_NOT_GAP`，无间隙）→ **别人能插入 → 当前读也会幻读**。
  5. **跨库对比**：PostgreSQL / SQL Server 的 RR 用行版本链实现，快照读不加锁 → **并发插入不被阻止 → 幻读依然存在**。MySQL 更"强"但更"重"（并发度低、死锁多）。
  6. **业务结论**：需要"我查完之后，别人插的行在我提交前不能出现" → **必须用当前读（加锁）**，快照读给不了这个保证。
- **追问**：
  1. 为什么"官方说解决了幻读"和"快照读其实只是看不见"这两句话不矛盾？
  2. **如果把 RR 改成 RC，上面第 4 条会怎样？业务上哪些幻读是"看不见"（安全），哪些是"看得见"（危险）？**
  3. MySQL 用 next-key 阻止幻读，PostgreSQL 用 SSI 检测幻读，各自的代价是什么？
  4. 唯一索引等值未命中时的那条间隙锁，在 RC 下还留着——它挡的是哪一种幻读？
- **验证**：
  ```bash
  # RR 下范围 FOR UPDATE 的间隙锁（挡住插入）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION; SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE; SELECT SLEEP(20); ROLLBACK;"
  # 会话 B 观察 LOCK_MODE='X'（next-key，含间隙）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT LOCK_MODE, COUNT(*) FROM performance_schema.data_locks WHERE OBJECT_NAME='stock' GROUP BY LOCK_MODE;"
  ```

### V-08. purge 的回收条件是什么？为什么 RC 下 undo 回收更快？"undo 满了"是真的会报错吗？

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  1. **四种 undo 类型**：`INSERT_UNDO`（插入的逆 = 删除）、`UPDATE_UNDO`、`DELETE_UNDO`（标记删除）、`TRUNCATE_UNDO`（8.0 新增）。
  2. **回收条件**：一个 undo 版本只有在**没有任何活跃 read view 需要它**时才能被清掉——具体是"该版本对应的事务已提交"且"所有活跃 read view 都不会再回溯到它"。RR 的 view 跟随整个事务 → 长事务卡住 purge；RC 的 view 只活一条语句 → 回收快。
  3. **"undo 满了"不是报错**：本机实测 `innodb_max_undo_log_size=1073741824`（1GB）、`innodb_undo_log_truncate=ON`、`innodb_undo_tablespaces=2`（实测表空间名 `innodb_undo_001` / `innodb_undo_002`）。**单个 undo log 超过 `innodb_max_undo_log_size` 会触发内部强制 purge 并截断**，而不是"满了直接失败"。
  4. **回收的是"历史"，不是"空间"**：purge 删掉 undo 记录，**undo 表空间文件不会自动变小**（需要实例重建才能缩）。
  5. **本机实测 purge 相关参数**：`innodb_purge_threads=1`（9.2 默认 1，5.7 是 4）、`innodb_purge_batch_size=300`、`innodb_purge_rseg_truncate_frequency=128`。
  6. **观测口径纠错（重要）**：**`information_schema.INNODB_TRX` 在 9.2 里没有 `trx_rseg_history_len` 列**（本机 `DESCRIBE` 实测确认）。正确口径是 `SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len';`（本机实测 count=0）或 `SHOW ENGINE INNODB STATUS` 里的 **`History list length`**（本机实测 0）。
- **追问**：
  1. 为什么 `INSERT_UNDO` 更容易被清理？
  2. **如果把 `innodb_purge_threads` 从 1 调到 4，undo 回收速度、CPU 占用、purge 与 DDL 的相互影响分别怎么变？**（5.7 默认就是 4）
  3. "undo 满了会报错"这个说法从哪来的？在 8.0/9.2 上真实行为是什么？
  4. 为什么说"purge 只能回收历史，回收不了空间"？想要空间怎么办？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len'; DESCRIBE information_schema.INNODB_TRX; SHOW VARIABLES LIKE 'innodb_purge%'; SHOW VARIABLES LIKE 'innodb_undo%'; SELECT NAME, SPACE, ROW_FORMAT FROM information_schema.INNODB_TABLESPACES WHERE NAME LIKE '%undo%';"
  ```

### V-09. 长事务怎么把 undo 撑爆、又把查询拖慢？`history list length` 该怎么看？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **因果链**：长事务持有 read view → purge 不能回收它之后的所有 undo → undo 表空间膨胀 → **同一行的版本链变长** → 快照读要沿链遍历更多层 → 读放大 + Buffer Pool 被 undo 页挤占。
  2. **第一现场是 `history list length`**：本机实测 `SHOW ENGINE INNODB STATUS` 里有 **`History list length 0`**（正常）。这个值持续增长 = 有长事务或 purge 跟不上。
  3. **第二个现场是长事务本身**：`information_schema.INNODB_TRX` 的 `trx_started` / `trx_rows_modified` / `trx_weight` / `trx_mysql_thread_id`。本机实测该表有 `trx_started`、`trx_weight`、`trx_rows_modified`、`trx_is_read_only`、`trx_isolation_level` 等列。
  4. **第三个现场是复制**：`orders` 上一个大事务会让从库串行回放 → 延迟飙升。本机从库 3308 实测 `Replica_IO_Running=Yes`、`Replica_SQL_Running=Yes`、`Seconds_Behind_Source=0`（空闲时）。
  5. **本机实测的对照**：那个并行 agent 的事务在 `SHOW ENGINE INNODB STATUS` 里显示 `---TRANSACTION 5694, ACTIVE 146 sec / 3550 lock struct(s), heap size 499832, 20026 row lock(s)` —— **146 秒 + 20026 行锁**就是典型长事务长相。
  6. **治理顺序**：① **先干掉长事务**（根因，优先级最高）；② 应用层给事务加超时 / 拆小；③ 再考虑调 `innodb_purge_threads` / `innodb_max_undo_log_size`（这些是缓解，不是根治）。
- **追问**：
  1. 为什么"调大 `innodb_max_undo_log_size`"是治标不治本？
  2. **如果一个报表 SQL 每小时跑一次、每次跑 5 分钟，它对 undo 的影响是持续的还是脉冲式的？purge 能不能在这 5 分钟的间隙里追回来？**
  3. `trx_weight` 大的事务除了"死锁时不容易被牺牲"，还有什么影响？
  4. 怎么在**不重启**的情况下发现"是谁"开了长事务（拿到应用名 / 用户 / 来源 IP）？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'History list length|Trx id counter|ACTIVE \d+ sec'
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT trx_id, trx_state, trx_started, trx_rows_modified, trx_rows_locked, trx_weight, trx_mysql_thread_id, trx_isolation_level FROM information_schema.INNODB_TRX;"
  ```

### V-10. MVCC 已经让读不加锁了，为什么还需要行锁？两者各管什么？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **MVCC 只解决"读"**：快照读拿旧版本，不阻塞也不被阻塞（实测：事务里 `SELECT id FROM stock WHERE id=1` 之后 `data_locks` 里 `stock` 零锁）。
  2. **锁解决"写-写冲突"**：两个事务同时改同一行，必须串行化，否则丢失更新。
  3. **锁还解决"范围"问题**：MVCC 只能让你"**看不见**"别人插的行，**不能让你"插不进去"**。挡住插入必须靠 gap / next-key lock（实测 `stock` 上 `BETWEEN 1 AND 2` 的 `X` next-key 就是干这个的）。
  4. **锁还承担唯一性校验**：插入前检查键是否重复、是否被外键引用，这些检查必须在锁保护下做，否则会读到不一致状态。
  5. **一句话分工**：**MVCC 管"历史可见性"，锁管"当下互斥"**。快照读走前者，当前读写后者。
  6. **实践含义**：一个事务里既有大批量快照读、又有少量当前读时，**当前读的范围可能被意外放大**——所以"读-改-写"语句的扫描范围必须尽量走唯一索引（见 L-18 的 `type=ALL` 全表加锁）。
- **追问**：
  1. 为什么"唯一性检查"必须在锁保护下做，不能靠 MVCC？
  2. **如果把一条 `UPDATE` 的 WHERE 条件改成走唯一索引（从 `type=ALL` 变成 `type=eq_ref`），锁条数会从什么量级降到什么量级？**
  3. 快照读不阻塞写入，那 MVCC 下"写-写"的问题具体由谁兜底？
  4. 如果完全去掉 gap lock，MVCC 还成立吗？会缺哪一块能力？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM orders WHERE amount = 13.37 FOR UPDATE; EXPLAIN SELECT * FROM orders WHERE id = 12345 FOR UPDATE; SELECT name, count FROM performance_schema.data_locks;"
  ```

### V-11. binlog、undo、redo 的分工是什么？为什么"MVCC 靠 undo、崩溃恢复靠 redo、主从靠 binlog"不能颠倒？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **redo**：**物理**日志，记录页的字节修改，用于**崩溃恢复**；本机实测 `innodb_redo_log_capacity=67108864`（64M）。
  2. **undo**：**逻辑**日志，记录逆操作，用于**回滚** + **MVCC 版本来源**。
  3. **binlog**：**逻辑**日志（ROW 格式），记录**变更事件**，用于**主从复制** + **时间点恢复**。本机实测 `binlog_format=ROW`、`binlog_row_image=FULL`。
  4. **不可颠倒的因果**：redo 是"**把数据页改回崩溃前的样子**"——它是幂等的物理重放，所以恢复时以 redo 为准；binlog 是"**要对外发布的事实**"——它一旦对外（已发给从库 / 已被 CDC 消费）就不能改，所以两阶段提交里以 binlog 为准。
  5. **MVCC 只能用 undo**：MVCC 需要的是"**历史版本**"，redo 只有"当前版本 + 变更流水"，无法表达"快照时刻的那一版"。
  6. **复制只能用 binlog**：从库要的是"发生了什么变更"，redo 的物理页变更在从库上不一定适用（页布局可能不同）。
- **追问**：
  1. 为什么 redo 叫"物理"日志却能保证幂等？重放两次会不会把数据改坏？
  2. **如果把 undo 删掉只留 redo，MVCC 还能不能工作？崩溃恢复和回滚分别会怎样？**
  3. `binlog_row_image=FULL` 改成 `MINIMAL` 会省多少带宽？会破坏什么能力？
  4. 为什么两阶段提交要"以 binlog 为准"？反过来会出什么问题？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'binlog_format'; SHOW VARIABLES LIKE 'binlog_row_image'; SHOW VARIABLES LIKE 'innodb_redo_log_capacity'; SHOW BINARY LOG STATUS;"
  ```

### V-12. `SAVEPOINT` 和嵌套事务有什么区别？`ROLLBACK TO SAVEPOINT` 之后锁释放了吗？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **MySQL 没有真正的嵌套事务**：`SAVEPOINT` 只是一个**标记点**，不是独立事务；没有独立的隔离级别、没有独立的 undo 段（子事务只共享父事务的回滚段）。
  2. **`ROLLBACK TO SAVEPOINT` 的语义**：撤销到标记点的修改，但**事务本身继续活着**，`COMMIT` 仍然会提交标记点之后的修改。
  3. **锁不会因为 `ROLLBACK TO SAVEPOINT` 释放**：这是最容易踩的坑。InnoDB 的锁在**子事务回滚时会被释放一部分**（MySQL 8.0 起子事务的锁会在回滚时释放），但**父事务持有的锁一律保留到父事务结束**。
  4. **所以"回滚到 savepoint"不能用来"提前释放锁"**——想释放锁只能 `COMMIT` / `ROLLBACK` 整个事务。
  5. **savepoint 的正确用途**：分段落落的复杂逻辑，允许"某段失败就退回上一段重试"，而不是整单回滚。
  6. **嵌套 savepoint 是栈式的**：同名 savepoint 会覆盖（MySQL 会删除同名的旧 savepoint），`RELEASE SAVEPOINT` 只删标记不回滚。
- **追问**：
  1. "回滚到 savepoint 后锁还在"这个行为，在**子事务自己加的锁**上成立吗？
  2. **如果想在一个大事务里"分段释放锁"，有哪些可行的替代方案？（提示：savepoint 不行，那什么行？）**
  3. `ROLLBACK TO SAVEPOINT` 之后，之前创建的 read view 会怎样？RR 下的可见性有变化吗？
  4. 为什么说"MySQL 没有嵌套事务"但又支持子事务（subtransaction）？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  # 语法与行为（不需要写操作即可验证语法解析；完整实验见 lab02）
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "START TRANSACTION; SAVEPOINT s1; SELECT COUNT(*) FROM account; ROLLBACK TO SAVEPOINT s1; RELEASE SAVEPOINT s1; COMMIT; SELECT COUNT(*) FROM account;"
  ```
  > 【需写操作，本环境未实跑】"回滚到 savepoint 后锁是否释放"需要配合 `data_locks` 观测，完整实验见 `labs/mysql/lab02-transaction-isolation/queries.sql`。

### V-13. 只读事务有什么特殊优化？`START TRANSACTION READ ONLY` 和 `SET TRANSACTION READ ONLY` 有区别吗？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **只读事务的优化点**：只读事务**不分配事务 ID**、**不写 undo**、**可以跳过事务系统里的一堆登记**。本机实测 `@@transaction_read_only=OFF`（默认）。
  2. **语法有两档**：`SET TRANSACTION READ ONLY`（**下一个**事务）、`SET SESSION TRANSACTION READ ONLY`（本连接后续事务）、`START TRANSACTION READ ONLY`（本事务立刻生效）。
  3. **只读事务仍然可以写 undo？** 不。只读事务在 InnoDB 里被当作"不参与事务系统"处理 → **不消耗 trx_id**。这直接解释了 V-04 里"纯快照读的 RR 事务在 `SHOW ENGINE INNODB STATUS` 的 TRANSACTIONS 列表里根本看不到"。
  4. **可观测字段**：`information_schema.INNODB_TRX` 里有 `trx_is_read_only` 列（本机 `DESCRIBE` 实测存在）；`performance_schema` 的事务表也有只读标记。
  5. **能不能写？** 只读事务里执行 `INSERT/UPDATE/DELETE` 会报 `ERROR 1792 (HY000): Cannot execute statement in a READ ONLY transaction.`
  6. **工程价值**：把报表 / 对账 / 导出这类纯读事务显式标成 READ ONLY，既是**防误写的护栏**，也能让优化器少做一些事。
- **追问**：
  1. 为什么纯快照读的事务在 `SHOW ENGINE INNODB STATUS` 里看不到？它拿到事务 ID 了吗？
  2. **如果把一个"先查后写"的业务流程整体设为 READ ONLY，会在哪一步失败？错误码是多少？**
  3. 只读事务在**从库**上有什么额外好处？
  4. `SET TRANSACTION READ ONLY` 和 `SET SESSION TRANSACTION READ ONLY` 对"当前已在事务中"的那个事务有影响吗？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT @@transaction_read_only, @@session.transaction_read_only; START TRANSACTION READ ONLY; SELECT COUNT(*) FROM users; COMMIT; DESCRIBE information_schema.INNODB_TRX;"
  ```

### V-14. MVCC 在只读副本和分库分表场景下有什么不同？主从的"一致读"靠什么保证？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **只读副本上的 MVCC 语义完全相同**，但**数据来源不同**：从库的 binlog 回放是**串行**的（`replica_parallel_workers=4`，本机实测 `replica_parallel_type=LOGICAL_CLOCK`），所以从库上"事务的提交顺序"= "回放顺序"，read view 的 `max_trx_id` 对应的是**回放位点**。
  2. **从库上的长 read view 同样卡 purge**：从库的 undo 也会膨胀。本机实测从库 `127.0.0.1:3308` 的 `super_read_only=1`、`read_only=1`、`users` 行数 200000（与主库一致）。
  3. **主从的"一致性读"靠的是 binlog 的顺序性**，不是 MVCC：只要从库回放到某个位点，这个位点上的所有事务都已回放完 → 读到的就是主库该时刻的快照。
  4. **分库分表下 MVCC 只在分片内成立**：**跨分片没有全局快照**。分片 A 的事务看不到分片 B 尚未提交的数据 → **跨分片的"可重复读"不成立**。
  5. **所以"分布式事务"必须显式选择一致性级别**：XA / 2PC 提供跨分片强一致但吞吐低；TCC / Saga / 本地消息表提供最终一致，**必须靠业务补偿**。
  6. **读写分离的额外坑**：从库的 `read_only` 让"写后立即读"拿不到自己的写 → 必须**写后读同一主库或带位点读从库**。
- **追问**：
  1. 为什么从库上"读自己刚写的数据"读不到？该怎么解？
  2. **如果分片 A 上一个事务持有 read view，分片 B 上一个事务也在跑，跨分片的 JOIN 结果可能不一致吗？**
  3. 从库的并行回放会不会破坏"回放顺序 = 提交顺序"？`replica_preserve_commit_order` 管什么？
  4. 从库上跑了一个长事务查询，会同时影响主库和从库的什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab --table -e "SELECT VERSION() AS v, @@super_read_only, @@read_only, @@transaction_isolation; SELECT COUNT(*) AS users_cnt FROM users;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "SHOW REPLICA STATUS\G" | Select-String -Pattern 'Replica_IO_State|Replica_IO_Running|Replica_SQL_Running|Seconds_Behind_Source'
  ```

### V-15. 事务 ID 从哪里分配？回滚后会被重用吗？为什么"重用"是个致命的 bug？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **分配时机**：事务 ID 在**第一次需要写 undo 的语句**（第一次写操作）才分配，**全局单调递增**。纯只读事务**不消耗事务 ID**。
  2. **来源**：InnoDB 的 `trx_sys`（系统表空间里的 `trx_id` 列）由一个全局 latch 保护 → 高并发写入时这里是一个**竞争点**。
  3. **不会重用**：回滚的事务 ID **也不会被回收**。因为可见性判断依赖"ID 大小比较 + 名单"，一旦重用，**历史快照的判断就会把新事务当成旧事务** → 脏读。
  4. **本机可观测**：`SHOW ENGINE INNODB STATUS` 里有 **`Trx id counter 5697`**（实测）——这是**下一个**将要分配的事务 ID，正好对应 read view 的 `max_trx_id` 语义。
  5. **两套 ID 不要混**：`Trx id counter` 是 InnoDB 的 6~7 位 trx_id；`LIST OF TRANSACTIONS` 里那些 15 位的 `282799228656792` 是 server 层的内部事务 ID，本机实测它们都显示 `not started / 0 lock struct(s)`。
  6. **只读事务不占 ID 的好处**：大批量只读查询不会推高 trx_id 水位线 → 不会让 read view 的 `m_ids` 名单变长。
- **追问**：
  1. 如果回滚后重用事务 ID，会发生什么具体的数据错误？
  2. **如果一个只做快照读的 RR 事务不消耗事务 ID，那它建立的 read view 里的 `max_trx_id` 是什么？**
  3. `trx_sys` 的全局 latch 在高并发下会表现成什么？
  4. 为什么"只读事务不分配事务 ID"对只读副本特别重要？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'Trx id counter|History list length'
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT trx_id, trx_state, trx_is_read_only FROM information_schema.INNODB_TRX;"
  ```

### V-16. `SET TRANSACTION ISOLATION LEVEL` / `SET SESSION ...` / 全局设置，三者作用域分别是什么？连接池场景下怎么保证不串味？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **三档作用域**：`SET GLOBAL transaction_isolation` → 只对**之后新建**的连接生效；`SET SESSION transaction_isolation` → 只对**当前连接**生效；`SET TRANSACTION ISOLATION LEVEL ...` → 只对**下一个**事务生效，且**必须在事务开始前**执行。
  2. **最常见的踩坑**：连接池复用连接，`SET SESSION` 只在**建连时**执行一次有效；如果池里有"建连后做过别的事"的连接，隔离级别就会不一致。
  3. **更隐蔽的一层**：除了隔离级别，`sql_mode`、`autocommit`、`transaction_read_only`、`time_zone`、`character_set_results` 都是会话级变量 —— **归还连接前必须全部复位**。
  4. **本机实测**：`SELECT @@transaction_isolation, @@session.transaction_isolation, @@global.transaction_isolation;`（三个变量都存在，语义分别是"当前会话 / 会话变量 / 全局变量"）。
  5. **Spring/HikariCP 的做法**：`connectionInitSql` 或连接池的 `transaction-isolation` 配置项在**每次借出时**设置，而不是只在建连时。
  6. **治理建议**：**不要依赖会话级设置**，把隔离级别写在**事务边界**（每段业务显式 `SET TRANSACTION` 或用框架注解），让"隔离级别"成为业务代码的一部分而不是环境的一部分。
- **追问**：
  1. 为什么 `SET TRANSACTION ISOLATION LEVEL` 在事务已经开始后会报错？错误信息是什么？
  2. **如果一个连接池里混着 RR 和 RC 的连接，同一段业务代码在不同连接上会跑出不同的结果吗？哪些 SQL 会暴露差异？**
  3. `SET SESSION autocommit=0` 后连接归还池子不还原，会造成什么？
  4. 用 `SET TRANSACTION`（只影响下一个事务）和用 `SET SESSION`（影响整个连接）分别适合什么场景？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT @@global.transaction_isolation AS g, @@session.transaction_isolation AS s, @@transaction_isolation AS cur; SHOW VARIABLES LIKE 'autocommit'; SHOW VARIABLES LIKE 'sql_mode';"
  ```

### V-17. 同一个 RR 事务里混用快照读和当前读，会发生什么？给一个"算错钱"的具体场景。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **两条读给出两个值**：快照读 = 事务视角；当前读 = 此刻最新已提交。同一行在同一个事务里读到两个不同的值，是**设计使然**，不是 bug。
  2. **算错钱的典型场景**：事务 T1 快照读 `balance=1000` → 判断"余额充足" → 业务计算 → `UPDATE ... SET balance = balance - 100 WHERE id=1`（**当前读**）→ 但此刻别人已经把余额改成 500 且已提交 → T1 的 UPDATE 基于最新值执行 → **校验基于旧值，更新基于新值** → 允许了本该被拒绝的扣款（余额变负）。
  3. **同一句话给两个答案**：`SELECT balance FROM account WHERE id=1` → 1000；`SELECT balance FROM account WHERE id=1 FOR UPDATE` → 1500；再 `SELECT balance FROM account WHERE id=1` → 还是 1000。
  4. **最省事的修法**：**把"校验 + 修改"合并成一条原子 SQL**，让条件直接进 `WHERE`，由数据库在同一把锁下判定：`UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;` 然后检查 `affected_rows`。
  5. **另一种修法**：事务内**统一用当前读**（全部 `FOR UPDATE`），代价是全程持锁、并发度下降。
  6. **RR 下的 read view 是冻结的**（实测 `Trx read view will not see trx with id >= 5701, sees < 5701`），所以"自己写的值自己读不到"这种事在 RR 下**不该发生**——如果发生了，说明混用读取方式或走了不同的执行路径（如派生表物化）。
- **追问**：
  1. 上面的扣款例子里，为什么"快照读校验 + 当前读更新"会导致余额为负？具体是哪一步用了哪个版本？
  2. **如果把校验改成 `SELECT ... FOR UPDATE`（当前读），并发扣款会不会更安全？代价是什么？**
  3. `UPDATE ... WHERE balance >= 100` 这种写法，靠什么保证不会并发超扣？它加的是哪种锁？
  4. 为什么"自己写的值自己读不到"在 RR 下是异常现象？什么情况下会发生？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT * FROM account; EXPLAIN UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;"
  ```

### V-18. MVCC 的性能代价落在哪？为什么"长事务"在 MVCC 体系里是头号敌人？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **代价一：版本链遍历**。快照读的代价 = O(链长)。一行被更新 N 次就要遍历 N 层。链长由"**该行最近一次更新到快照时刻之间有多少次更新**"决定。
  2. **代价二：undo 空间**。每个版本都是一份**完整的行镜像**（不是差量）→ 更新 1000 次 = 1000 份行镜像。
  3. **代价三：purge 被阻塞**。长事务的 read view 让 purge 无法回收 → undo 只增不减 → 表空间膨胀 → Buffer Pool 被 undo 页挤占 → **业务页被换出** → 磁盘 IO 上升。
  4. **代价四：二进制日志放大**。大事务的 binlog 巨大 → 从库串行/受限并行回放 → 复制延迟。
  5. **代价五：锁的持有时长**。长事务持锁久 → 别人等 → 1205。
  6. **所以长事务同时踩中 MVCC 的全部痛点**：版本链、undo、purge、复制、锁。**治理长事务的收益是全方位的**——这也是为什么它是数据库优化里性价比最高的一项。
- **追问**：
  1. MVCC 让"读不阻塞写"，为什么长事务反而会拖累整个系统？
  2. **如果一个事务只做快照读（不写），它还会造成 undo 膨胀吗？它会阻塞 purge 吗？**
  3. 本机实测 `Innodb_buffer_pool_reads=6554` / `Innodb_buffer_pool_read_requests=4798018`（命中率 ≈ 99.86%）——如果这个命中率开始掉，第一嫌疑是什么？
  4. 怎么给"长事务"设一个**自动兜底**（不靠人工巡检）？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read%'; SELECT name, count FROM information_schema.INNODB_METRICS WHERE name IN ('trx_rseg_history_len','purge_stalled','trx_rseg_history_len'); SELECT COUNT(*) AS long_trx FROM information_schema.INNODB_TRX WHERE trx_started < NOW() - INTERVAL 60 SECOND;"
  ```

---

## 三、SQL 优化专项 · O-01 ~ O-26

### O-01. `EXPLAIN` 的 12 个字段，哪些是"决策证据"、哪些只是"描述"？优化的第一步该看哪个？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **决策证据（决定走哪条路）**：`type`（访问方式）、`key`（实际用了哪个索引）、`key_len`（用了几列）、`rows`（预估扫多少行）、`Extra`（额外开销）；`possible_keys` 只是候选（候选 ≠ 选中）。
  2. **描述性字段（不参与决策）**：`id`（查询块编号）、`select_type`（查询块类型）、`table`（被访问表）、`partitions`（本机全为 `NULL`，无分区）、`ref`（与什么比较）、`filtered`（过滤后剩余百分比）。
  3. **本机实测**（`users` 20 万行）：`EXPLAIN SELECT * FROM users WHERE city='北京' AND age=30;` → `type=ref`、`key=idx_city_age`、`key_len=131`、`ref=const,const`、`rows=581`、`filtered=100.00`、`Extra=NULL`。
  4. **实测的 `rows=581` 与真实不符**：北京 25000 行里 age=30 的确实约 581 行（25000 / 43 ≈ 581，因为 `age` 在 18~60 循环），**这个数字碰巧准**，但 `users` 全表的 `rows=199110` 对真实 200000 差了 0.4%——**采样统计在大表上的误差是常态**。
  5. **推荐顺序**：`type` → `key` → `key_len` → `rows` → `Extra` → 最后用 `EXPLAIN ANALYZE` 拿实际值校正估算。
  6. **`Extra` 是最容易出彩的一列**：`Using filesort` / `Using temporary` / `Using join buffer (hash join)` / `Using index` / `Using index condition` / `Using index for skip scan` —— 每个都是明确的优化指令（见 O-06）。
- **追问**：
  1. `possible_keys` 有值但 `key=NULL`，说明什么？该加索引还是改写？
  2. **如果 `key_len` 只比单列索引多 1 个字节，而你的联合索引有 3 列，说明什么？下一步查什么？**
  3. `ref` 列的 `const` 和 `func()` 分别意味着什么？
  4. 为什么 `rows` 和 `filtered` 要**一起**看？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city='北京' AND age=30;"
  ```

### O-02. `type` 的全档位在本机分别长什么样？为什么 `type=index` 不一定是坏事？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **本机实测对照表**（全部来自 `users` / `orders` / `products`）：
     `const`（`WHERE id=1` → `key_len=8`）、`eq_ref`（JOIN 的被驱动表走主键 → `rows=1`）、`ref`（`WHERE city='北京' AND age=30` → `rows=581`）、`range`（`WHERE age=30` 走 skip scan → `rows=19911`）、`index`（`COUNT(*) FROM users` → `key=idx_created_at`、`rows=199110`、`Using index`）、`ALL`（`WHERE age+1=30` → `rows=199110`、`Using where`）。
  2. **`index` = 全索引扫描**，比 `ALL` 好的唯一原因是：扫的是**有序的窄索引**，扫完不用再排序、不用回表就能拿到索引里的列。
  3. **所以 `index` 不算坏**：`COUNT(*)` 时 `type=index` 是**最优解**——本机实测 `COUNT(*) FROM users` 选了 `idx_created_at`（`key_len=5`）而不是 `PRIMARY`（`key_len=8`），因为**最窄的索引扫描最快**。
  4. **反过来 `ALL` 也不一定坏**：`COUNT(status) FROM users`（`status` 不在任何二级索引里）实测 `type=ALL` —— 因为要读列值，**走聚簇索引顺序扫描反而比"二级索引 + 100 万次回表"更快**。
  5. **判定标准不是 type 本身，而是 `type + rows + Extra` 的组合**：`range` 扫 44 万行比 `ALL` 扫 5 千行慢得多。
  6. **9.2 特有**：`optimizer_switch` 里 `hash_join=on`（8.0.20+ 引入），所以 `Extra` 会出现 **`Using join buffer (hash join)`** 而不是老面经里的 `Using join buffer`（BNL）。见 O-22。
- **追问**：
  1. `COUNT(*)` 用 `index`、`COUNT(status)` 用 `ALL`——**为什么"更差的 type"反而更快**？
  2. **如果 `users` 上给 `status` 加一个二级索引，`COUNT(status)` 的 `type` 会变成什么？总耗时一定会变快吗？**
  3. `eq_ref` 和 `const` 都能保证"最多 1 行"，它们的区别是什么？
  4. `ref_or_null` 什么时候会出现？和 `ref` 的执行代价差在哪？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE id=1; EXPLAIN SELECT COUNT(*) FROM users; EXPLAIN SELECT COUNT(status) FROM users; EXPLAIN SELECT * FROM users WHERE age+1=30; EXPLAIN SELECT * FROM users WHERE age=30;"
  ```

### O-03. `key_len` 到底怎么算？本机实测的几个值能不能手算出来？

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  1. **`key_len` = 实际用于定位的索引列的字节和**（不是索引总宽度，也不是"用了几个列"的直接计数）。
  2. **本机实测值**：`users.id`（BIGINT UNSIGNED）→ **8**；`users.created_at`（DATETIME）→ **5**；`users.email`（VARCHAR(128) utf8mb4）→ **514**；`users.city`（VARCHAR(32) utf8mb4）→ **130**；`users.city + users.age` → **131**；`products.category + products.price` → **135**；`orders.status`（TINYINT）→ **1**；`orders.user_id`（BIGINT）→ **8**；`employee.dept_id`（INT）→ **4**。
  3. **手算规则（用实测反推）**：
     - 定长：`BIGINT=8`、`INT=4`、`TINYINT=1`、`DATETIME=5`、`DATE=3`。
     - **`VARCHAR(n)` utf8mb4 = `2 + n×4`**（长度前缀固定 **2 字节**）：VARCHAR(32) → 2+128 = **130** ✓；VARCHAR(128) → 2+512 = **514** ✓。
     - `DECIMAL(10,2)` → **5**（1 字节整数位 + 4 字节小数位）→ `category(130) + price(5) = 135` ✓。
     - `TINYINT age` → **1** → `city(130) + age(1) = 131` ✓。
  4. **⚠️ 纠错**：常见资料说"VARCHAR(32) utf8mb4 = 1 + 32×4 = 129"（长度前缀 1 字节）。**本机 9.2 实测是 130，不是 129** —— MySQL 的 `key_len` 计算里 **VARCHAR 的长度前缀一律按 2 字节算**（`HA_KEY_BLOB_LENGTH`），与最大字节数是否超过 255 无关。写错这一条会导致整张 `key_len` 对照表都偏 1。
  5. **怎么用 `key_len` 判断"用了几列"**：和 `SHOW INDEX` 的单列宽度对照即可。本机 `SHOW INDEX FROM users` 实测 `idx_city_age` 的 `city` 基数 7、`age` 基数 344；`idx_created_at` 基数 352。
  6. **`key_len` ≠ 覆盖索引**：`key_len` 只说明"**定位**用了几列"，回不回表要看 `Extra` 的 `Using index`。
- **追问**：
  1. 如果把 `users.email` 改成 `VARCHAR(64)`，`key_len` 会变成多少？如果它的字符集从 utf8mb4 改成 latin1 呢？
  2. **如果联合索引的第三列是 `NULL` 列，`key_len` 会不会多 1 字节？本机所有列都是 NOT NULL，那多出来的字节从哪来？**（提示：先算 2+128+1 = 131，看是否等于实测）
  3. **`key_len=131` 能不能证明用了 `idx_city_age` 的两列？如果实际只用了一列 + 一个常量呢？**
  4. 为什么 `key_len` 不能用来判断"这是覆盖索引"？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW INDEX FROM users; SHOW INDEX FROM products; EXPLAIN SELECT * FROM users WHERE city='北京' AND age=30; EXPLAIN SELECT * FROM products WHERE category='数码' AND price BETWEEN 100 AND 500; EXPLAIN SELECT * FROM users WHERE created_at='2026-01-01 00:00:00';"
  ```

### O-04. `rows` 为什么不准？本机实测的偏差有多大？什么时候必须用 `EXPLAIN ANALYZE`？

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  1. **`rows` 是采样估算**，不是实际。InnoDB 用 `innodb_stats_persistent_sample_pages`（本机实测 **20**）采样若干页推算全表分布；`innodb_stats_auto_recalc=ON` 时变更超过 10% 触发重算，`innodb_stats_transient_sample_pages=8` 用于非持久化表。
  2. **本机实测偏差（四组）**：
     - `users` 全表：`EXPLAIN.rows` = **199110**，真实 `COUNT(*)` = **200000**（差 **0.45%**）；`information_schema.TABLES.TABLE_ROWS` 也给 **199110**。
     - `orders` 全表：估算 **996726**，真实 **1000000**（差 0.33%）。
     - `orders WHERE user_id=1`：估算 **21432**，**实际命中 10000**（**高估 2.14 倍**）—— 这是最严重的一组，因为它是**热点行**（`n % 100 == 0` 的行全部映射到 `user_id=1`），**数据倾斜 + 采样**双重放大。
     - `users WHERE age=30`（skip scan）：估算 **19911**，`EXPLAIN ANALYZE` 实际 **4651**（**高估 4.28 倍**）。
  3. **偏差方向很重要**：**高估**会让优化器**放弃索引**（低估成本）→ 选全表扫描 → 实际很慢；**低估**会让优化器**过度相信索引**。
  4. **什么时候必须用 `EXPLAIN ANALYZE`**：① 计划与实际表现不符；② 数据倾斜（热点键）；③ `rows` 与 `COUNT(*)` 差一个量级以上；④ 上线前的压测基线。
  5. **`EXPLAIN ANALYZE` 的代价**：它**真的执行**查询。对 DML 要格外小心（会真的改数据）；对大表扫描会真的消耗 IO。本机实测它在 `orders` 上跑一次深度分页耗时 **186ms**。
  6. **`ANALYZE TABLE` 的代价与副作用**：重新采样并写入 `mysql.innodb_index_stats`；大表上耗时可观，且**会改变优化器的选择**（可能变好也可能变差），所以要**在低峰期做、做前后对比**。
- **追问**：
  1. 为什么"热点键"会让 `rows` 的偏差放大到 2 倍以上？采样是怎么系统性偏掉的？
  2. **如果 `rows` 高估了 4 倍，优化器会做出什么错误决定？本机 `users WHERE age=30` 就发生了——最终选了 `type=ALL`。**
  3. `ANALYZE TABLE` 之后计划变差了怎么办？统计信息能不能"回滚"？
  4. `EXPLAIN ANALYZE` 和 `EXPLAIN` 的输出格式差在哪？哪个能看到 `Extra`？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT COUNT(*) AS real_users FROM users; EXPLAIN SELECT * FROM users WHERE age=30; EXPLAIN ANALYZE SELECT city, age FROM users WHERE age=30; SELECT COUNT(*) AS real_hot_user FROM orders WHERE user_id=1; EXPLAIN SELECT * FROM orders WHERE user_id=1;"
  ```

### O-05. `filtered` 怎么用？它和 `rows` 是什么关系？什么时候 `filtered` 很高反而是坏事？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **`filtered` = 条件过滤后剩余行数的百分比**，`rows × filtered/100 ≈ 实际产出行数`。
  2. **本机实测**：`SELECT * FROM users WHERE city='北京' AND age=30` → `rows=581`、`filtered=100.00`（两列都进了索引，索引已经把结果筛完了 → 引擎层不用再过滤 → 没有 `Using where`）。
  3. **对比**：`SELECT * FROM users WHERE age=30`（`type=ALL`）→ `rows=199110`、`filtered=10.00` —— 扫 199110 行、留下约 10%。
  4. **`filtered` 很高（接近 100）但 `rows` 很大 = 最危险**：`rows=199110` + `filtered=100.00` 意味着"扫了 20 万行全部返回"→ 这条 SQL 绝对不能上线。本机 `SELECT city, age FROM users WHERE age=30` 的 skip scan 计划就是 `rows=19911` + `filtered=100.00`。
  5. **`filtered` 低（个位数）+ `rows` 巨大 = 典型的"全表扫描 + 强过滤"**，这时应该想"能不能让索引把过滤下推"（`Using index condition`）。
  6. **别单独看 `filtered`**：它没有绝对意义，必须和 `rows`、`Extra` 一起看。
- **追问**：
  1. `filtered=100.00` 且 `Extra` 里**没有** `Using where`，说明什么？和 `filtered=100.00` 但**有** `Using where` 有什么区别？
  2. **如果一条 SQL 的 `rows=440894`、`filtered=100.00`、`Extra=Backward index scan`（本机 `orders` 的实测值），你第一反应会是什么？**
  3. `filtered` 是谁算出来的——优化器还是执行器？为什么它和实际值可能差很远？
  4. 什么情况下 `filtered` 会是 `NULL`？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city='北京' AND age=30; EXPLAIN SELECT * FROM users WHERE age=30; EXPLAIN SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  ```

### O-06. `Extra` 逐条实测：本机 9.2 上到底出现过哪些文案？哪些是危险信号？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **`Using index`**（好）：覆盖索引，不回表。本机实测 `SELECT city, age FROM users WHERE city='北京' AND age=30` → `Using index`；`SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20` → `Backward index scan; Using index`。
  2. **`Using index condition`**（好，ICP）：把部分条件下推到存储引擎，减少回表。本机实测 `SELECT * FROM users WHERE city LIKE '北%' AND age=30` → `range` + `rows=49030` + `Using index condition`。
  3. **`Using where`**（中性）：引擎层返回结果后还要过滤。**本机实测 `SELECT * FROM users WHERE age+1=30` → `type=ALL` + `rows=199110` + `Using where`** —— 这是"索引列上做了计算"的典型现场。
  4. **`Using filesort`**（危险）：需要额外排序。本机实测 `SELECT * FROM users ORDER BY age` → `ALL` + `rows=199110` + `Using filesort`；`SELECT * FROM products ORDER BY category, price` → **也是 `ALL` + `Using filesort`**（有可用索引也没用）。
  5. **`Using join buffer (hash join)`**（危险）：**9.2 特有文案**。本机实测 `SELECT * FROM employee e JOIN dept d ON e.name = d.name` → `e` 是 `type=ALL`、`filtered=25.00`、`Extra = Using where; Using join buffer (hash join)`。老面经里写的是 `Using join buffer`（BNL）。
  6. **`Using index for skip scan`**（本机 9.2 实测的新鲜文案）：`SELECT city, age FROM users WHERE age=30` → `type=range` + `rows=19911` + `Using where; Using index for skip scan`。
  7. **`Using index for group-by`**（loose index scan）：本机实测 `SELECT DISTINCT city FROM users` → `range` + `rows=8` + `Using index for group-by`；`SELECT city, age, COUNT(*) FROM users GROUP BY city, age` → 反而是 `type=index` + `rows=199110` + `Using index`（因为 COUNT 需要扫全量）。
  8. **`Backward index scan`**（中性偏好）：本机实测 `SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20` → `ref` + `Backward index scan` —— 索引提供了倒序遍历，**没有 filesort**，这是好事。
- **追问**：
  1. `Using filesort` 里的 "file" 是指真的写磁盘文件吗？什么条件下才落盘？
  2. **`Using index for group-by`（loose index scan）为什么 `SELECT DISTINCT city` 能用、`SELECT city, age, COUNT(*) ... GROUP BY city, age` 却不能用？**
  3. `Using index` 和 `Using index condition` 能同时出现吗？本机有没有实测到？
  4. `Using where; Using join buffer (hash join)` 里，**真正干活的是哪一侧**？被驱动表的索引加在哪里？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city LIKE '北%' AND age=30; EXPLAIN SELECT * FROM users WHERE age+1=30; EXPLAIN SELECT * FROM users ORDER BY age; EXPLAIN SELECT * FROM products ORDER BY category, price; EXPLAIN SELECT * FROM employee e JOIN dept d ON e.name=d.name; EXPLAIN SELECT city, age FROM users WHERE age=30; EXPLAIN SELECT DISTINCT city FROM users; EXPLAIN SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  ```

### O-07. `EXPLAIN ANALYZE` 和 `EXPLAIN` 差在哪？本机实测的执行树长什么样？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **形态差别**：`EXPLAIN` 输出**表格**（含 `Extra` 列）；`EXPLAIN ANALYZE` 输出**执行树**，每个节点带 `cost=... rows=...` 和 `actual time=... rows=... loops=...`，**没有 `Extra` 列** —— 两个要配合看。
  2. **`EXPLAIN ANALYZE` 真的执行**（8.0.18+）。本机实测深度分页的执行树：
     ```
     -> Limit/Offset: 20/100000 row(s)  (cost=54763 rows=20) (actual time=613..613 rows=20 loops=1)
         -> Index lookup on orders using idx_status_created (status = 0) (reverse)  (cost=54763 rows=440894) (actual time=164..610 rows=100020 loops=1)
     ```
     → **`actual rows=100020`**（= offset 100000 + limit 20），`actual time` 用了 **613ms**。
  3. **skip scan 的执行树**：
     ```
     -> Filter: (users.age = 30)  (cost=5077 rows=19911) (actual time=0.592..6.61 rows=4651 loops=1)
         -> Covering index skip scan on users using idx_city_age over age = 30  (cost=5077 rows=19911) (actual time=0.591..6.37 rows=4651 loops=1)
     ```
     → **估算 19911、实际 4651**（高估 4.28 倍），耗时 **6.6ms**。
  4. **怎么读 `actual time`**：`a..b` 中 `a` = 第一个行返回的时间，`b` = 最后一个行返回的时间；`loops` = 外层被执行的次数（嵌套循环里要乘）。
  5. **`cost` 和 `actual time` 不是一回事**：`cost` 是**相对代价单位**（不是毫秒），`actual time` 才是墙钟耗时。`cost=54763` 对应 `actual time=613ms`，比例关系随机器而变，**不能互相换算**。
  6. **风险**：对 DML 用 `EXPLAIN ANALYZE` **会真的改数据**；在大表上跑会真的消耗 IO 与 CPU。生产上要限定在只读语句 + 低峰期。
- **追问**：
  1. `loops` 出现在什么节点上？嵌套循环里"总耗时"要怎么算？
  2. **如果 `cost` 很小但 `actual time` 很大，说明什么？（提示：IO、锁等待、缓存未命中）**
  3. `EXPLAIN ANALYZE` 能看到 `Extra` 吗？看不到的话怎么补？
  4. 对一条 `UPDATE` 用 `EXPLAIN ANALYZE` 到底会发生什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT city, age FROM users WHERE age=30;"
  ```

### O-08. 索引失效的完整清单：怎么区分"真的用不了"和"优化器基于成本放弃"？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **两类必须分开**：
     - **真失效（语法层）**：列上套函数、类型不匹配导致隐式转换、隐式字符集转换、`LIKE '%x'` 前导通配、OR 涉及不同索引且无法 index_merge。
     - **假失效（成本层）**：`possible_keys` 里有候选但 `key=NULL` —— 索引**能用**，优化器**嫌贵**。
  2. **本机实测的"成本放弃"典型**：`SELECT * FROM users WHERE city LIKE '北%'` → `type=ALL`、`possible_keys=idx_city_age`、`key=NULL`、`rows=199110`、`filtered=11.11`。**但**加上 `AND age=30` 就变成 `type=range` + `key=idx_city_age` + `Using index condition`。→ **同一个索引，加个条件就选上了**。
  3. **本机实测的"真失效"典型**：`SELECT * FROM users WHERE age+1=30` → `possible_keys=NULL`（**连候选都没有**）、`type=ALL`、`Using where` —— 索引列上做了运算，索引根本没法用。
  4. **区分方法**：看 `possible_keys`。
     - `possible_keys=NULL` → **真失效**，要改 SQL。
     - `possible_keys` 有值但 `key=NULL` → **成本放弃**，要改的是**数据分布 / 索引选择性 / 查询写法**，加索引可能没用。
  5. **OR 的特殊规则**：本机实测 `WHERE city='北京' OR age=30` → `possible_keys=idx_city_age`、`key=NULL`、`type=ALL`；`WHERE email='user_5@db-lab.io' OR age=30` → `possible_keys=uk_email`、`key=NULL`。**因为每个 OR 分支只能用**同一个**索引**，而两个分支的列在同一个索引里，index_merge 拿不到"两个不同索引"。
  6. **处置顺序**：先 `EXPLAIN` 判类型（真/假失效）→ 假失效查数据分布与选择性 → 真失效改写 SQL → 最后才考虑加索引。
- **追问**：
  1. `city LIKE '北%'` 和 `city LIKE '%京'` 在本机分别是什么计划？为什么一个能走、一个走不了？
  2. **如果给 `users.age` 单独建一个索引，`WHERE age+1=30` 能用上吗？为什么（这题最容易答错）？**
  3. `OR` 要变成 index_merge，需要满足什么条件？本机为什么 `city='北京' OR age=30` 不行？
  4. **怎么把"成本放弃"变成"能用"？本机 `city LIKE '北%'` 那条有哪两条改法？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city LIKE '北%'; EXPLAIN SELECT * FROM users WHERE city LIKE '%京'; EXPLAIN SELECT * FROM users WHERE city LIKE '北%' AND age=30; EXPLAIN SELECT * FROM users WHERE age+1=30; EXPLAIN SELECT * FROM users WHERE city='北京' OR age=30;"
  ```

### O-09. 隐式类型转换：VARCHAR 列用数字查，到底是"全表扫描"还是"全索引扫描"？本机 9.2 的真实行为是什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **规则**：比较时若一侧是数字、一侧是字符串，MySQL 把**字符串转成数字**（不是把数字转成字符串）。所以 `VARCHAR列 = 数字` → **列被逐行转换** → 索引无法用于定位。
  2. **⚠️ 本机 9.2 实测的重要结论 —— 与常见面经不同**：
     - `SELECT * FROM users WHERE city = 0;` → **`type=ALL`**、`key=NULL`、`rows=199110`、`filtered=10.00`、`possible_keys=idx_city_age`。
     - `SELECT city, age FROM users WHERE age... WHERE city = 0`（**覆盖索引查询**）→ **`type=index`**、`key=idx_city_age`、`key_len=131`、`rows=199110`、`Extra = Using where; Using index`。
     - 也就是说：**不是"必然全表扫描"**。当查询列**被索引覆盖**时，优化器会选择**全索引扫描**（`type=index`），因为索引比整行窄；而需要回表时（`SELECT *`）它会选择全表扫描（`type=ALL`），因为回表次数一样多、顺序扫描反而更便宜。
  3. **反向情形（INT 列用字符串查）不失效**：`WHERE age = '30'` → 实测 `type=range`、`key=idx_city_age`、`rows=19911`、`Using where; Using index for skip scan` —— 因为转换方向是**字符串 → 数字**，索引列本身没被改动。
  4. **同样地，`WHERE email = 12345`（唯一索引列）** → 实测 `type=ALL`、`possible_keys=uk_email`、`key=NULL`、`rows=199110` —— **唯一索引也会失效**。
  5. **所以口诀要改成**："**VARCHAR 列被数字比较 → 索引失效（连唯一索引也一样）；INT 列被字符串比较 → 索引不失效**"。
  6. **修法**：**改 SQL（把数字写成字符串）**，不要改列类型——把 `email` 改成数值类型是灾难；更实际的做法是在应用层保证参数类型与列类型一致。
- **追问**：
  1. 为什么"覆盖索引时是 `type=index`、`SELECT *` 时是 `type=ALL`"？成本差在哪？
  2. **如果 `city` 列上除了 `idx_city_age` 还有一个**单列索引 `idx_city`，`WHERE city = 0` 的计划会变吗？**
  3. `WHERE email = 12345` 里，`email` 的值全是 `user_1@db-lab.io` 这种，转成数字后是什么？`filtered=10.00` 是怎么来的？
  4. **应用层传参类型不一致（有时传 int 有时传 string）会导致什么隐蔽故障？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city=0; EXPLAIN SELECT city, age FROM users WHERE city=0; EXPLAIN SELECT * FROM users WHERE age='30'; EXPLAIN SELECT city, age FROM users WHERE age='30'; EXPLAIN SELECT * FROM users WHERE email=12345;"
  ```

### O-10. 字符集 / 排序规则不一致：JOIN 会变成什么样？本机能复现吗？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **本环境的真实情况**：`dblab` 下**所有表**都是 `utf8mb4 / utf8mb4_0900_ai_ci`（实测 `information_schema.TABLES.TABLE_COLLATION` 全部一致），`users.city/name/email` 的 `COLLATION()` 实测也都是 `utf8mb4_0900_ai_ci`。**所以本机无法复现 JOIN 两侧 collation 不一致的 1267 错误**——这是跨库 / 跨实例场景。
  2. **但可以复现"给列加 COLLATE 就废掉索引"**：实测 `EXPLAIN SELECT * FROM users WHERE city COLLATE utf8mb4_general_ci = '北京';` → **`type=ALL`、`key=NULL`、`rows=199110`、`Using where`** —— 列上被包了函数，索引直接失效。
  3. **两种不同的错误**：
     - `Illegal mix of collations`（**1267**）：JOIN 两侧**都是隐式**且 collation 不同 → 直接报错。
     - 显式加 `COLLATE` → 不报错，但**转换发生在列上 → 索引失效 + 全表扫描**。本机实测 `WHERE city = _utf8mb4'北京' COLLATE utf8mb4_general_ci` **不报错**（显式 collation 胜出），返回 25000 行。
  4. **JOIN 时的代价**：两侧 collation 不一致 → **一侧要逐行转换** → 连接列上的索引**用不上** → 退化成 hash join / BNL → O(n×m)。
  5. **`utf8mb4_0900_ai_ci` vs `utf8mb4_general_ci` 的语义差**：`0900_ai_ci` 是 0900 版的 UCA 9.0.0，排序更符合 Unicode 9.0，`ai_ci` = 不区分重音、不区分大小写；`general_ci` 是旧版 UCA 4.0.0。**两者对同一批字符串的排序结果可能不同**（例如对某些组合字符的处理不同）→ **JOIN 键的等值语义也可能不同**。
  6. **治理**：建表时统一字符集与 collation；跨库 JOIN 前显式 `CONVERT`；把 collation 写进建表规范而不是靠默认值。
- **追问**：
  1. 为什么"显式加 COLLATE"比"隐式混用"更危险——一个报错、一个静默变慢？
  2. **如果给 `users.city` 改成 `utf8mb4_general_ci`（其余不变），`WHERE city='北京' AND age=30` 的计划会变吗？`key_len` 呢？**
  3. 两个 collation 的**等值语义**不同，意味着什么业务风险（不只是性能）？
  4. 怎么在 CI 阶段就拦住"不同表 JOIN 列 collation 不一致"？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT TABLE_NAME, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA='dblab'; SELECT COLLATION(city), COLLATION(name), COLLATION(email) FROM users LIMIT 1; EXPLAIN SELECT * FROM users WHERE city COLLATE utf8mb4_general_ci='北京'; SELECT COLLATION_NAME, CHARACTER_SET_NAME, IS_DEFAULT, SORTLEN FROM information_schema.COLLATIONS WHERE COLLATION_NAME IN ('utf8mb4_0900_ai_ci','utf8mb4_general_ci');"
  ```

### O-11. `LIKE '%x'` 一定失效吗？本机 `city LIKE '北%'` 为什么也是全表扫描？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **`LIKE '%x'` 一定失效**（前导通配，无法定位前缀）。本机实测 `SELECT * FROM users WHERE city LIKE '%京'` → `type=ALL`、`key=NULL`、`rows=199110`、`filtered=24.62`（≈1/8 的城市含"京"？实测过滤后 11.11% / 24.62% 取决于统计）。
  2. **但 `LIKE '北%'` 是可以用索引的** —— 它有确定前缀。**然而本机实测它还是 `type=ALL`**：`possible_keys=idx_city_age`、`key=NULL`、`rows=199110`、`filtered=11.11`。
  3. **为什么？成本决策**：北京 25000 行 = 全表 12.5%。走 `idx_city_age` 的 range 扫描要读 25000 个索引项 + **25000 次回表**；全表扫描只要顺序读 199110 行。优化器算完认为**全表更便宜** → 放弃索引。**这是"假失效"**（`possible_keys` 有值）。
  4. **同一个索引加个条件就选上了**：实测 `WHERE city LIKE '北%' AND age=30` → `type=range`、`key=idx_city_age`、`key_len=131`、`rows=49030`、`Using index condition`。命中行数降下来 → 回表变少 → 成本反转。
  5. **所以判据是"选择性"不是"能不能用"**：`LIKE 'x%'` 能用，但**选择性差时优化器不用**。判断方法：看 `possible_keys` 有没有值 + 看 `rows`/`filtered`。
  6. **改法**：① 加一个能收窄的第二个条件（见第 4 条）；② 改成**覆盖索引查询**（只查索引里的列）—— 那样 range 扫描不需要回表，25 万行也划算；③ 改用**倒排/全文索引**（`fulltext` type）；④ 业务上改用**冗余前缀列**。
- **追问**：
  1. `LIKE '北%'` 和 `LIKE '%京'` 的**机制**差在哪？为什么前者能用索引？
  2. **如果把 `SELECT * FROM users WHERE city LIKE '北%'` 改成 `SELECT id, city FROM users WHERE city LIKE '北%'`（覆盖索引），计划会变吗？本机哪条索引能覆盖？**
  3. 为什么 `filtered=11.11` 这么小，优化器还不用索引？（把"回表成本"说出来）
  4. 想支持"任意位置模糊匹配"只有哪几条路？各自的代价？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city LIKE '%京'; EXPLAIN SELECT * FROM users WHERE city LIKE '北%'; EXPLAIN SELECT * FROM users WHERE city LIKE '北%' AND age=30; SELECT COUNT(*) AS beijing FROM users WHERE city='北京';"
  ```

### O-12. `OR` 什么时候能变成 index_merge？本机为什么 `city='北京' OR age=30` 不行？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **index_merge 的前提**：OR 的**各个分支要用到不同的索引**，优化器才能"分别扫再合并"。只有一个索引可用时，**没有合并的意义**（一个索引本身就覆盖了所有分支需要的列）。
  2. **本机实测**：`SELECT * FROM users WHERE city='北京' OR age=30` → `possible_keys=idx_city_age`、`key=NULL`、`type=ALL`、`rows=199110`、`filtered=22.86` —— **没有 index_merge**。
  3. **为什么**：`city` 和 `age` **同在 `idx_city_age` 一个索引里** → 走这个索引就能同时处理两个分支 → 不需要 merge；而走这个索引的 range 扫描（`city` 前缀 + `age` 后缀）反而不如全表扫（命中行数占 22.86%）。
  4. **对比**：`SELECT * FROM users WHERE email='user_5@db-lab.io' OR age=30` → `possible_keys=uk_email`、`key=NULL`、`type=ALL`、`rows=199110`、`filtered=10.00` —— 这里 `email` 和 `age` 分属**两个不同索引**，按理可以 index_merge，但优化器仍然没选（因为 `age` 那侧的选择性太差，且 `email` 那一侧转成数值比较后也用不上）。
  5. **结论**：**index_merge 极难在真实业务里被触发**。面试里说"OR 会导致索引失效"是对的，但要说清楚是**"常常无法转化为 index_merge，于是退化为全表扫描"**，而不是"OR 语法上禁用索引"。
  6. **改写方案（按优先级）**：① **UNION ALL 拆分**（两个分支各自走索引，缺点：要去重、排序、分页会变形）；② 拆成两次查询在应用层合并；③ 改写成 `IN`（`WHERE city IN ('北京','上海')`）；④ 调整索引让分支各自可走索引。
- **追问**：
  1. index_merge 的三种形态（Union / Intersection / Sort-Union）分别适合什么 OR 形态？
  2. **`UNION ALL` 改写 OR 时，分页（`LIMIT`）会发生什么？去重怎么处理？**
  3. 为什么 `email='xxx' OR age=30` 明明有两个索引，优化器也不 merge？
  4. 什么情况下应该**主动**用 index_merge 而不是避免它？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city='北京' OR age=30; EXPLAIN SELECT * FROM users WHERE email='user_5@db-lab.io' OR age=30; EXPLAIN SELECT * FROM users WHERE city IN ('北京','上海');"
  ```

### O-13. `ORDER BY` / `GROUP BY` 什么时候能用索引顺序？本机三条实测的对比说明什么？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **能用索引顺序的条件**：排序键是索引的**最左前缀**（且顺序一致或全部反向）。
  2. **本机实测三条对比**：
     - `SELECT * FROM products WHERE category='数码' ORDER BY price` → `type=ref`、`key=idx_category_price`、`key_len=130`、`rows=500`、**`Extra=NULL`（无 filesort）** —— 等值锁定前缀后，后面的 `price` 天然有序。
     - `SELECT * FROM products ORDER BY category, price` → **`type=ALL`、`rows=5135`、`Using filesort`** —— 有 `idx_category_price` 却没用！因为要拿 `SELECT *` 的全部列，range 扫描 5000 个索引项 + 5000 次回表 > 全表扫 + 排序。
     - `SELECT * FROM users ORDER BY city, age` → **`type=range`、`key=idx_city_age`、`key_len=130`、`rows=8`、`Using index for group-by`** —— **loose index scan**，8 个分组直接定位，**没有 filesort、没有 temporary**。
  4. **结论一**：**排序能不能走索引，和"查询列是否需要回表"强相关**，不是只看 ORDER BY 的写法。
  5. **结论二**：本机 9.2 对 `ORDER BY city, age` 用的是 **loose index scan**（`Using index for group-by`），不是老面经里的 `Using temporary` + filesort。**这是 9.2 的行为，8.0 / 5.7 未必相同**（8.0 对 `SELECT DISTINCT city` 也常见 `Using temporary`）。
  6. **结论三**：`SELECT city, age, COUNT(*) FROM users GROUP BY city, age` → `type=index`、`rows=199110`、`Using index` —— **要算 COUNT 就必须扫全量**，loose index scan 失效。**"能分组"和"能聚合"是两件事**。
- **追问**：
  1. 为什么 `WHERE category='数码' ORDER BY price` 不需要排序，而 `ORDER BY category, price`（不带 WHERE）需要？
  2. **`SELECT DISTINCT city FROM users` 和 `SELECT city, COUNT(*) FROM users GROUP BY city` 的计划差在哪？为什么？**
  3. **如果给 `users` 加一个 `(city, age, id)` 索引，`ORDER BY city, age` 的计划会变吗？**
  4. `Using index for group-by` 这个 loose index scan 有没有**前提**（比如 GROUP BY 列必须是索引前缀）？不满足会怎样？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM products WHERE category='数码' ORDER BY price; EXPLAIN SELECT * FROM products ORDER BY category, price; EXPLAIN SELECT * FROM users ORDER BY city, age; EXPLAIN SELECT city, age, COUNT(*) FROM users GROUP BY city, age;"
  ```

### O-14. 联合索引的最左前缀规则：范围查询**之后**的列还能不能用？为什么 `age` 单列在本机能走 skip scan？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **最左前缀**：`idx_city_age(city, age)` 只有在**从 `city` 开始连续**用到索引列时才有效。实测 `WHERE age=30`（`SELECT *`）→ `type=ALL`、`possible_keys=NULL`。
  2. **但 9.2 有 skip scan**：实测 `SELECT city, age FROM users WHERE age=30` → **`type=range`、`key=idx_city_age`、`key_len=131`、`rows=19911`、`Extra = Using where; Using index for skip scan`**。`EXPLAIN ANALYZE` 更清楚：
     ```
     -> Covering index skip scan on users using idx_city_age over age = 30  (cost=5077 rows=19911) (actual time=0.591..6.37 rows=4651 loops=1)
     ```
  3. **skip scan 的原理**：`city` 只有 **8 个**取值（实测 `SHOW INDEX` 里 `idx_city_age` 的 `city` 基数 = **7**），优化器把"跳过 city"拆成 **对每个 city 值各做一次 `age=30` 的 range 扫描**，8 次小 range 代替 1 次全索引扫描。**前缀列基数低是前提**。
  4. **但 `SELECT *` 时 skip scan 失效**：实测 `SELECT * FROM users WHERE age=30` → **`type=ALL`**。因为 skip scan 命中 4651 行后**每行都要回表**（4651 次随机 IO），不如全表顺序扫 199110 行。**覆盖索引是 skip scan 能否生效的关键**。
  5. **范围查询之后的列**：实测 `WHERE city='北京' AND age=30` → `key_len=131`（两列都用了）；`WHERE city LIKE '北%' AND age=30` → `key_len=131`、**`Using index condition`** —— 说明 `age` 在 range 之后**依然被用于索引条件下推**（ICP），只是**不能再用于区间定位**。
  6. **一句话**：范围列**之后**的列不能继续缩小扫描区间，但**可以**继续用作过滤条件（ICP），也可以**继续参与排序**（因为索引本身是有序的）。
- **追问**：
  1. skip scan 的**前提条件**有哪些（基数、覆盖、估计代价）？哪一条在本机不满足导致 `SELECT *` 走全表？
  2. **如果 `city` 的取值变成 5000 个（基数很高），skip scan 还能用吗？为什么？**
  3. `WHERE city='北京' AND age>30 AND status=1` 里，三个条件分别在哪一层生效？
  4. **为什么 `key_len=131` 只能说明"两列都参与了"，不能说明"两列都用于定位"？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW INDEX FROM users; EXPLAIN SELECT * FROM users WHERE age=30; EXPLAIN SELECT city, age FROM users WHERE age=30; EXPLAIN SELECT * FROM users WHERE city='北京' AND age=30; EXPLAIN SELECT * FROM users WHERE city LIKE '北%' AND age=30;"
  ```

### O-15. 覆盖索引什么时候是好事？什么时候反而更慢？联合索引的列顺序怎么定？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **覆盖索引 = 查询需要的列全在索引里 → 不回表**。本机实测 `SELECT city, age FROM users WHERE city='北京' AND age=30` → `type=ref`、`key_len=131`、**`Using index`**。
  2. **代价**：覆盖索引把**更多列塞进索引** → 索引更宽 → 树更高、Buffer Pool 里索引页更多 → 写放大更大（本机 `idx_city_age` 已经是 2 列）。
  3. **什么时候覆盖索引更慢**：① 覆盖索引太宽导致**扫描的索引页比数据页还多**；② 优化器为了用覆盖索引，**选了比"少量回表"更贵的计划**；③ 覆盖索引的选择性太差，扫的条目数暴涨。
  4. **本机实测的反例**：`SELECT * FROM products ORDER BY category, price` → `ALL` + `Using filesort`，**没有**用 `idx_category_price` 走覆盖扫描——因为 `SELECT *` 需要全部列，而**"扫 5000 个索引项 + 5000 次回表"比"全表扫 + 排序"更贵**。**优化器放弃覆盖索引，不是 bug。**
  5. **联合索引列顺序**：① **等值条件的列在前**；② **范围/排序的列在后**；③ **区分度高不等于要放最前**——真正决定顺序的是"哪一列的选择性能把范围收窄"。
  6. **本机 `idx_city_age(city, age)` 的顺序是对的**：`city` 基数 7（低）、`age` 基数 344（高）。等值 `city` 在前能收窄到 25000 行；`age` 在后做 ICP 过滤。**但如果最常见的查询是 `WHERE age=?`，这个顺序就是错的**——需要 `(age, city)`。
- **追问**：
  1. `SELECT city, age FROM users WHERE age=30` 用上了覆盖索引 + skip scan 才 6.6ms；如果去掉覆盖（`SELECT *`）代价变成多少？为什么？
  2. **如果给 `users` 加一个 `(age, city)` 索引，`WHERE city='北京' AND age=30` 的计划会变吗？哪条索引会被选中？**
  3. 覆盖索引要不要包含 `SELECT` 里所有列（包括 `SELECT *`）？为什么？
  4. **"区分度高的列放最左"这句话，在 `idx_city_age` 上成立吗？用实测基数说明。**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT city, age FROM users WHERE city='北京' AND age=30; EXPLAIN SELECT * FROM products ORDER BY category, price; SELECT COUNT(DISTINCT city) AS city_card, COUNT(DISTINCT age) AS age_card FROM users;"
  ```

### O-16. ICP（索引条件下推）：它到底减少了什么？本机实测的两个证据是什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **ICP 的机制**：把**能用索引列表达**的过滤条件**下推到存储引擎层**，在**回表之前**先在索引上判断，不满足的**直接跳过、不回表**。
  2. **省掉的是"回表次数"**，不是"扫描条目数"。扫描的索引条目数不变，减少的是**随机 IO 次数**。
  3. **本机实测证据一**：`SELECT * FROM users WHERE city LIKE '北%' AND age=30` → `type=range`、`key=idx_city_age`、`key_len=131`、`rows=49030`、**`Using index condition`**。如果没有 ICP，`age=30` 这个条件**不在任何可用索引里**（`city` 是前缀通配、`age` 虽是索引第二列但被 range 隔断），只能在回表后过滤 → **49030 次回表**；有了 ICP → **只有满足 `age=30` 的那部分才回表**。
  4. **本机实测证据二**：`SELECT * FROM products WHERE category='数码' AND price BETWEEN 100 AND 500` → `type=range`、`key=idx_category_price`、`key_len=135`、`rows=1`、**`Using index condition`**。
  5. **什么时候 ICP 无效**：① 条件列不在索引里（如 `SELECT * FROM users WHERE city='北京' AND name LIKE 'user_1%'` → 实测 `Using where`，**没有** ICP，因为 `name` 不在任何索引中）；② 条件涉及类型转换；③ 覆盖索引场景下不需要回表，ICP 的意义变小。
  6. **开关**：`optimizer_switch` 里 `index_condition_pushdown=on`（本机实测 ON），`engine_condition_pushdown=on` 也开。
- **追问**：
  1. ICP 减少的是"扫描条目数"还是"回表次数"？用本机 `rows=49030` 这个数字说清楚。
  2. **如果把 `users.name` 也加进 `idx_city_age`，改成 `(city, age, name)`，ICP 的效果会变吗？**
  3. ICP 和"覆盖索引"能同时省两样东西吗？
  4. `Using index condition` 和 `Using where` **同时**出现，意味着什么？本机哪条 SQL 是这样？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE city LIKE '北%' AND age=30; EXPLAIN SELECT * FROM products WHERE category='数码' AND price BETWEEN 100 AND 500; EXPLAIN SELECT * FROM users WHERE city='北京' AND name LIKE 'user_1%';"
  ```

### O-17. MRR（Multi-Range Read）和 BKA：它们解决的是回表的什么代价？本机开关状态如何？

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  1. **回表的代价是"随机 IO"**：二级索引按 `(key, pk)` 排序，回表按 `pk` 定位到聚簇索引 → 顺序完全随机 → 每行一次随机读。
  2. **MRR 的做法**：把回表的 `pk` 收集起来**按 `pk` 排序**，再顺序回表 → **随机 IO 变顺序 IO**。代价是要额外缓冲空间。
  3. **BKA（Batch Key Access）**：MRR + **把回表读到的行**用于判断**更多索引条件**，进一步减少回表次数。前提是要有**足够好的过滤条件**。
  4. **本机开关（实测 `optimizer_switch`）**：`mrr=on`、`mrr_cost_based=on`（成本模型决定是否用 MRR）、**`batched_key_access=off`**（BKA 默认关闭）。
  5. **所以本机 MRR 是可能生效的**。但要注意：MRR 的收益依赖"回表行数多 + Buffer Pool 装不下"。本机 Buffer Pool 512MB 而 `orders` 表约 180MB，**大部分能装下 → MRR 收益有限**，这正是 `mrr_cost_based=on` 会关掉它的原因。
  6. **更实用的替代**：**覆盖索引**（彻底不表）+ **延迟关联**（把回表推迟到只剩 20 行）。本机实测延迟关联把深度分页从 **186ms → 21.4ms**，比 MRR 的效果更直接。
- **追问**：
  1. MRR 和"延迟关联"都在优化回表，**它们分别在哪一步起作用**？
  2. **如果 Buffer Pool 从 512MB 扩到 8GB（本机 `orders` 能全装下），MRR 的收益会变大还是变小？**
  3. BKA 为什么默认关闭？打开它需要什么前提？
  4. MRR 需要额外缓冲，这个缓冲放在哪？会不会挤掉 Buffer Pool 的页？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT @@optimizer_switch; SHOW VARIABLES LIKE 'innodb_buffer_pool_size'; SHOW VARIABLES LIKE 'innodb_read_io_threads';"
  ```

### O-18. skip scan（跳跃扫描）：官方术语、成立条件、本机 9.2 的实测行为

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **官方术语**：MySQL 官方叫 **skip scan**（跳跃扫描），不是"跳跃索引"。它是 8.0+ 的优化器能力，由 `optimizer_switch` 的 `skip_scan` 控制（**本机实测 ON**）。
  2. **原理**：查询只用到联合索引的**后面几列**时，优化器不放弃，而是**枚举前缀列的每个取值**，对每个取值做一次 range 扫描。
  3. **成立前提**：① 前缀列**基数很低**（本机 `city` 基数实测 **7**）；② 查询是**覆盖索引**（否则回表成本吃掉收益）；③ 优化器估算总成本更低。
  4. **本机实测**：`SELECT city, age FROM users WHERE age=30` → `type=range`、`key=idx_city_age`、`key_len=131`、`rows=19911`、`Extra = Using where; Using index for skip scan`；`EXPLAIN ANALYZE` 显示 `Covering index skip scan on users using idx_city_age over age = 30 (cost=5077 rows=19911) (actual time=0.591..6.37 rows=4651 loops=1)`。
  5. **对照**：`SELECT * FROM users WHERE age=30` → **`type=ALL`**（`possible_keys=NULL`）。**同一个条件，只因为多了 `SELECT *` 就从 skip scan 变成全表扫描** —— 这就是"覆盖索引是 skip scan 的生命线"。
  6. **⚠️ 版本提示**：这是 **9.2 的实测行为**。8.0 / 5.7 的优化器版本不同，skip scan 的触发条件与是否启用都可能不同；**不要把"9.2 能 skip scan"当成通用结论**去回答 8.0 的面试题。
- **追问**：
  1. skip scan 和"最左前缀原则"矛盾吗？如果不矛盾，怎么解释 `WHERE age=30` 也能用 `idx_city_age`？
  2. **如果 `city` 的基数从 7 涨到 5000，skip scan 还会被选吗？估算的 `cost` 会变成什么样？**
  3. 本机 `users` 有 8 个城市，`city` 基数显示 7（不是 8）——这个差异正常吗？说明什么？
  4. 怎么用一条 SQL 在本机**证明** skip scan 真的枚举了多个 city 前缀值？（提示：看 `EXPLAIN ANALYZE` 的 `loops` 或看 `Extra`）
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN SELECT city, age FROM users WHERE age=30;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT city, age FROM users WHERE age=30;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM users WHERE age=30; SELECT @@optimizer_switch LIKE '%skip_scan=on%' AS skip_scan_on;"
  ```

### O-19. 回表代价与延迟关联：本机实测 186ms → 21.4ms 是怎么来的？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **代价模型**：`LIMIT 100000, 20` 的语义是"**产出并丢弃**前 10 万行"。如果需要回表，代价 = **10 万次索引扫描 + 10 万次随机回表**，只返回 20 行。
  2. **本机实测（`EXPLAIN ANALYZE` 的 `actual time`）**：
     - **原始**：`SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20` → `actual time=186..186`，树里是 `Index lookup on orders using idx_status_created (status = 0) (reverse) (actual time=8.8..184 rows=100020 loops=1)` → **100020 次索引读 + 100020 次回表**。
     - **延迟关联**：`SELECT o.* FROM orders o JOIN (SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20) t ON o.id=t.id` → **`actual time=21.4..21.5`**，树里内层是 `Covering index lookup on orders using idx_status_created (status = 0) (reverse) (actual time=0.628..19.1 rows=100020 loops=1)`（**覆盖索引，0 次回表**），外层是 `Single-row index lookup on o using PRIMARY (id = t.id) (actual time=0.00487..0.00489 rows=1 loops=20)` → **只有 20 次回表**。
     - **差距 8.7 倍**（186ms → 21.4ms），**省下的就是 10 万次随机回表**。
  3. **普通 `EXPLAIN` 也看得出结构差别**：延迟关联的派生表 `type=ALL`、`rows=100020`（物化），外层 `o` 是 `type=eq_ref`、`key=PRIMARY`、`rows=1`；内层 `Extra = Backward index scan; Using index`。
  4. **限制**：内层**必须能覆盖排序键与过滤键**，否则优化器自己回表，延迟关联白做（本机内层走 `idx_status_created` 正好覆盖 `status, created_at, id`）。
  5. **别忘了延迟关联会让"延迟"变多**：它要等 10 万条索引项全部扫完才能开始回表 → **首字节时间（TTFB）变差**，只是总耗时变好。对分页接口来说这是可接受的交易。
  6. **别忘了还有个更快的方案**：Keyset（见 O-20，**3.08ms**）。
- **追问**：
  1. 延迟关联省下的是"扫描"还是"回表"？本机 100020 与 20 这两个数字分别对应什么？
  2. **如果内层子查询写成 `SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20`（而不是 `SELECT id`），延迟关联还成立吗？本机 `EXPLAIN` 会显示成什么样？**
  3. 延迟关联对**首字节时间**和**总耗时**的影响分别是什么？哪个指标会变差？
  4. 如果分页结果**必须按 `created_at` 全局排序**且要支持跳页，延迟关联还有用吗？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT o.* FROM orders o JOIN (SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20) t ON o.id=t.id;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT o.* FROM orders o JOIN (SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20) t ON o.id=t.id;"
  ```

### O-20. Keyset（游标）分页 vs 深度分页：本机实测 3.08ms vs 186ms，代价是什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **Keyset 的写法**：`WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 20`。**用上一页最后一行的排序键做游标**，而不是用 OFFSET。
  2. **本机实测**：`EXPLAIN ANALYZE` → `actual time=3.08..3.08`，树里是 `Covering index lookup on orders using idx_status_created (status = 0) (reverse) (actual time=0.552..2.57 rows=11131 loops=1)` → **只扫了 11131 个索引条目**（游标正好落在数据中间，剩余可读的就这么多条），**0 次多余回表**。
  3. **对比基准**：同一张表同一条件，深度分页 `actual time=186..186`、扫 100020 条。**Keyset 快约 60 倍**。
  4. **对比延迟关联**：延迟关联 21.4ms，Keyset 3.08ms。**Keyset 赢在"根本不用扫过的那 10 万条"**。
  5. **Keyset 的硬限制**：**只能顺序翻页，不能跳到任意页**（第 500 页拿不到游标）。这正是它快的**原因**——扫量与页码无关。
  6. **配套做法**：① 需要跳页时用**延迟关联 + 页码上限**（限制最多翻到第 N 页）；② 或者提供"按时间/按 ID 定位"的入口，让用户从某个锚点开始翻。
- **追问**：
  1. 为什么 `(created_at, id)` 要**两个**列？只用 `created_at` 会出什么问题？
  2. **如果 `created_at` 有重复值（本机 `orders` 的 `created_at` 精确到秒、同一秒可能有几百行），只用 `created_at` 做游标会漏数据还是重复数据？**
  3. Keyset 能不能支持"跳到第 500 页"？如果产品一定要这个功能，代价是什么？
  4. Keyset 的游标应该**编码成不透明的 token** 还是直接暴露 `created_at`/`id`？各自的风险？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0 AND (created_at,id) < ('2026-12-01 00:00:00',999999) ORDER BY created_at DESC, id DESC LIMIT 20;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM orders WHERE status=0 AND (created_at,id) < ('2026-12-01 00:00:00',999999) ORDER BY created_at DESC, id DESC LIMIT 20;"
  ```

### O-21. `COUNT(*)` / `COUNT(列)` / `COUNT(DISTINCT 列)` 的执行路径差在哪？本机实测是什么？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **`COUNT(*)`**：只需要知道有多少行 → 选**最窄的可用索引**做全索引扫描，**不读数据行**。本机实测 → **`type=index`、`key=idx_created_at`、`key_len=5`、`rows=199110`、`Using index`**。注意**没选 PRIMARY（`key_len=8`）**——因为 `idx_created_at` 更窄。
  2. **`COUNT(列)`**：必须**读取该列的值**并判断是否为 NULL。本机实测 `COUNT(status) FROM users` → **`type=ALL`、`key=NULL`、`rows=199110`** —— `status` **不在任何二级索引里** → 只能顺序扫聚簇索引。
  3. **对比很有说服力**：`COUNT(*)` 走 `type=index`（窄索引扫），`COUNT(status)` 走 `type=ALL`（聚簇索引扫）。**"更差的 type 反而更对"**，因为 `type=index` 的那条还要回表。
  4. **`COUNT(DISTINCT 列)`**：要去重。本机实测 `COUNT(DISTINCT city) FROM users` → **`type=range`、`key=idx_city_age`、`key_len=130`、`rows=8`、`Using index for group-by`** —— **loose index scan** 直接定位 8 个分组，**没有 `Using temporary`**。**这是 9.2 的行为**，8.0 上常见的是 `Using temporary`。
  5. **结论**：**统计行数永远用 `COUNT(*)`**。要精确值且不能接受慢，就维护计数表 / Redis 计数器；要近似值，用 `EXPLAIN` 的 `rows`（本机 `users` 给 **199110**，真实 200000，误差 0.45%）。
  6. **大表 COUNT 的替代**：`information_schema.TABLES.TABLE_ROWS`（本机 `users` → **199110**、`orders` → **996726**、`products` → **5135**）；维护一张计数表；或者建一个窄的专用索引让 `COUNT(*)` 更快。
- **追问**：
  1. 为什么 `COUNT(*)` 选 `idx_created_at` 而不是 `PRIMARY`？"最窄索引"怎么量化？
  2. **如果给 `users.status` 加一个二级索引，`COUNT(status)` 的 `type` 会变成什么？总耗时一定会变快吗？**
  3. `COUNT(DISTINCT city)` 本机用 loose index scan，**8.0 上通常是什么计划**？为什么版本差异会导致"面试答案对不上"？
  4. 需要"精确且实时"的行数、且表有 1000 万行，你的方案是什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT COUNT(*) FROM users; EXPLAIN SELECT COUNT(status) FROM users; EXPLAIN SELECT COUNT(DISTINCT city) FROM users; SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA='dblab' AND TABLE_NAME IN ('users','orders','products');"
  ```

### O-22. JOIN 算法：NLJ、BNL、hash join 分别长什么样？本机 9.2 的 `Extra` 文案是什么？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **Index Nested-Loop（INLJ）**：驱动表每取一行，就用被驱动表的**索引**去查一次。**本机实测**：`SELECT * FROM employee e JOIN dept d ON e.dept_id = d.id` → `d` 是 `type=ALL`（3 行小表）、`e` 是 **`type=ref`、`key=idx_dept`、`key_len=4`、`ref=dblab.d.id`、`rows=1`** → 走 INLJ。
  2. **Block Nested-Loop（BNL）**：驱动表每取一批，就与被驱动表的**整块数据**做笛卡尔比较。8.0 已把 `block_nested_loop` 改造成 hash join 语义。
  3. **9.2 的 hash join**：本机实测 `optimizer_switch` 里 **`hash_join=on`**，且 `SELECT * FROM employee e JOIN dept d ON e.name = d.name`（连接列**没有索引**）→ **`e` 是 `type=ALL`、`rows=4`、`filtered=25.00`、`Extra = Using where; Using join buffer (hash join)`**。
  4. **⚠️ 版本口径**：老面经写的 `Using join buffer`（不带 `(hash join)`）是 8.0 的 BNL；**9.2 会在文案里明确写 `(hash join)`**。回答时要说明版本。
  5. **JOIN 顺序比索引更决定性能**：本机实测 `SELECT * FROM orders o JOIN users u ON o.user_id = u.id WHERE o.status = 0` → `o` 是 `type=ref`、`key=idx_status_created`、`rows=440894`，`u` 是 `type=eq_ref`、`key=PRIMARY`、`rows=1`。**驱动表一次扫 44 万行**，每行一次主键查找 —— 计划本身没错，但代价极高。
  6. **治理**：① 连接列**两侧都要有索引**；② **让小表当驱动表**（本机 `dept` 3 行 vs `employee` 4 行）；③ JOIN 的表数量控制在 3 张以内；④ 必要时用 `STRAIGHT_JOIN` 强制顺序。
- **追问**：
  1. `hash join` 和 `BNL` 的**内存行为**差在哪？本机 `block_nested_loop=on` 说明什么？
  2. **如果 `dept.name` 上建了索引，`e.name = d.name` 的 JOIN 会变成什么计划？`Extra` 里的 `(hash join)` 还在吗？**
  3. 本机 `orders JOIN users` 那条计划里，`rows=440894` 的驱动表是热点用户造成的吗？换成 `user_id=1` 呢？
  4. 什么时候 `STRAIGHT_JOIN` 是好主意？它有什么风险？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM employee e JOIN dept d ON e.dept_id=d.id; EXPLAIN SELECT * FROM employee e JOIN dept d ON e.name=d.name; EXPLAIN SELECT * FROM orders o JOIN users u ON o.user_id=u.id WHERE o.status=0; SELECT @@optimizer_switch LIKE '%hash_join=on%' AS hash_join_on;"
  ```

### O-23. 半连接策略：`EXISTS` 和 `IN` 分别被优化成什么？物化是怎么发生的？

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  1. **`optimizer_switch` 里半连接开关全开（本机实测）**：`semijoin=on`、`firstmatch=on`、`loosescan=on`、`duplicateweedout=on`、`materialization=on`。
  2. **策略一：FirstMatch**。本机实测 `SELECT * FROM products p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.product_id = p.id)` → `p` 是 `type=ALL`（5135 行）、`o` 是 `type=ref`、`key=idx_product`、`key_len=8`、`ref=dblab.p.id`、`rows=202`、**`Extra = Using index; FirstMatch(p)`**。FirstMatch = **驱动表每取一行，就用 `o` 的索引查一次，命中即停止**（短路）。
  3. **策略二：Materialization（物化）**。本机实测 `SELECT * FROM products p WHERE p.id IN (SELECT product_id FROM orders WHERE status = 0)` → 子查询被**物化**：`select_type=MATERIALIZED`、`table=orders`、`type=ref`、`key=idx_status_created`、`rows=440894`；外层用 **`type=eq_ref`、`key=<auto_distinct_key>`、`key_len=8`** 去查这个临时结果集；`p` 是 `type=ALL`（5135）。
  4. **物化的关键动作是"去重"**：`<auto_distinct_key>` 就是 MySQL 给物化结果自动建的**去重索引**（`duplicateweedout` 的表现）。子查询返回几十万行有重复 `product_id`，去重后建临时索引 → 外层每次 `eq_ref` 查一次。
  5. **物化 vs FirstMatch 怎么选**：子查询结果**大且有重复** → 物化（一次扫 + 建索引 + 多次点查）；子查询结果**小** → FirstMatch（短路，不建临时表）。本机两个例子正好是两端。
  6. **回写能力**：MySQL 8.0.16+ 支持把半连接**下推到外层**（`semijoin` → 直接 JOIN），本机 `subquery_to_derived=off`，所以走的是上面的经典路径。
- **追问**：
  1. FirstMatch 和 Materialization 的**触发条件**分别是什么？本机两个例子为什么分别走了不同的策略？
  2. **如果子查询改成 `SELECT DISTINCT product_id FROM orders WHERE status=0`，物化时还需要 `<auto_distinct_key>` 吗？**
  3. `duplicateweedout` 和 `materialization` 有什么区别？哪个是"排序去重"？
  4. **如果把 `EXISTS` 写成 `IN`，在本机这个例子上哪个更快？本机实测的 `rows` 分别是多少？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "EXPLAIN SELECT * FROM products p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.product_id=p.id); EXPLAIN SELECT * FROM products p WHERE p.id IN (SELECT product_id FROM orders WHERE status=0); SELECT @@optimizer_switch LIKE '%semijoin=on%' AS semijoin_on;"
  ```

### O-24. 统计信息与直方图：什么时候 `rows` 会错到离谱？直方图能救吗？

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  1. **统计信息的三个来源**：① **InnoDB 采样统计**（`innodb_stats_persistent=ON` 存到 `mysql.innodb_index_stats`，`innodb_stats_persistent_sample_pages=20`）；② **直方图**（`ANALYZE TABLE ... UPDATE HISTOGRAM`，存在 `information_schema.COLUMN_STATISTICS`）；③ **`optimizer_switch` 的假设性优化**。
  2. **本机实测 `information_schema.COLUMN_STATISTICS` 存在但为空**（`COUNT(*) = 0`）—— 说明本库**没有建过直方图**，优化器完全依赖采样统计。
  3. **采样统计解决不了倾斜**：均匀采样页对"热点值"的估计会系统性偏差。本机实测 `orders WHERE user_id=1` 估算 **21432**、实际 **10000**（高估 2.14 倍），`users WHERE age=30` 估算 **19911**、实际 **4651**（高估 4.28 倍）。
  4. **直方图能解决什么**：它记录**单个列的值的分布**（等宽/等高桶），对**单列等值谓词**的选择性估计特别准。MySQL 8.0+ 优化器会自动使用与索引统计冲突的直方图。
  5. **直方图解决不了什么**：**多列联合谓词**（如 `city=? AND age=?`）和**跨列相关性**（本机 `orders` 里 `user_id` 与 `status` 的相关性）——直方图是**单列**的。
  6. **本机实测的 `optimizer_trace` 证据**：`SELECT id FROM users WHERE age+1=30` 的 `considered_access_paths` 只有一条 `{"cost": 20175.8, "chosen": true, "access_type": "scan", "rows_to_scan": 199110, "resulting_rows": 199110}`，`rejected_access_paths` 为 **`NULL`** —— 因为**根本没有候选索引**（列上套了函数），优化器没有"放弃"任何东西。
- **追问**：
  1. `optimizer_trace` 里 `considered_access_paths` 和 `rejected_access_paths` 分别告诉你什么？本机这条为什么 `rejected` 是 NULL？
  2. **如果 `orders.user_id` 上建了直方图，本机 `WHERE user_id=1` 的估算会从 21432 变成多少？**
  3. `ANALYZE TABLE` 和 `ANALYZE TABLE ... UPDATE HISTOGRAM` 分别做什么？各自的代价？
  4. `innodb_stats_auto_recalc=ON` 的重算触发条件是什么？为什么它对"批量导入后"不总是够快？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'innodb_stats%'; SELECT COUNT(*) AS column_stats FROM information_schema.COLUMN_STATISTICS; SELECT TABLE_NAME, INDEX_NAME, STAT_VALUE, CARDINALITY FROM mysql.innodb_index_stats WHERE TABLE_NAME IN ('users','orders') LIMIT 20;"
  ```
  > 【需写操作，本环境未实跑】`ANALYZE TABLE` 与直方图的创建需要写权限，这里只给命令不给执行。

### O-25. `sys` schema 怎么用？索引冗余 / 未使用索引怎么查？本机实测结果是什么？

- **难度**：★★★☆☆　**频率**：中频
- **参考答案要点**：
  1. **`sys` 是 performance_schema 的"翻译层"**：把 P_S 的原始表翻译成人能读的视图。本机实测存在 50+ 个视图，包括 `schema_unused_indexes`、`schema_redundant_indexes`、`schema_index_statistics`、`schema_table_lock_waits`、`schema_tables_with_full_table_scans`、`statement_analysis`、`statements_with_sorting`、`statements_with_temp_tables`、`innodb_lock_waits`、`ps_check_lost_instrumentation` 等。
  2. **`schema_unused_indexes`（实测 5 行）**：`dblab.employee.idx_dept`、`dblab.orders.idx_product`，以及 3 条 `performance_schema` 自己的索引。
  3. **⚠️ 重要陷阱**："未使用"**不等于"可以删"**。本机 `idx_dept` 是 `employee` 表**唯一的** `dept_id` 索引，而 `employee JOIN dept` 正是靠它走 INLJ（实测 `type=ref`、`key=idx_dept`）。它"未被使用"只是因为**当前会话负载恰好没跑到那条 SQL**。删掉它 → JOIN 立刻退化成 hash join。
  4. **`schema_redundant_indexes`（实测 0 行）**：真正"被别的索引覆盖"的重复索引。本机没有。**这才是可以放心删的那一类**（但仍要等低峰期）。
  5. **判定"可删"的前置条件**：① `schema_redundant_indexes` 命中；② 观察期内（至少覆盖一个完整业务周期）`schema_unused_indexes` 稳定命中；③ 该索引**不是**唯一索引、不是外键所需索引、不是覆盖索引的唯一来源。
  6. **`statement_analysis` / `statements_with_sorting` / `statements_with_temp_tables`** 是"慢 SQL 排行榜"；`innodb_lock_waits` 是"锁等待排行榜"；`schema_table_lock_waits` 是"MDL 阻塞排行榜"。
- **追问**：
  1. 本机 `idx_dept` 被 `schema_unused_indexes` 命中，为什么**不能删**？怎么验证它是必要的？
  2. **怎么设计一个安全的"删索引"流程（观察期、灰度、回滚）？**
  3. `schema_redundant_indexes` 和 `schema_unused_indexes` 的语义差在哪？交集应该怎么理解？
  4. `sys.statement_analysis` 和 `performance_schema.events_statements_summary_by_digest` 是什么关系？取数口径差在哪？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT * FROM sys.schema_unused_indexes; SELECT COUNT(*) AS redundant FROM sys.schema_redundant_indexes; SELECT * FROM sys.schema_redundant_indexes; SELECT * FROM sys.schema_table_lock_waits; SELECT digest_text, count_star, sum_errors FROM sys.statement_analysis LIMIT 5;"
  ```

### O-26. 慢日志与 `performance_schema` 的排查路径：从"现象"到"SQL"的标准动作是什么？

- **难度**：★★★☆☆　**频率**：高频
- **参考答案要点**：
  1. **慢日志**（本机 `long_query_time=0.2`，落在 `.runtime/mysql/slow.log`）：**最该看的不是 `Query_time`，而是 `Rows_examined / Rows_sent` 的比值**。比值大 = 索引问题；比值小但耗时长 = **锁 / IO / 外部依赖**问题，**不是 SQL 的问题**。
  2. **第二个指标：`Lock_time / Query_time`**。占比大 → 锁等待 → 转 `performance_schema.data_lock_waits`。
  3. **第三步：`performance_schema` 的分层定位**：
     - 找 SQL → `events_statements_summary_by_digest` / `sys.statement_analysis`（按 `sum_errors`、`sum_lock_time`、`sum_rows_examined` 排序）。
     - 找执行计划 → `EXPLAIN` / `EXPLAIN ANALYZE`（本机实测可拿到 `actual time`）。
     - 找锁 → `data_locks` + `data_lock_waits`（结构本机实测确认：`REQUESTING_*` / `BLOCKING_*` 两组列）。
     - 找 MDL → `metadata_locks` + `sys.schema_table_lock_waits`。
     - 找事务 → `information_schema.INNODB_TRX`。
     - 找 IO → `sys.waits_by_host_by_latency` / `sys.io_global_by_wait_by_latency`。
  4. **临时表与临时表空间**：本机实测 `Created_tmp_tables=42`、`Created_tmp_disk_tables=0`、`Created_tmp_files=4` —— **`Created_tmp_disk_tables` 才是危险信号**（内存临时表不够用、落磁盘）。`Extra` 里的 `Using temporary` 是它的 SQL 层对应物。
  5. **Buffer Pool 命中率**：本机实测 `Innodb_buffer_pool_read_requests=4798018`、`Innodb_buffer_pool_reads=6554` → 命中率 ≈ **99.86%**。**一旦这个数字开始掉，说明扫描污染或 undo 膨胀开始挤占 Buffer Pool**。
  6. **排查顺序（可直接背）**：现象（慢 / 报错）→ 慢日志分流（索引问题 vs 锁问题）→ P_S 定位到具体 SQL / 锁 / 事务 → `EXPLAIN ANALYZE` 拿实际 → 改写或加索引 → 复测对比。
- **追问**：
  1. 一条 `Query_time=0.3s`、`Rows_sent=1`、`Rows_examined=1` 的慢查询，你会先查什么？**为什么它不是 SQL 语法问题？**
  2. **本机 `Created_tmp_disk_tables=0` 说明什么？如果它涨到 10000，`Extra` 里对应会出现什么？**
  3. `Innodb_buffer_pool_reads` 开始上涨，可能是哪三件事造成的？各自的排查动作？
  4. `data_lock_waits` 和 `data_locks` 分别在什么时候有数据？只看其中一个会漏掉什么？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW VARIABLES LIKE 'long_query_time'; SHOW VARIABLES LIKE 'min_examined_row_limit'; SHOW GLOBAL STATUS LIKE 'Created_tmp%'; SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read%'; SELECT digest_text, count_star, sum_errors, sum_lock_time, sum_rows_examined FROM performance_schema.events_statements_summary_by_digest ORDER BY sum_rows_examined DESC LIMIT 5;"
  ```

---

## 四、组合场景题 · S-01 ~ S-10

> **答题要求（每题都要按这五步答，缺一步扣 2 分）**：
> ① **先看什么指标 / 日志** → ② **怎么定位** → ③ **根因** → ④ **改法（短期止血 / 长期治理）** → ⑤ **怎么验证改完真的好了**
> 每题情境 ≤150 字。参考答案为分层要点（**止血 / 根治 / 验证**）。

### S-01. 订单取消接口在高峰期出现大量 1205。线上 `orders` 100 万行、`status` 上有索引，Redis 里缓存了商品详情。请定位并给出改法。

- **难度**：★★★★★　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. 先看 `performance_schema.events_errors_summary_global_by_error` 里 `ERROR_NUMBER=1205` 的 `SUM_ERROR_RAISED` 与 `LAST_SEEN`（本机实测该表有 `ERROR_NAME=ER_LOCK_WAIT_TIMEOUT`、`SQL_STATE=HY000`），确认是**行锁超时**而不是 MDL。
    2. 用 `data_lock_waits` + `data_locks` 找出**阻塞源**（`BLOCKING_*` 侧），用 `INNODB_TRX` 看阻塞事务的 `trx_started` / `trx_rows_locked` / `trx_query` → 判断是"一个大事务锁了很多行"还是"大量事务抢同一行"。
    3. 确认锁的**范围**：`SELECT COUNT(*) FROM data_locks WHERE OBJECT_NAME='orders' AND LOCK_MODE LIKE 'X%'`。本机实测 `orders WHERE user_id=1 FOR UPDATE` 会产生 **10025 条二级索引锁 + 10000 条主键锁** —— 如果取消接口的 `WHERE` 条件没走 `idx_status_created`，锁范围会失控。
    4. 短期：给取消接口的 SQL 加 `NOWAIT` 或缩短 `innodb_lock_wait_timeout`（本机 10 秒）→ **快速失败 + 提示用户重试**，别让请求堆在连接池里。
  - **根治**：
    5. 保证取消语句走 `idx_status_created(status, created_at)`，且**条件里带上 `id` 等值**（把 range 降成 `eq_ref`），避免"按 status 扫 44 万行再锁"。
    6. 事务边界收窄：**"查 → 判断 → 改"合并成一条原子 UPDATE**（`UPDATE orders SET status=2 WHERE id=? AND status=1`，看 `affected_rows`），消除"校验用快照读、更新用当前读"的不一致（见 V-17）。
    7. 把**商品详情缓存**从取消链路里摘出去：取消流程**不要读商品详情**（Redis 读 + DB 回查），否则持锁时间被网络 IO 拉长。**持锁时间 = 事务时长**，这是并发度上限的直接决定因素。
    8. 热点行（如 `user_id=1` 的 10000 行）做**分段 / 排队**（见 S-09）。
  - **验证**：
    9. 改完对比：`EXPLAIN ANALYZE` 前后对比 `actual time`；观察 `Innodb_row_lock_waits`（本机有 `Innodb_row_lock_current_waits` / `Innodb_row_lock_time_avg` / `Innodb_row_lock_time_max`）；观察 `1205` 的 `SUM_ERROR_RAISED` 增速是否归零。
- **追问**：
  1. 如果 `1205` 的 `SQL_STATE` 是 `HY000` 而业务代码按 `40001`（序列化失败）来重试，会发生什么？
  2. **如果取消接口和"库存回滚"接口在同一个事务里，而库存回滚要调外部支付网关（耗时 800ms），锁的持有时间会怎么变？该怎么拆？**
  3. Redis 里的商品详情缓存在这个场景里，到底是"加速"还是"放大故障"？在哪个环节放大？
  4. 如果定位发现阻塞源是一个**每小时跑一次的报表 SQL**，先改报表还是先改取消接口？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT ERROR_NUMBER, ERROR_NAME, SQL_STATE, SUM_ERROR_RAISED, LAST_SEEN FROM performance_schema.events_errors_summary_global_by_error WHERE ERROR_NUMBER IN (1205,1213); SELECT OBJECT_NAME, INDEX_NAME, LOCK_MODE, COUNT(*) AS cnt FROM performance_schema.data_locks WHERE OBJECT_SCHEMA='dblab' GROUP BY OBJECT_NAME, INDEX_NAME, LOCK_MODE; EXPLAIN SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  ```

### S-02. 一个每小时的报表 SQL 跑 5 分钟，期间主库 Buffer Pool 命中率从 99.8% 掉到 91%，业务查询全面变慢。`users` 20 万行、`orders` 100 万行。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. 先看 `Innodb_buffer_pool_read_requests` vs `Innodb_buffer_pool_reads`（本机实测 4798018 / 6554 → 99.86%）→ 确认是**扫描污染**而不是别的原因。
    2. 立刻**把报表挪到从库**（本机 3308，`super_read_only=1`）。这是**最有效的一条**——从库有自己的 Buffer Pool，污染不落到主库。
    3. 紧急时 `KILL` 掉正在跑的报表语句（用 `information_schema.PROCESSLIST` 找 `ID`），别等它跑完。
    4. 临时给报表加 `LIMIT` / 分批 + 强制走索引。
  - **根治**：
    5. 报表改写成**只读副本 + Keyset/分批**（本机实测 Keyset 分页 **3.08ms** vs 深度分页 **186ms**）。
    6. 报表用**覆盖索引**：`SELECT city, age FROM users WHERE age=30` 本机实测能走 **skip scan，6.6ms**；`SELECT *` 则退化成全表扫描（O-18）。
    7. **避免全表扫描落 Buffer Pool**：`innodb_old_blocks_pct=37` + `innodb_old_blocks_time=1000` 的 midpoint LRU 只部分缓解；根治靠"别扫"。
    8. 给报表 SQL **单独的低优先级资源**（独立连接 + `MAX_EXECUTION_TIME` 提示）。
  - **验证**：
    9. 改完在从库跑一遍，比较 `Innodb_buffer_pool_reads` 增量；主库命中率恢复到 99%+ 即达标。
    10. 观察 `sys.innodb_buffer_stats_by_table`（本机存在）看哪张表在占 Buffer Pool。
- **追问**：
  1. 如果报表**不能**挪到从库（比如从库延迟太大），还有什么办法降低对主库的影响？
  2. **从库跑报表，从库的 Buffer Pool 也会被污染 —— 谁来承担这个成本？**
  3. 命中率掉到 91% 期间，业务侧的 P99 会怎么变化？和命中率是线性关系吗？
  4. 如果报表同时跑了 10 个并发查询，污染程度是线性叠加还是更糟？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read%'; SELECT * FROM sys.innodb_buffer_stats_by_table LIMIT 5; SHOW VARIABLES LIKE 'innodb_old_blocks%';"
  ```

### S-03. 库存只有 1 件，2 万请求同时抢购。线上出现超卖和大量 1213 死锁。表结构：`stock(id, name, quantity)`，`id` 是主键。

- **难度**：★★★★★　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. 先分清两个问题：**超卖**是业务正确性（条件更新没写对），**1213** 是并发控制（加锁方式不对）。**先止血超卖，再治死锁**。
    2. 超卖止血：条件更新必须带库存条件 —— `UPDATE stock SET quantity = quantity - 1 WHERE id = ? AND quantity > 0;` **看 `affected_rows`**（=0 就是没抢到）。绝不能"先查库存再更新"。
    3. 死锁止血：给抢库存的语句加 `NOWAIT` / 缩短 `innodb_lock_wait_timeout` → 快速失败返回"手慢了"，**不要让 2 万请求排队**。
    4. 应用层加**限流 + 排队**，把 2 万并发压到几十。
  - **根治**：
    5. 把"抢库存"从数据库挪出去：Redis 预扣减 + 异步落库（Lua 原子脚本），或者消息队列串行化消费。**数据库只做最终一致的对账**，不扛抢购峰值。
    6. 如果必须在 DB 里做：用**单行原子 UPDATE**（一条 SQL 完成判断+扣减），避免"SELECT FOR UPDATE 再 UPDATE"这种多语句模式引入的间隙锁与死锁面。
    7. 事务要**极短**：只包含那条 UPDATE，**不要**在同一事务里查商品详情、调支付、发消息。
    8. 死锁日志读 `SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK`，看两个事务各自的 `HOLDS LOCK(S)` / `WAITING FOR LOCK(S)`，判断是不是"两条不同 SQL 以不同顺序锁两行"（见 L-08、L-09）。
  - **验证**：
    9. 压测：并发 2 万，断言"成功数 ≤ 库存数"、库存最终 ≥ 0；观察 `1213` 与 `1205` 的 `SUM_ERROR_RAISED` 增速。
    10. 观察 `Innodb_row_lock_waits` 与 `sys.innodb_lock_waits`。
- **追问**：
  1. 为什么"先 `SELECT quantity ... FOR UPDATE` 再 `UPDATE`"会比"一条条件 UPDATE"更容易死锁？
  2. **如果把库存拆成 100 个分片（Redis 段库存），超卖风险会转移到哪里？**
  3. 用 `NOWAIT` 之后，大量请求会收到"库存不足"——**这和真正的"没抢到"在业务上能区分吗**？怎么改文案与埋点？
  4. 如果死锁发生在**同一行**上（不是两行交叉），可能吗？什么机制会保护它？
> ⚠️ 本题未在本机实跑，数值型预期请以你自己环境为准。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT * FROM stock; SHOW CREATE TABLE stock; EXPLAIN SELECT * FROM stock WHERE id=1 FOR UPDATE; EXPLAIN UPDATE stock SET quantity = quantity - 1 WHERE id = 1 AND quantity > 0; SELECT ERROR_NUMBER, SUM_ERROR_RAISED FROM performance_schema.events_errors_summary_global_by_error WHERE ERROR_NUMBER IN (1205,1213);"
  ```
  > 【需写操作，本环境未实跑】完整死锁复现见 `labs/mysql/lab03-locks-deadlock/queries.sql`。

### S-04. 用户下单后立刻跳到订单详情页，读到的是"待支付"，但实际已经支付了。读写分离，主库已提交，从库延迟 0.3 秒。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. 先确认是**复制延迟**还是**读到旧快照**：从库上 `SHOW REPLICA STATUS` 看 `Replica_IO_Running` / `Replica_SQL_Running` / `Seconds_Behind_Source`（本机实测均为 `Yes` / `0` / `Waiting for source to send event`）。
    2. **写后读同一主库**（"写后读路由回主库"）：下单后短时间内（比如 2 秒）该用户的查询走主库。**最简单、最有效**。
    3. 或者带**位点读**：客户端记住主库返回的 GTID / binlog 位点，从库 `WAIT_FOR_EXECUTED_GTID_SET` 等到位再读（精度最高，代价是增加延迟）。
  - **根治**：
    4. 业务上**接受最终一致**：订单详情页对"支付状态"用**轮询 + 状态机**（前端在 `WAITING → PAID` 时轮询几秒），而不是假设一次读就是最新的。
    5. **不要用"读己之写"的方式绕过**：从库上的快照读仍然是**从库自己的 read view**，它不会因为你刚在主库写过就变新 —— 这正是 MVCC 的正常行为（见 V-02、V-14）。
    6. 关键场景（支付回调、库存扣减）**根本不要走从库**。
  - **验证**：
    7. 复现：主库提交 → 立刻从从库读，观察差异窗口；改完路由规则后同一脚本不再复现。
    8. 观察 `Seconds_Behind_Source` 与 `sys.schema_table_statistics` 的复制延迟指标。
- **追问**：
  1. 为什么"从库延迟 0.3 秒"这个数字看起来很小，但用户感知到的却是"订单状态错了"？
  2. **如果延迟不是 0.3 秒而是 30 秒（大事务回放），哪些方案会失效？**
  3. 用 GTID 位点读从库，会带来什么新的问题（延迟被放大）？
  4. **"读己之写"在主库上一定成立吗？RR 下快照读能读到自己在同一事务里写的值吗？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab -e "SHOW REPLICA STATUS\G" | Select-String -Pattern 'Replica_IO_State|Replica_IO_Running|Replica_SQL_Running|Seconds_Behind_Source'
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab --table -e "SELECT @@super_read_only, @@read_only; SELECT COUNT(*) AS users_cnt FROM users;"
  ```

### S-05. 商品详情在 Redis 里缓存了 24 小时。运营改了价格后，DB 里是新的，Redis 里还是旧的；并且某个热门商品缓存过期瞬间，2 万请求同时打到 DB。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. **数据不一致**：改价格时**先更新 DB、再删缓存**（Cache-Aside 的标准顺序），或改用**"更新 DB + 写 binlog → 订阅 binlog 事件 → 删/更新缓存"**（订阅式失效，避免"DB 成功但删缓存失败"）。**顺序反了（先删缓存再改 DB）会有更糟的窗口**：并发读会把旧值写回缓存。
    2. **缓存击穿**：① 用**互斥重建**（singleflight，只让一个请求回源）；② **逻辑过期**（缓存值里带过期时间，逻辑上过期但物理上不删，由一个线程异步重建）；③ **热点 key 永不过期 + 后台刷新**；④ **请求合并**。
    3. 紧急时给热点 key **手动续期 / 预热**，避免"过期瞬间"这个时间窗。
  - **根治**：
    4. **缓存 TTL 不是唯一的一致性手段** —— 加上**版本号 / 版本字段校验**（DB 更新时 `version+1`，缓存里带上版本，读时比对）。
    5. **给缓存加"降级兜底"**：DB 压力大时返回**旧缓存 + 标记"可能过期"**，而不是让请求全部穿透。
    6. 回源查询本身要**走索引 + 覆盖索引**（本机 `products` 的 `idx_category_price`），并且**限制单次回源数量**（加 `LIMIT`、加 `MAX_EXECUTION_TIME`）。
  - **验证**：
    7. 一致性：改价后轮询 Redis 与 DB，比对 `updated_at` / `version`；跑一段"改价 + 读缓存"的并发脚本，确认不再出现旧值回写。
    8. 击穿：压测"缓存过期瞬间 2 万并发"，观察 DB 的 QPS 尖峰是否被削平、连接池是否被打满。
- **追问**：
  1. "先删缓存再改 DB"比"先改 DB 再删缓存"**多出**了什么风险窗口？为什么它更糟？
  2. **如果用"订阅 binlog 删缓存"，binlog 消费延迟会带来什么问题？和方案 1 比谁更强？**
  3. 逻辑过期（不真删、后台刷新）会不会返回脏数据？业务能接受吗？
  4. **如果 DB 已经有 1205 了，缓存击穿的修复还来得及吗？先做哪一个？**
- **验证**：
  ```bash
  & 'E:\Redis\Redis-7.4.2-Windows-x64-msys2-with-Service\redis-cli.exe' -h 127.0.0.1 -p 6380 PING
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SHOW CREATE TABLE products; EXPLAIN SELECT * FROM products WHERE category='数码' ORDER BY price; SELECT id, name, price, updated_at FROM products LIMIT 3;"
  ```

### S-06. 每天凌晨的对账任务跑 4 小时，第二天上午发现 undo 表空间涨了 60GB，所有查询都慢了 3 倍，`SHOW ENGINE INNODB STATUS` 里 `History list length` 是 58000。

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  - **止血**：
    1. 先看 `information_schema.INNODB_TRX` 找出**还在跑的长事务**（本机实测该表有 `trx_started`、`trx_rows_modified`、`trx_weight`、`trx_mysql_thread_id`、`trx_isolation_level` 列），`trx_started` 超过 1 小时的全部列为嫌疑。
    2. 看 `SHOW ENGINE INNODB STATUS` 的 **`History list length`**（本机实测当前为 **0**）和 **`Trx id counter`**（本机实测 **5697**）—— history length 是"还挂在历史链上、不能被 purge 的 undo 版本数"。
    3. **掐掉长事务**（`KILL` 对应连接，或让应用回滚），purge 会立刻追上来。
    4. 临时把对账挪到从库跑。
  - **根治**：
    5. **对账必须分批提交**：每 1 万行一个事务（`START TRANSACTION` → 查一批 → `COMMIT`），而不是"一个大事务跑 4 小时"。**RC 或 RR 都行，但一定要分批**。
    6. **对账用只读事务 + 从库**：`START TRANSACTION READ ONLY`（本机实测 `@@transaction_read_only=OFF` 是默认值）→ 不分配事务 ID、不写 undo、**不阻塞主库 purge**。
    7. **关键机制**：RC 的 read view 生命周期只有一条语句 → **purge 条件更容易满足**。长事务在 RC 下对 undo 的拖累也小得多（但仍有最早的 view 卡着）。
    8. 不要靠调大 `innodb_max_undo_log_size`（本机实测 1GB）来"装下" —— 那是**内部强制 purge 的触发阈值**，不是"可以一直涨到 1GB 再报错"。调 `innodb_purge_threads`（本机实测 **1**）是缓解，不是根治。
  - **验证**：
    9. 改完再跑一次对账，观察 `History list length` 是否在跑完后**快速回落到接近 0**（本机空闲时实测为 0），以及 undo 表空间是否停止增长（`information_schema.INNODB_TABLESPACES` 里 `innodb_undo_001` / `innodb_undo_002`，本机实测 `ROW_FORMAT=Undo`）。
    10. 对比查询 P99 是否回到基线。
- **追问**：
  1. **为什么"一个 4 小时的大事务"比"100 个 2 分钟的事务"对 undo 的伤害大得多？**
  2. History list length 是 **58000**，它代表"多少条 undo"还是"多少字节"？和 undo 表空间膨胀怎么换算？
  3. **如果对账必须"看到一个一致的时点"（跨 4 小时），还能分批提交吗？怎么保证分批之间数据一致？**
  4. 把 `innodb_purge_threads` 从 1 调到 4，**能根治这个问题吗**？不能的话还差哪一环？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'History list length|Trx id counter'
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT trx_id, trx_started, trx_rows_modified, trx_weight, trx_mysql_thread_id FROM information_schema.INNODB_TRX; SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len'; SELECT NAME, SPACE, ROW_FORMAT FROM information_schema.INNODB_TABLESPACES WHERE NAME LIKE '%undo%';"
  ```

### S-07. 运维要在 100 万行的 `orders` 上加一个索引。执行 `ALTER TABLE orders ADD INDEX idx_x(amount)` 后，订单列表页全部超时，但 `orders` 表并没有被写入锁住。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. **先确认是 MDL 而不是行锁**：`performance_schema.metadata_locks`（本机实测列：`OBJECT_TYPE / OBJECT_SCHEMA / OBJECT_NAME / LOCK_TYPE / LOCK_DURATION / LOCK_STATUS / SOURCE / OWNER_THREAD_ID`）里 `orders` 上会有 `LOCK_TYPE=EXCLUSIVE` 的等待者；`sys.schema_table_lock_waits` 直接给出阻塞关系。
    2. **元凶通常是"长事务持有 SHARED MDL"**：本机实测跑批期间 `dblab.orders` 上就挂着 `LOCK_TYPE=SHARED_WRITE, LOCK_DURATION=TRANSACTION, LOCK_STATUS=GRANTED` 的 MDL。DDL 要 EXCLUSIVE MDL → 排队 → **后面所有普通 SELECT 也要排队等 MDL** → 整张表"假死"。
    3. 紧急：`KILL` 掉持锁的长事务，或者 `KILL` 掉 DDL（DDL 是原子 DDL，kill 后回滚）。
  - **根治**：
    4. **大表 DDL 走在线方案**：`gh-ost`（基于 binlog）或 `pt-osc`（基于触发器）；本机 `orders` 100 万行、约 180MB 表空间，**先在同规模副本上演练**。
    5. **原生 DDL 先试 `ALGORITHM=INPLACE, LOCK=NONE`** —— 但 `LOCK=NONE` **仍然会在开始和结束时短暂持有 EXCLUSIVE MDL**，期间该表访问仍会排队。
    6. **`ALGORITHM=INSTANT`** 只对"加列"有效，**加索引不行**（要重建索引）。
    7. **纪律**：DDL 窗口 = 低峰 + 提前通知 + **设 `lock_wait_timeout`（本机实测 31536000 秒 = 365 天！）** —— 默认值下 DDL 会**无限期等待**，这是最大的隐患；生产上应把它降到几十秒，让 DDL **快速失败**而不是把全表拖死。
  - **验证**：
    8. DDL 期间观察 `metadata_locks` 的等待链；DDL 完成后对比 `SHOW INDEX FROM orders` 与 `EXPLAIN` 计划。
    9. 用 `sys.schema_table_lock_waits` 确认阻塞清零。
- **追问**：
  1. **为什么 `LOCK=NONE` 还会把表拖死？**（提示：MDL）
  2. 如果把 `lock_wait_timeout` 从 365 天改成 60 秒，DDL 失败之后**表结构会处于什么状态**？原子 DDL 保证什么？
  3. `pt-osc`（触发器）和 `gh-ost`（binlog）在**本机有从库**的情况下，各自会额外给从库带来什么压力？
  4. **怎么在 DDL 前预判"这张表上现在有没有长事务"？** 给出具体 SQL。
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT OBJECT_TYPE, OBJECT_SCHEMA, OBJECT_NAME, LOCK_TYPE, LOCK_DURATION, LOCK_STATUS, SOURCE, OWNER_THREAD_ID FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA='dblab' ORDER BY OBJECT_NAME; SELECT * FROM sys.schema_table_lock_waits; SHOW VARIABLES LIKE 'lock_wait_timeout'; SELECT trx_id, trx_started, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX;"
  ```

### S-08. 运营后台的订单列表页，翻到第 500 页时需要 8 秒，用户投诉"越翻越慢"。`orders` 100 万行，每页 20 条，排序 `created_at DESC`。

- **难度**：★★★★☆　**频率**：高频
- **参考答案要点**：
  - **止血**：
    1. `EXPLAIN` 确认：`SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 9980,20` → 实测 `type=ref`、`key=idx_status_created`、`key_len=1`、`rows=440894`、**`Backward index scan`**（索引提供了倒序，**没有 filesort** —— 说明排序不是瓶颈，**丢弃的 9980 行才是**）。
    2. `EXPLAIN ANALYZE` 拿真实代价：本机实测 `LIMIT 100000,20` → `actual time=186..186`，树里 `Index lookup ... (actual time=8.8..184 rows=100020 loops=1)` → **100020 次索引读 + 100020 次回表**。
    3. **先上延迟关联**：实测 `actual time=21.4..21.5`（**8.7 倍**），内层 `Covering index lookup ... rows=100020`（0 回表），外层 `Single-row index lookup on o using PRIMARY ... loops=20`（只 20 次回表）。
    4. **产品侧兜底**：限制最多翻到第 100 页（**往往最有效**）。
  - **根治**：
    5. **Keyset / 游标分页**：实测 `actual time=3.08..3.08`，只扫 **11131** 个索引条目。**代价是只能顺序翻页**。
    6. **组合方案**：默认走 Keyset；需要跳页时用"延迟关联 + 页码上限"；或者提供"按时间/按订单号定位"的锚点入口。
    7. **缓存**：订单列表是**可缓存**的 —— 短 TTL 缓存前 N 页（Redis 已在环境里）。但要处理"缓存与数据一致性"，且**不能拿缓存掩盖深分页问题**。
    8. **归档**：`orders` 100 万行且 `created_at` 跨 180 天，历史数据可以按时间分区/归档，把热表做小。
  - **验证**：
    9. 用 `EXPLAIN ANALYZE` 对比三条（原始 / 延迟关联 / Keyset）的 `actual time`：**186ms / 21.4ms / 3.08ms**。
    10. 压测第 500 页与第 1 页的 P99，看差距是否收敛到常数级。
- **追问**：
  1. **为什么 `Backward index scan` 说明"排序不是瓶颈"？**（提示：filesort 才是排序的标志）
  2. 延迟关联**牺牲了什么**（首字节时间）？对分页接口为什么可以接受？
  3. **如果产品坚持"能跳到任意页"，最坏情况下能做到多少？（第 500 页 = offset 9980）**
  4. Keyset 分页时，前端要拿到"上一页的游标"——**这个游标由谁生成、怎么保证不被篡改？**
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT o.* FROM orders o JOIN (SELECT id FROM orders WHERE status=0 ORDER BY created_at DESC LIMIT 100000,20) t ON o.id=t.id;"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "EXPLAIN ANALYZE SELECT * FROM orders WHERE status=0 AND (created_at,id) < ('2026-12-01 00:00:00',999999) ORDER BY created_at DESC, id DESC LIMIT 20;"
  ```

### S-09. 客服反馈"某个大 V 用户的订单页打不开"，其他用户正常。定位发现 `orders` 里 `user_id=1` 有 10000 行，是热点用户。

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  - **止血**：
    1. 定位：`EXPLAIN SELECT * FROM orders WHERE user_id=1 ORDER BY created_at DESC LIMIT 20` → 实测 `type=ref`、`key=idx_user_created`、`key_len=8`、**`rows=21432`**（估算）、`Backward index scan`。计划没问题，**问题在行数**。
    2. **实测锁放大**：`SELECT id FROM orders WHERE user_id=1 FOR UPDATE` → **`idx_user_created` 上 10025 条 next-key 锁 + 1 条 `X,GAP` + `PRIMARY` 上 10000 条 `X,REC_NOT_GAP`**（合计 20026 条锁）。**这与 `SHOW ENGINE INNODB STATUS` 里那条 `---TRANSACTION 5694, ACTIVE 146 sec / 3550 lock struct(s) / 20026 row lock(s)` 是同一类现场**。
    3. **缓解**：把该用户的读**降级为快照读**（不加锁）；用**缓存**（该用户的订单列表是热点页）承接读；给该用户的写**单独排队**。
  - **根治**：
    4. **拆热点**：把"用户订单列表"从 `orders` 主表改为**按用户维度的汇总表 / 单独的列表表**（写入时维护），读列表不再扫主表。
    5. **分页**：用 Keyset（实测 **3.08ms**）而不是 offset。
    6. **数据倾斜的通用解法**：`user_id` 是分片键时，大 V 会落到**单个分片** → **单分片热点**。解法：热点用户单独分片 / 复制因子 / 双写多读。
    7. **统计信息**：本机 `orders WHERE user_id=1` 估算 **21432** vs 实际 **10000**（**高估 2.14 倍**）—— **倾斜让采样统计系统性偏掉**，优化器会低估索引价值。建**直方图**或对热点值做特殊处理。
  - **验证**：
    8. 对比大 V 用户与普通用户的 `EXPLAIN ANALYZE` 的 `actual time` 与 `rows`；改后大 V 的 P99 应与普通用户同一量级。
    9. 观察 `data_locks` 里该表锁的条数是否从 20026 降下来。
- **追问**：
  1. **为什么 `EXPLAIN` 估算 21432 而实际只有 10000？**（采样 + 倾斜）如果估算偏**小**会怎样？
  2. 如果大 V 的订单是 100 万行（而不是 1 万行），本机这套索引还撑得住吗？
  3. **热点用户 + 热点商品同时出现（双热点）时，库存扣减会先死锁还是先超时？**
  4. 用 `EXPLAIN ANALYZE` 时 `actual rows=10000` 和 `rows=21432` 的差距，**会不会反过来影响优化器的下一次选择**？（不会——但要知道为什么）
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT user_id, COUNT(*) AS cnt FROM orders WHERE user_id <= 3 GROUP BY user_id; EXPLAIN SELECT * FROM orders WHERE user_id=1 ORDER BY created_at DESC LIMIT 20; EXPLAIN ANALYZE SELECT * FROM orders WHERE user_id=1 ORDER BY created_at DESC LIMIT 20; SHOW INDEX FROM orders;"
  ```

### S-10. 客服要"导出 10 分钟前那个时刻的订单数据"，导出脚本跑了 2 小时还没结束，期间线上写入全部变慢。

- **难度**：★★★★☆　**频率**：中频
- **参考答案要点**：
  - **止血**：
    1. 识别这是**长只读事务**在**阻塞 purge**（而不是在阻塞行锁 —— 快照读不加锁）。看 `SHOW ENGINE INNODB STATUS` 的 `History list length`（本机实测空闲时为 **0**）与 `information_schema.INNODB_TRX` 的长事务。
    2. **杀导出进程**（`KILL` 连接），purge 立刻追上来。
    3. 导出**改到从库**（本机 3308，`super_read_only=1`）—— 从库上做快照导出，不影响主库写入。
  - **根治**：
    4. **用 `START TRANSACTION WITH CONSISTENT SNAPSHOT`**（本机实测语法可用）导出：在**事务开始那一刻**就固定 read view，保证导出数据内部一致（见 V-02、V-14）。
    5. **但必须分批 + 提交**：导出可以分批读，但**一致性视图要靠"别提前结束事务"来维持**——所以要么"一个长事务 + 从库"，要么"接受跨批次的时间点差异"。
    6. **更好的方案**：从**物理备份 / binlog** 恢复出一个临时实例，在那里导出 → 主库零影响。
    7. **临时表空间 / 磁盘**：导出中间结果会落临时表，本机实测 `Created_tmp_tables=42`、`Created_tmp_disk_tables=0` —— `Created_tmp_disk_tables` 上涨就是磁盘风险信号。
  - **验证**：
    8. 导出跑完后看 `History list length` 是否回落到 0；主库写入 P99 恢复。
    9. 对比导出结果与线上某个基准时点的行数，确认一致性（本机 `orders` 真实 1000000 行）。
- **追问**：
  1. **为什么"只读"的长事务也会伤害线上写入？**（提示：purge、Buffer Pool、replication）
  2. `WITH CONSISTENT SNAPSHOT` 在 **RC 下有效吗**？如果无效，这个需求还能怎么满足？
  3. **如果导出必须包含"10 分钟前"这个精确时点，而从库延迟只有 0.3 秒，从库能给出那个时点的数据吗？**
  4. 导出期间主库写入变慢，除了"purge 被卡"和"Buffer Pool 被挤"，还有第三个原因吗？
- **验证**：
  ```bash
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab -e "SHOW ENGINE INNODB STATUS\G" | Select-String -Pattern 'History list length|Trx id counter'
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab --table -e "SELECT COUNT(*) AS orders_cnt FROM orders; SHOW GLOBAL STATUS LIKE 'Created_tmp%'; SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len';"
  & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab --table -e "SELECT @@super_read_only; SELECT COUNT(*) AS orders_cnt FROM orders;"
  ```

---

## 五、限时模考卷（3 套，每套 20 分钟 / 8 题）

> **规则**：闭卷、20 分钟、8 题（锁 2 + MVCC 2 + 优化 3 + 场景 1）。**只写要点，不查库**（场景题可以查 `information_schema` 但不许查 `notes/`）。
> 每题 10 分，满分 80 分。**≥60 分算通过**。答案在第八节「模考答案」。

### 模考卷 A（第 1 套）

1. （锁）本机 `stock` 表（`id` 为主键，有 id=1/2/3 三行）在 RR 下执行 `SELECT id FROM stock WHERE id BETWEEN 1 AND 2 FOR UPDATE`。另开一个会话查 `performance_schema.data_locks`，会看到几条锁？`LOCK_MODE` 分别是什么？其中 `LOCK_DATA='supremum pseudo-record'` 的那条代表什么？
2. （锁）把上一题的隔离级别改成 RC 再跑一次，锁的**条数**和 **`LOCK_MODE`** 分别怎么变？为什么 RC 能这么"轻"？付出的语义代价是什么？
3. （MVCC）RR 事务里先 `SELECT ... FOR UPDATE` 再做一次普通 `SELECT`，`SHOW ENGINE INNODB STATUS` 里这个事务会显示几行 `read views open inside InnoDB`？如果事务从头到尾只做 `FOR UPDATE`、不做普通 `SELECT` 呢？这两行数字分别证明了什么？
4. （MVCC）`Trx read view will not see trx with id >= 5701, sees < 5701` 这一行里的 `5701` 是哪个 read view 字段？它为什么是"下一个将要分配的事务 ID"而不是"当前最大事务 ID"？
5. （优化）`SELECT city, age FROM users WHERE age = 30` 和 `SELECT * FROM users WHERE age = 30` 在本机 9.2 上的计划**完全不同**。分别说出 `type`、`key`、`Extra`，并解释**同一个条件**为什么计划不一样。
6. （优化）`SELECT * FROM orders WHERE status = 0 ORDER BY created_at DESC LIMIT 100000, 20` 在本机的 `EXPLAIN ANALYZE` 下 `actual time` 是多少？改成延迟关联后又是多少？再改成 Keyset 分页呢？三个数字分别是多少？
7. （优化）`SELECT * FROM users WHERE city = 0` 和 `SELECT city, age FROM users WHERE city = 0` 的 `type` 分别是 `ALL` 和 `index`。解释为什么"隐式类型转换"在覆盖索引下反而更快。
8. （场景）客服反馈"商品详情页偶尔显示旧价格"，Redis 缓存了 24 小时，DB 已更新。请按 **指标 → 定位 → 根因 → 止血 → 根治 → 验证** 六步作答。

### 模考卷 B（第 2 套）

1. （锁）`performance_schema.data_locks` 是**全局**的还是**本会话**的？本机实测同时有另一个会话在 `users` 上持锁时，直接 `SELECT * FROM data_locks` 会有什么风险？两个必须加的过滤条件是什么？
2. （锁）`lock_wait_timeout` 本机实测值是多少？`innodb_lock_wait_timeout` 呢？两个超时分别管哪一类等待？**为什么"一个 DDL 卡住能拖死整张表"这件事，行锁超时管不到？**
3. （MVCC）`information_schema.INNODB_TRX` 在 9.2 上**有没有** `trx_rseg_history_len` 列？`history list length` 的三个正确取数方式是什么？
4. （MVCC）同一个 RR 事务里，`SELECT balance FROM account WHERE id=1` 返回 1000，`SELECT balance FROM account WHERE id=1 FOR UPDATE` 返回 1500，第三次普通 `SELECT` 又返回 1000。给出这个现象的原因，并写出**最省事的修法**（一条 SQL）。
5. （优化）`EXPLAIN` 的 `key_len` 在本机 `users.city`（VARCHAR(32) utf8mb4）上是多少？`users.city + users.age` 呢？`users.email`（VARCHAR(128) utf8mb4）呢？写出你的计算过程。
6. （优化）本机 `optimizer_switch` 里 `hash_join=on`。`SELECT * FROM employee e JOIN dept d ON e.name = d.name` 的 `Extra` 文案是什么？9.2 和老面经（8.0）的文案差在哪？
7. （优化）`COUNT(*)` 和 `COUNT(status)` 在 `users` 上分别是什么 `type` 和 `key`？为什么"更差的 `type`"反而可能更快？
8. （场景）线上 `orders` 100 万行，要加一个索引，执行 DDL 后订单列表页全部超时，但"没看到写锁"。按 **指标 → 定位 → 根因 → 止血 → 根治 → 验证** 六步作答，并指出 `lock_wait_timeout` 默认值为什么是隐患。

### 模考卷 C（第 3 套）

1. （锁）`SELECT id FROM products WHERE category = '数码' FOR UPDATE`（`idx_category_price` 非唯一索引）在 `data_locks` 里会产生**几类**锁、**多少条**？其中那 1 条 `X,GAP` 锁在哪里、挡的是谁？
2. （锁）`innodb_rollback_on_timeout` 本机是 ON 还是 OFF？OFF 和 ON 时，1205 的**回滚粒度**分别是什么？应用层的重试策略要不要跟着改？
3. （MVCC）RC 和 RR 的 read view **创建时机**分别是什么？本机怎么用一条只读命令区分？（给出观察方法）
4. （MVCC）MySQL 的 RR 到底解决没解决幻读？分别说明"快照读的幻读"和"当前读的幻读"分别靠什么机制处理，RC 下结论有什么变化？
5. （优化）`EXPLAIN` 里 `possible_keys` 有值但 `key=NULL`，和 `possible_keys=NULL`，分别属于哪一类"索引失效"？本机 `SELECT * FROM users WHERE city LIKE '北%'` 属于哪一类？为什么 `city LIKE '北%' AND age=30` 就用上了？
6. （优化）`SELECT * FROM orders o JOIN users u ON o.user_id = u.id WHERE o.status = 0` 的计划里，`o` 的 `rows` 是多少？这个计划的问题在哪？改法有几种？
7. （优化）`SELECT * FROM users WHERE age+1 = 30` 的 `possible_keys` 是什么？**给 `age` 单独建索引能救吗**？为什么？用 `optimizer_trace` 怎么证明你的结论？
8. （场景）每天凌晨的对账任务跑 4 小时，第二天 undo 涨了 60GB、`History list length = 58000`、查询慢 3 倍。按 **指标 → 定位 → 根因 → 止血 → 根治 → 验证** 六步作答，并指出**为什么调大 `innodb_max_undo_log_size` 是治标不治本**。

---

## 六、错题位

> 用法：错的题记下"我错在哪"（**不是**抄答案），写下**正确的因果链**（自己的话），然后按 **1 天 / 3 天 / 7 天 / 21 天** 四次重做。
> 第 1 次重做（1 天后）：**只看题干**，口述；第 2 次（3 天）：口述 + 写要点；第 3 次（7 天）：口述 + 上机跑验证；第 4 次（21 天）：闭卷模拟题。

| 题号 | 我错在哪 | 正确因果链 | 重做日期(1天/3天/7天/21天) | 是否通过 |
|---|---|---|---|---|
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |
|  |  |  |  |  |

---

## 七、自测覆盖表

> 用法：做完题在这里打勾（`○` 未做 / `△` 做错 / `●` 做对）。**`△` 密集的知识点标签就是下一轮复习的靶子**。

| 知识点标签 | 对应题号 | ○ | △ | ● |
|---|---|---|---|---|
| 锁层次与兼容性矩阵 | L-01 | ○ | △ | ● |
| Record / Gap / Next-Key / Insert Intention 冲突 | L-02、L-03、L-04 | ○ | △ | ● |
| 唯一索引 vs 非唯一索引 vs 二级索引的锁范围 | L-03、L-05、L-06 | ○ | △ | ● |
| RC vs RR 的间隙锁差异 | L-07、V-07 | ○ | △ | ● |
| 死锁四要素、检测、解法 | L-08、L-09 | ○ | △ | ● |
| 1205 / 1213 / 超时参数 / NOWAIT / SKIP LOCKED | L-09、L-10、L-11 | ○ | △ | ● |
| 行锁"表级化"与全表加锁 | L-18 | ○ | △ | ● |
| metadata_lock vs data_locks | L-12、S-07 | ○ | △ | ● |
| 外键检查与级联锁 | L-13 | ○ | △ | ● |
| FOR UPDATE vs FOR SHARE | L-14 | ○ | △ | ● |
| 乐观锁 vs 悲观锁 | L-15、S-03 | ○ | △ | ● |
| 死锁日志与锁等待排查 | L-16、L-20 | ○ | △ | ● |
| 自增锁与并发插入 | L-17 | ○ | △ | ● |
| 锁队列、trx_weight | L-19 | ○ | △ | ● |
| 四种隔离级别与作用域 | V-01、V-16 | ○ | △ | ● |
| Read View 四字段与判定流程 | V-02 | ○ | △ | ● |
| 快照读 / 当前读 / 半一致读 | V-03、V-17 | ○ | △ | ● |
| RC vs RR 的 read view 创建时机 | V-04、V-06 | ○ | △ | ● |
| undo 版本链与 purge 回收条件 | V-05、V-08 | ○ | △ | ● |
| 长事务 / undo 膨胀 / history list length | V-09、S-06、S-10 | ○ | △ | ● |
| MVCC 与锁的交互 | V-10 | ○ | △ | ● |
| binlog / undo / redo 分工 | V-11 | ○ | △ | ● |
| SAVEPOINT 与子事务 | V-12 | ○ | △ | ● |
| 只读事务优化 | V-13、S-10 | ○ | △ | ● |
| 只读副本 / 分库分表下的 MVCC | V-14、S-04 | ○ | △ | ● |
| 事务 ID 分配与重用 | V-15 | ○ | △ | ● |
| EXPLAIN 字段判读 / type 阶梯 / key_len | O-01、O-02、O-03 | ○ | △ | ● |
| rows 估算 vs 实际 / filtered | O-04、O-05 | ○ | △ | ● |
| Extra 文案逐条 | O-06 | ○ | △ | ● |
| EXPLAIN ANALYZE 执行树 | O-07 | ○ | △ | ● |
| 索引失效完整清单（真失效 vs 成本放弃） | O-08、O-11、O-12 | ○ | △ | ● |
| 隐式类型转换 | O-09 | ○ | △ | ● |
| 字符集与 collation | O-10 | ○ | △ | ● |
| ORDER BY / GROUP BY 与索引顺序 | O-13 | ○ | △ | ● |
| 最左前缀与范围列之后的列 | O-14 | ○ | △ | ● |
| 联合索引 / 覆盖索引 | O-15 | ○ | △ | ● |
| ICP 索引条件下推 | O-16 | ○ | △ | ● |
| MRR / BKA | O-17 | ○ | △ | ● |
| skip scan（9.2 实测） | O-18、O-14 | ○ | △ | ● |
| 回表代价与延迟关联 | O-19 | ○ | △ | ● |
| Keyset 分页 vs 深度分页 | O-20、S-08 | ○ | △ | ● |
| COUNT 的三条路径 | O-21 | ○ | △ | ● |
| JOIN 算法（NLJ / BNL / hash join） | O-22 | ○ | △ | ● |
| 半连接策略（FirstMatch / Materialization） | O-23 | ○ | △ | ● |
| 统计信息与直方图 | O-24、S-09 | ○ | △ | ● |
| sys schema 与索引冗余 | O-25 | ○ | △ | ● |
| 慢日志与 performance_schema 排查路径 | O-26 | ○ | △ | ● |
| 组合场景：锁 + MVCC + 优化串联 | S-01 ~ S-10 | ○ | △ | ● |

**本次练习得分率**（答对题数 ÷ 总题数，总题数 = 锁 20 + MVCC 18 + 优化 26 + 场景 10 = **74**）：

| 轮次 | 日期 | 得分率 | 达标(≥80%) | 备注 |
|---|---|---|---|---|
| 第 1 轮 |  |  | □ |  |
| 第 2 轮（+1 天） |  |  | □ |  |
| 第 3 轮（+3 天） |  |  | □ |  |
| 第 4 轮（+7 天） |  |  | □ |  |
| 第 5 轮（+21 天） |  |  | □ |  |

---

## 八、模考答案

> **自评标准**：每题 10 分。**第 2 层追问必须答对**（见本文件开头的及格硬门槛）。
>
> **实测说明**：本节答案中的 `type` / `key` / `key_len` / `rows` / `Extra` / `LOCK_MODE` / `actual time` 等数值**均来自本机 MySQL 9.2.0 实跑**（命令见各题「验证」块）；凡标注 `⚠️` 的题（L-09 / L-13 / V-05 / V-12 / V-17 / O-17 / O-24 / S-03）涉及的行为**未在本机实跑**（需要写操作或本库无对应对象），其数值型预期请以你自己环境为准。

### 模考卷 A 答案

**A-1（锁）**
1. 共 **4 条** RECORD 锁：`LOCK_MODE` 都是 **`X`**（next-key），`LOCK_DATA` 分别是 `1`、`2`、`3`、`supremum pseudo-record`；另有 **1 条** `TABLE IX`。
2. `LOCK_DATA='supremum pseudo-record'` 代表**超出最大键值的那个"无穷间隙"**（`(3, +∞)`）——它是 InnoDB 的哨兵记录，next-key 锁打到它就等于把表尾的间隙也封住了。
3. 送分点：`X`（不是 `X,REC_NOT_GAP`）→ 说明**含间隙**；`BETWEEN` 是范围查询 → 用 next-key；4 条而不是 2 条 → 因为**范围的两端都要封**。
4. 追问扣分点：答成"2 条记录锁 + 2 条间隙锁"——**LOCK_MODE 不是这样表达的**，本机实测 next-key 就是一条 `X`。

**A-2（锁）**
1. RC 下变成 **2 条** `RECORD`，`LOCK_MODE` 是 **`X,REC_NOT_GAP`**（`LOCK_DATA` = `1`、`2`），**没有任何间隙锁**。
2. 因为 RC 不承诺"语句之间结果集不变"，所以不需要 next-key 的"锁间隙"部分。
3. 语义代价：RC 下**当前读也会幻读**（别人能插进区间）；同一事务内两次快照读可能不同值；`START TRANSACTION WITH CONSISTENT SNAPSHOT` 在 RC 下不生效。
4. 追问扣分点：说"RC 锁更少所以更安全"——漏了"当前读不再防幻读"这条代价。

**A-3（MVCC）**
1. 做过普通 `SELECT` 的 RR 事务 → **`1 read views open inside InnoDB`**。
2. 只做 `FOR UPDATE`、不做普通 `SELECT` → **`0 read views open inside InnoDB`**。
3. 证明了两件事：① **RR 的 read view 在第一次快照读时创建，并跟随整个事务**；② **`START TRANSACTION` 本身不创建 read view**。
4. 补充（加分）：这两个数字是在**事务先做过当前读**（`FOR UPDATE`）之后观测的 —— 纯快照读的事务**不会出现在 `SHOW ENGINE INNODB STATUS` 的 TRANSACTIONS 列表里**（它连事务 ID 都不分配）。RC 下这个数是 **0**（语句结束即释放 read view）。

**A-4（MVCC）**
1. `5701` 是 **`max_trx_id`**（"下一个将要分配的事务 ID"）。
2. 事务 ID **先分配后执行**：记"当前最大 ID"无法区分"ID=5700 的事务在快照时已提交"和"刚分配还没跑"。取"下一个"后，所有 `>= max_trx_id` 的事务**必然尚未开始** → 一步判定不可见，不必放进 `m_ids`。
3. 加分点：能说出这一行还隐含了 `sees < 5701`——即"快照时刻已提交的事务 ID 上界"。
4. 追问扣分点：把 `max_trx_id` 和 `min_trx_id` / `m_ids` 搞混。

**A-5（优化）**
1. `SELECT city, age FROM users WHERE age = 30` → `type=range`、`key=idx_city_age`、`key_len=131`、`rows=19911`、`Extra = Using where; Using index for skip scan`；`EXPLAIN ANALYZE` 显示 `Covering index skip scan ... over age = 30 (cost=5077 rows=19911) (actual time=0.591..6.37 rows=4651 loops=1)`。
2. `SELECT * FROM users WHERE age = 30` → **`type=ALL`**、`key=NULL`、`rows=199110`、`filtered=10.00`、`Extra=Using where`。
3. 原因：skip scan 命中 **4651 行**后，`SELECT *` 要**每行回表**（4651 次随机 IO），不如全表顺序扫 199110 行；`SELECT city, age` 是**覆盖索引**，零回表 → skip scan 划算。
4. 加分点：`skip_scan=on`（本机 9.2 `optimizer_switch` 实测 ON）；`city` 基数只有 **7** 是 skip scan 成立的前提。

**A-6（优化）**
1. 原始：`actual time=186..186`（`Index lookup on orders using idx_status_created (status = 0) (reverse) (actual time=8.8..184 rows=100020 loops=1)`）。
2. 延迟关联：`actual time=21.4..21.5`（内层 `Covering index lookup ... rows=100020`，外层 `Single-row index lookup on o using PRIMARY ... loops=20`）。
3. Keyset：`actual time=3.08..3.08`（`Covering index lookup ... rows=11131`）。
4. 差距来源：原始要 **100020 次回表**，延迟关联只有 **20 次**，Keyset 只扫 **11131** 个索引条目。

**A-7（优化）**
1. `WHERE city = 0` 时，MySQL 把**列转成数字**比较 → 索引无法用于定位。
2. 但**覆盖索引查询**（`SELECT city, age`）时，优化器可以**全索引扫描**（`type=index`、`Extra = Using where; Using index`）——索引比整行窄，扫它更便宜。
3. `SELECT *` 需要回表，全索引扫描后每行都要回表 → 不如直接顺序扫聚簇索引 → 优化器选 `type=ALL`。
4. 加分点：反过来 `WHERE age = '30'`（INT 列用字符串查）**不失效**——转换方向是字符串→数字，索引列本身没变。

**A-8（场景）**
1. **指标**：查 `performance_schema.events_errors_summary_global_by_error` 的 `1205` 增速；查慢日志里命中该 SQL 的 `Rows_examined/Rows_sent`；查 `data_locks` 里 `products` / `orders` 的锁条数。
2. **定位**：用 `data_lock_waits` 的 `BLOCKING_*` 找到阻塞源；用 `INNODB_TRX` 看阻塞事务的 `trx_started`、`trx_rows_locked`、`trx_query`；用 `EXPLAIN` 确认回源 SQL 走没走 `idx_category_price`。
3. **根因（两个都要说）**：① **缓存更新顺序错误**——改价时"先删缓存"或"DB 更新成功但删缓存失败"，导致旧值被读回并重新写回缓存；② **缓存击穿**——热点 key 24h TTL 到期瞬间，大量请求同时回源，把 DB 压垮，回源 SQL 若是 `SELECT *` 全表扫描 → 慢 → 连接池耗尽 → 更多 1205。
4. **止血**：改价流程改成 **先更新 DB → 再删缓存**（或订阅 binlog 失效）；热点 key **加互斥重建 / 逻辑过期 / 后台刷新**；回源 SQL 限 `MAX_EXECUTION_TIME`；必要时**手动预热热点 key**。
5. **根治**：缓存值带**版本号**，读时与 DB 版本比对（或写时带版本号）；回源查询改**覆盖索引**（本机 `idx_category_price`）；降级策略——DB 压力大时返回**旧缓存 + 过期标记**而不是穿透。
6. **验证**：改价 + 并发读的脚本跑 N 轮，比对 Redis 值与 DB 值的 `version`/`updated_at`，断言不再出现旧值回写；压测"key 过期瞬间 2 万并发"，观察 DB QPS 尖峰被削平、主库 `1205` 计数归零。

### 模考卷 B 答案

**B-1（锁）**
1. **全局**——返回**当前所有会话**持有的行锁。本机实测就撞上了：另一个会话（thread 94）在 `users` 上持 `PRIMARY RECORD X,REC_NOT_GAP`，第一次查 `data_locks` 看到的根本不是自己的锁。
2. 风险：**误判自己的锁范围 / 误判阻塞关系**，进而得出完全错误的结论。
3. 两个过滤条件：① `OBJECT_NAME='xxx'`（看某张表）；② `ENGINE_TRANSACTION_ID = ?` 或 `THREAD_ID = ?`（看某个事务，更精确）。
4. 补充（加分）：配套用 `INNODB_TRX.trx_mysql_thread_id` 对齐事务与线程；注意 `SHOW ENGINE INNODB STATUS` 里那批 `---TRANSACTION 282799228656792, not started` 是 server 内部只读事务，**不是业务事务**。

**B-2（锁）**
1. `lock_wait_timeout` = **31536000**（秒 = 365 天）；`innodb_lock_wait_timeout` = **10**（秒）。
2. `innodb_lock_wait_timeout` 管**行级锁 / 事务锁**等待（超时 → 1205）；`lock_wait_timeout` 管**元数据锁（MDL）**等待。
3. DDL 拖死全表的原因不是行锁，而是 **MDL 排队**：DDL 要 EXCLUSIVE MDL，长事务持着 SHARED MDL 不放 → 后面连普通 SELECT 都要排队等 MDL → **整表假死**。**行锁超时参数完全管不到 MDL**。
4. 加分点：默认 365 天意味着 DDL 会**无限期等待**而不是快速失败 —— 生产上应主动调小。

**B-3（MVCC）**
1. **没有**。本机 9.2 `DESCRIBE information_schema.INNODB_TRX` 实测列是 `trx_id, trx_state, trx_started, trx_requested_lock_id, trx_wait_started, trx_weight, trx_mysql_thread_id, trx_query, trx_operation_state, trx_tables_in_use, trx_tables_locked, trx_lock_structs, trx_lock_memory_bytes, trx_rows_locked, trx_rows_modified, trx_concurrency_tickets, trx_isolation_level, trx_unique_checks, trx_foreign_key_checks, trx_last_foreign_key_error, trx_adaptive_hash_latched, trx_adaptive_hash_timeout, trx_is_read_only, trx_autocommit_non_locking, trx_schedule_weight` —— **没有 `trx_rseg_history_len`**。
2. 三个正确口径：① `SHOW ENGINE INNODB STATUS` 里的 **`History list length`**（本机实测 **0**）；② `SELECT name, count FROM information_schema.INNODB_METRICS WHERE name='trx_rseg_history_len';`（本机实测 count=0）；③ `performance_schema` 的事务指标 / `sys` 视图。
3. 追问扣分点：直接写 `SELECT trx_rseg_history_len FROM information_schema.INNODB_TRX;`（8.0 早期 / 5.7 的写法）——**在 9.2 上直接报 `ERROR 1054 Unknown column`**。

**B-4（MVCC）**
1. 原因：**快照读 vs 当前读语义不同**。RR 的 read view 是**冻结**的（`Trx read view will not see trx with id >= 5701, sees < 5701`），所以普通 `SELECT` 永远看到快照时刻的 1000；`FOR UPDATE` 是**当前读**，读最新已提交版本 → 1500。
2. 最省事的修法：**把"校验 + 修改"合并成一条原子 SQL**，条件直接进 `WHERE`，由数据库在同一把锁下判定：
   ```sql
   UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
   ```
   然后检查 `affected_rows`（=0 就是余额不足）。
3. 加分点：另一种修法是事务内**统一用当前读**，代价是全程持锁、并发度下降；以及"同事务内两种读给两个答案"是**设计使然**不是 bug。

**B-5（优化）**
1. `users.city`（VARCHAR(32) utf8mb4）→ **130** = **2**（长度前缀）+ 32×4（=128）。
2. `city + age` → **131** = 130 + 1（TINYINT）。
3. `users.email`（VARCHAR(128) utf8mb4）→ **514** = 2 + 128×4（=512）。
4. **⚠️ 纠错点**：常见资料说 VARCHAR 的长度前缀是"1 字节（当最大字节数 ≤255）或 2 字节"，并据此算出 `VARCHAR(32)` = 129。**本机 9.2 实测是 130**，即**前缀一律按 2 字节算**。这一条错了，整张 `key_len` 对照表都会偏 1。

**B-6（优化）**
1. `Extra` = **`Using where; Using join buffer (hash join)`**（被驱动侧 `e` 是 `type=ALL`、`rows=4`、`filtered=25.00`）。
2. 9.2 与老面经的差异：8.0 的 BNL 文案是 **`Using join buffer`**（不带括号说明）；**9.2 明确写成 `Using join buffer (hash join)`**，因为 `optimizer_switch` 里 **`hash_join=on`**（8.0.20+ 引入）。
3. 加分点：`block_nested_loop=on` 仍为真（它是 hash join 的开关底座）；连接列 `e.name` **没有索引**是根因。

**B-7（优化）**
1. `COUNT(*)` → **`type=index`**、`key=idx_created_at`、`key_len=5`、`rows=199110`、`Extra=Using index`。
2. `COUNT(status)` → **`type=ALL`**、`key=NULL`、`rows=199110`。
3. 原因：`COUNT(*)` 只数行数 → 走**最窄的索引**（`idx_created_at` 5 字节 < `PRIMARY` 8 字节）全扫，**不读数据行**；`COUNT(status)` 要读 `status` 的值，而 `status` **不在任何二级索引里** → 只能顺序扫聚簇索引。**`type=index` 那条虽然"看起来更好"，但它还要回表** —— 所以"更差的 type"反而更快。
4. 加分点：`COUNT(DISTINCT city)` 本机实测是 `type=range` + **`Using index for group-by`**（loose index scan，rows=8），**没有** `Using temporary`——这是 9.2 的行为。

**B-8（场景）**
1. **指标**：`performance_schema.metadata_locks`（本机实测列 `OBJECT_TYPE / OBJECT_SCHEMA / OBJECT_NAME / LOCK_TYPE / LOCK_DURATION / LOCK_STATUS / SOURCE / OWNER_THREAD_ID`）里 `orders` 上出现 `EXCLUSIVE` 的**等待者**；`sys.schema_table_lock_waits` 给出阻塞关系。
2. **定位**：`INNODB_TRX` 找出持锁的长事务（本机实测列有 `trx_started`、`trx_query`、`trx_mysql_thread_id`）；`information_schema.PROCESSLIST` 找到 DDL 的 `ID`；注意本机跑批期间 `dblab.orders` 上就挂着 `LOCK_TYPE=SHARED_WRITE, LOCK_DURATION=TRANSACTION` 的 MDL。
3. **根因**：**MDL 排队**，不是行锁。DDL 要 EXCLUSIVE MDL，被长事务的 SHARED MDL 挡住 → DDL 排队 → **后续所有普通 SELECT 也要排队等 MDL** → 整表假死（所以"看不到写锁"）。
4. **止血**：① `KILL` 掉持锁的长事务；② `KILL` 掉 DDL（原子 DDL 会回滚）；③ 把 `lock_wait_timeout` 从 365 天降到几十秒，让 DDL **快速失败**而不是拖死全表。
5. **根治**：大表 DDL 走 **`gh-ost`（binlog 方案）/ `pt-osc`（触发器方案）**，先在同规模副本演练；原生 DDL 先试 `ALGORITHM=INPLACE, LOCK=NONE`（但**它仍会在首尾短暂持有 EXCLUSIVE MDL**）；`ALGORITHM=INSTANT` 只适用于"加列"，**加索引不行**。
6. **验证**：DDL 期间用 `metadata_locks` + `sys.schema_table_lock_waits` 确认阻塞链消失；DDL 完成后比对 `SHOW INDEX FROM orders` 与新的 `EXPLAIN` 计划；业务 P99 恢复。

### 模考卷 C 答案

**C-1（锁）**
1. **3 类**：`TABLE IX`（1 条）、`idx_category_price RECORD X`（**500 条** next-key）、`idx_category_price RECORD X,GAP`（**1 条**）、`PRIMARY RECORD X,REC_NOT_GAP`（**500 条**）。合计 1001 条 RECORD 锁 + 1 条表锁。
2. 那 1 条 `X,GAP` 的 `LOCK_DATA` = **`'服饰', 0x8000000101, 1`** —— 锁在**下一个 category 值（'服饰'）那条记录之前**，即把"数码"这个值后面、到"服饰"之前的那个**纯间隙**封住（因为最后一个匹配记录的**后继间隙**没有 next-key 锁覆盖）。
3. 它挡的是**往这个间隙里插入新记录**（如 `category='服饰'` 的行会落在边界上），**不挡**对已存在记录的更新。
4. 加分点：主键上是 `X,REC_NOT_GAP` 而不是 `X` —— 因为聚簇索引等值定位唯一，不需要再锁间隙。

**C-2（锁）**
1. 本机实测 **`innodb_rollback_on_timeout = OFF`**。
2. **OFF**：超时**只回滚当前语句**，事务本身还活着（还能 `COMMIT` 提交之前的修改）→ 应用层通常"重试这一条"。
3. **ON**：超时**回滚整个事务** → 之前做的工作全部作废 → 应用层必须**整个事务重放**。
4. 所以 ON 时**应用层的重试策略必须跟着改**（"重试一条"会漏掉已提交的部分），而且它**会把 1205 的语义变成接近 1213**。
5. 追问扣分点：说"OFF 就是安全的、ON 就是更安全的"——没意识到 ON 会作废整个事务。

**C-3（MVCC）**
1. **RC**：每条快照读语句创建一次新 read view，语句结束即释放。**RR**：第一次快照读创建一次，整个事务复用。
2. 观察方法：让事务**先做一次当前读**（如 `SELECT ... FOR UPDATE`，这样它会被登记进 InnoDB 事务列表、能被 `SHOW ENGINE INNODB STATUS` 看到），再做一次普通快照读，然后看状态里的 `read views open inside InnoDB`：
   - RR → **1**
   - RC → **0**
   - 只做当前读、没做快照读 → **0**
3. 加分点：纯快照读的事务**连事务 ID 都不分配**，所以**不会出现在 TRANSACTIONS 列表里** —— 这正是"必须先做一次当前读"的原因。

**C-4（MVCC）**
1. **官方口径**：MySQL 文档在 RR 下写"不会出现幻读"，但对照表注明是靠 InnoDB 的 **next-key / gap lock**。
2. **快照读的幻读**：由 **MVCC** 处理 —— read view 冻结，别人插的新行**本事务看不见**（两次 `COUNT(*)` 相同）。是"看不见"，不是"被阻止"。
3. **当前读的幻读**：由 **间隙锁 / next-key lock** 处理 —— 物理上挡住区间内的插入（实测 `stock` 上 `BETWEEN 1 AND 2` 的 `X` next-key + supremum）。
4. **RC 下的变化**：RC 只有记录锁（实测 2 条 `X,REC_NOT_GAP`、零间隙锁）→ **当前读也会幻读**。唯一例外是唯一索引等值未命中时 RC 仍加间隙锁。
5. 对比：PostgreSQL / SQL Server 的 RR 用行版本链 → **幻读依然存在**；MySQL 更强但并发度更低、死锁更多。

**C-5（优化）**
1. `possible_keys` 有值但 `key=NULL` → **成本放弃**（假失效）：索引**能用**，优化器嫌贵。`possible_keys=NULL` → **真失效**：索引**根本用不了**（语法/类型层面）。
2. `SELECT * FROM users WHERE city LIKE '北%'` 属于**成本放弃**：实测 `possible_keys=idx_city_age`、`key=NULL`、`type=ALL`、`rows=199110`、`filtered=11.11` —— 北京 25000 行 = 全表 12.5%，走 range 要 **25000 次回表**，不如全表顺序扫。
3. `city LIKE '北%' AND age=30` → **`type=range`、`key=idx_city_age`、`key_len=131`、`rows=49030`、`Using index condition`** —— 命中行数降下来 → 回表变少 → **成本反转**。
4. 加分点：区分方法就是看 `possible_keys` 有没有值；`LIKE '北%'` **本来就能用索引**（有确定前缀），"不能走"是**成本**问题不是**语法**问题。

**C-6（优化）**
1. `o` 的 `rows` = **440894**（`type=ref`、`key=idx_status_created`、`key_len=1`、`ref=const`）；`u` 是 `type=eq_ref`、`key=PRIMARY`、`rows=1`。
2. 问题：**驱动表一次扫 44 万行**，每行一次主键查找 → 44 万次随机回表。`status=0` 的选择性差（20%）是根因。
3. 改法有三种：① **加更精确的条件 / 换驱动表**（让 `users` 当驱动表、`orders` 当被驱动表走 `idx_user_created`）；② **延迟关联 + Keyset**（见 A-6，实测 3.08ms）；③ **拆成两次查询在应用层拼**；④ 业务上**改统计口径**（比如只看近 7 天 → 用 `created_at` 范围把 `rows` 压下来）。

**C-7（优化）**
1. `possible_keys` = **NULL**（`SELECT id FROM users WHERE age + 1 = 30` 实测：`type=ALL`、`key=NULL`、`rows=199110`、`Extra=Using where`）。
2. **给 `age` 单独建索引也救不了** —— 因为索引存的是 `age` 的**原始值**，而条件是 `age + 1 = 30`；索引查找需要先知道 `age` 的值，但条件里 `age` 被包在表达式里，**无法从 `age + 1 = 30` 反推出 `age` 的候选值** → B+ 树查找无从下手。
3. 正确改法：把条件改写成**索引可直接使用的形式**（`WHERE age = 29`），或者用**函数索引 / 生成列索引**（MySQL 8.0.13+ 的 functional index）。
4. **用 `optimizer_trace` 证明**：`SET SESSION optimizer_trace='enabled=on';` 执行该查询，再 `SELECT TRACE FROM information_schema.OPTIMIZER_TRACE;` —— 本机实测 `considered_access_paths` 只有一条 `{"cost":20175.8,"chosen":true,"access_type":"scan","rows_to_scan":199110,"resulting_rows":199110}`，而 **`rejected_access_paths` 为 `NULL`** —— **没有候选索引被"放弃"**，证明是**真失效**而非成本放弃。

**C-8（场景）**
1. **指标**：`SHOW ENGINE INNODB STATUS` 的 **`History list length`**（本机实测空闲时 **0**，题中 58000 = 异常）+ **`Trx id counter`**（本机实测 5697）；`information_schema.INNODB_TRX` 的 `trx_started` / `trx_rows_modified` / `trx_weight`；`information_schema.INNODB_METRICS` 的 `trx_rseg_history_len`。
2. **定位**：`INNODB_TRX` 找出 `trx_started` 超过 1 小时的**对账事务**；`SHOW ENGINE INNODB STATUS` 的事务块会显示它的锁数与 heap size。
3. **根因**：对账是**一个 4 小时的长事务** → 它的 read view 让 **purge 无法回收**它之后的任何 undo → undo 表空间膨胀（60GB）→ **版本链变长** → 快照读要沿链遍历更多层 → 查询慢 3 倍；同时大事务的 binlog 巨大 → 从库回放延迟。
4. **止血**：① 立刻 `KILL` 掉对账事务，purge 马上追上来；② 把对账**挪到从库**跑（本机 3308，`super_read_only=1`）；③ 临时把 `innodb_purge_threads` 从 1 调高（缓解，不是根治）。
5. **根治**：① **分批提交**（每 1 万行一个事务），read view 生命周期缩短，purge 能追；② 用 **`START TRANSACTION READ ONLY`** + 从库（只读事务不分配事务 ID、不写 undo、**不阻塞主库 purge**）；③ **RC 下对账**（read view 只活一条语句，purge 条件更容易满足）；④ 应用层给对账任务加**超时与批次上限**。
6. **为什么调大 `innodb_max_undo_log_size` 是治标不治本**：它是**单个 undo log 的内部强制 purge + 截断触发阈值**（本机实测 `1073741824` = 1GB、`innodb_undo_log_truncate=ON`），**不是"允许膨胀到 1GB 再报错"**。调大它只是让**强制回收更晚发生**，而**长事务仍然卡着 purge** —— 只要那个 4 小时事务还在，undo 就还在涨。**根因是长事务，不是阈值。**
7. **验证**：改完再跑一次对账，跑完后 `History list length` 应**快速回落到接近 0**（本机空闲时实测为 0）；undo 表空间（`innodb_undo_001` / `innodb_undo_002`，本机实测 `ROW_FORMAT=Undo`）停止增长；查询 P99 回到基线。
