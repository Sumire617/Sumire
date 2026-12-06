# MySQL 自测题库（mysql-qa）

> 用法：每题先**闭卷口述 60 秒**（用「是什么 / 为什么 / 怎么做 / 边界 / 踩坑」五段式），再对答案。
> 错的题进错题本，**3 天 / 7 天 / 21 天**重答（节奏见 `notes/00-learning-method.md`）。
> 验证命令的环境约定（PowerShell 下 `-h` `-P` 与值之间必须有空格，密码连写）：
>
> ```bash
> mysql -h 127.0.0.1 -P 3307 -u root '-proot123456' dblab      # 主库
> mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' dblab      # 从库（super_read_only=ON）
> ```
>
> 本机实例实测基线（**先跑一遍再答题**，别背默认值）：
> MySQL 9.2.0 / InnoDB / `innodb_page_size=16384` / `innodb_buffer_pool_size=512M` /
> `innodb_redo_log_capacity=64M`（**8.0.30+ 内建默认 100M；本环境被 `scripts/local/mysql-master.cnf` 显式设为 64M**）/
> `innodb_flush_log_at_trx_commit=1` / `sync_binlog=1` /
> `binlog_format=ROW` / `gtid_mode=ON` / `transaction_isolation=REPEATABLE-READ` /
> `innodb_lock_wait_timeout=10` / `innodb_deadlock_detect=ON` / **`innodb_autoinc_lock_mode=2`**（9.2 内建默认就是 2，8.0 才是 1）/
> `innodb_old_blocks_pct=37` / `innodb_old_blocks_time=1000` / `innodb_change_buffer_max_size=25` /
> `innodb_doublewrite=ON` / `innodb_adaptive_hash_index=OFF` / `innodb_file_per_table=ON` /
> `innodb_undo_tablespaces=2` / `innodb_max_undo_log_size=1G`（**9.2 内建默认 1024MB**）/
> `max_binlog_size=1G`（**9.2 内建默认 1GB**，不是 256MB）/ `innodb_purge_threads=1`（**9.2 内建默认 1**，5.7 是 4）/
> `replica_parallel_workers=4` / `replica_parallel_type=LOGICAL_CLOCK`。
>
> 数据规模：`users` 20 万 / `orders` 100 万（`user_id % 10 = 0` 是热点用户）/ `products` 5000 /
> `account` / `stock` / `message_log`（`uk_biz`）/ `id_generator`（号段模式）。

---

## 一、存储引擎与数据组织

### M-001. InnoDB 为什么把「行 → 页 → 区 → 段 → 表空间」分成五层？最小 IO 单位为什么是 16KB 的页？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **分层是为了让不同粒度的问题各自有解**：行是逻辑记录、页是并发加锁与 IO 的最小单位、区是物理空间分配单位、段是区 的集合、表空间是物理文件容器。每一层只解决一个问题，避免用一个结构同时承担"加锁粒度"和"磁盘寻道"。
  2. **为什么以页为单位**：磁盘的最小物理读写单位是扇区（512B/4KB），一次读 16KB 才能摊薄寻道成本；同时页又是 B+ 树的一个节点，页太大则页内二分查找和刷盘抖动变差，页太小则 B+ 树变高、IO 次数暴涨。16KB 是这两个方向的折中。
  3. **为什么不以行为单位**：100 万行全表扫描 = 100 万次随机 IO，磁盘完全无法承受；页把多条行打包成一次 IO，扫描代价从"行数"降到"页数"（约 行数/40）。
  4. **为什么不以区为单位加锁**：区的粒度太粗，一个事务改一行也会锁住整个 1MB，把并发度直接打穿。锁必须落在行级，IO 必须落在页级——这两个需求冲突，所以必须分层。
  5. **验证**：`SHOW VARIABLES LIKE 'innodb_page_size'`（本机 16384）；`SELECT NAME,PAGE_SIZE,FILE_SIZE FROM information_schema.INNODB_TABLESPACES;`
- **追问**：如果把 `innodb_page_size` 改成 8KB，B+ 树高度、Buffer Pool 命中率、刷盘次数分别会怎么变？哪些场景值得这么做？

### M-002. 描述 `SELECT * FROM users WHERE id = ?` 在 InnoDB 里的完整物理路径，哪些步骤会真正触发磁盘 IO？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **解析与优化**：优化器决定走 `PRIMARY`（聚簇索引），估算 `type=const`；生成执行计划。
  2. **Buffer Pool 查找**：在 buffer pool 的哈希表里找 id 所在页。若命中 → 直接读内存，**无 IO**；若未命中 → 按页号读表空间文件，**这一次是随机 IO**。
  3. **读取路径**：`Read File` / `Read Page` 通过 `innodb_read_io_threads`（本机 4）异步发起，线程等 IO 完成。缓冲区在 InnoDB 中是 B+ 树结构（`innodb_buffer_pool_instances` 分区），所以定位是 O(log n) 的页号查找。
  4. **行定位**：页读进来后，用页目录的槽做二分定位槽，再在槽内最多顺序比较几条记录命中记录头。
  5. **一致性判断**：若这是快照读，还要用 `DB_TRX_ID` 和 read view 判断可见性；不可见则沿 `DB_ROLL_PTR` 去 undo 里找上一个版本，**这一步可能触发额外的 IO（读 undo）**。
  6. **结果返回**：把行按结果集列投影返回网络。
- **追问**：如果 `id` 不存在（走的是同一个聚簇索引），第 2 步会不会触发 IO？为什么「查不存在的行」有时比「查存在的行」更贵？

### M-003. 给定「Buffer Pool 512MB、热点表 2GB、每天一次全表扫描批处理」的场景，设计一套防扫描污染的手段清单。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **根因**：全表扫描会把大量冷页读进 Buffer Pool，标准 LRU 下它们排在最前面，把真正的热页挤出去；表现是「平时很快，某天跑完批任务后业务全面变慢」。
  2. **结构层缓解**：InnoDB 的 LRU 是 midpoint 结构（`innodb_old_blocks_pct=37`，`innodb_old_blocks_time=1000`），新读入页先落在 old 区，需停留超过 1s 且再次被访问才升到 young 区。所以扫描页即使被读入，也主要挤占 old 区。
  3. **但 midpoint 不足以兜底**：old 区只有 3/8，扫描页足够多时仍会污染 young 区；且被"提升"的扫描页一旦进入 young 区就是纯污染。
  4. **查询层隔离（最有效）**：批处理走**只读从库**，从库有自己的 Buffer Pool，污染不落到主库；本机从库在 3308。
  5. **参数层兜底**：批处理 SQL 加 `LIMIT` 分批（每批 1 万行）+ 强制走索引避免全表；必要时降低 `innodb_old_blocks_time` 让扫描页更快被淘汰。
  6. **观测**：`SHOW ENGINE INNODB STATUS` 看 Buffer pool hit rate（`innodb_buffer_pool_hit_rate`）；`SELECT name,count FROM information_schema.INNODB_METRICS WHERE name LIKE '%buffer%';`
- **追问**：`innodb_buffer_pool_dump_at_shutdown` / `innodb_buffer_pool_load_at_startup` 能解决什么？为什么它只对"热数据"有效，对"扫描污染"无效？

### M-004. Change Buffer 为什么只对非唯一二级索引生效？什么样的写入模式收益最大？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **Change Buffer 是 Buffer Pool 的一部分**，专门缓存「二级索引页的变更」。当要修改的索引页不在内存中时，先把变更记在 Change Buffer，等这个页因为别的原因被读入内存时再 merge 回去。
  2. **不能用于聚簇索引**：聚簇索引按主键有序，插入位置必须精确定位，不存在"先记下来"的可能；而且它和数据行是同一份，不存在"读不到就跳过"的收益。
  3. **不能用于唯一二级索引**：唯一性校验必须立即读原值判断，延迟 merge 会让重复值漏过唯一约束——这是正确性问题，不是性能问题。
  4. **收益条件**：① 写入量远大于读取量；② 变更集中在索引尾部（新键比现有键都大）；③ 索引页确实不在 Buffer Pool 里（随机 UUID 主键/二级索引最容易命中这个条件）。
  5. **不生效的情况（正常现象，不要瞎调）**：索引是唯一的、数据页已在内存、写入是更新已有键（更新要先定位，不能延迟）。`innodb_change_buffer_max_size=25`（占 Buffer Pool 25%）。
  6. **验证**：`SELECT name,count FROM information_schema.INNODB_METRICS WHERE name LIKE '%change_buffer%';` 看 `innodb_ch_buffer_read_requests` / `innodb_ch_buffer_inserts`。
- **追问**：随机 UUID 做主键时 Change Buffer 也救不了写入，因为聚簇索引不能用它。那 UUID 主键到底省在哪、亏在哪？

### M-005. Double Write 解决什么问题？关掉它会怎样？它的写放大代价大概是多少？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **解决页断裂（page torn）**：16KB 的页写入磁盘时会被拆成多次物理写，断电可能只落下前半部分，磁盘上留下半页数据——索引页断裂 = B+ 树断掉，无法自愈。
  2. **为什么操作系统原子写救不了**：16KB 超过扇区大小，`O_DIRECT` 也只保证扇区对齐，通用系统没有"任意 16KB 原子写"的保证。**副本先行是唯一的通用解**。
  3. **流程**：脏页先顺序写入 Double Write Buffer（`#innodb_doublewrite` 临时文件，默认 16MB，写满后刷盘复用），再写到各自的数据文件位置；崩溃恢复时校验页 checksum，发现损坏就从 Double Write Buffer 拷回完整副本。
  4. **代价**：每个脏页多写一份，大约 **10%~20% 的额外写 IO**（官方文档给出的量级）。
  5. **结论**：默认 `innodb_doublewrite=ON`，**生产不建议关闭**。它是用确定的写放大换掉一类"几乎无法自动修复"的数据损坏风险。
  6. **对比**：备份/PITR 救不了页断裂——备份是"另一个时间点的全量"，页断裂是"当前文件损坏"，二者是不同的问题。
- **追问**：Redo log 明明已经记录了页的修改，为什么页断裂了不能靠 redo 重放修复？

### M-006. 自增主键、UUID 主键、雪花 ID：从页分裂、页利用率、二级索引宽度、并发插入、复制五个维度对比。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **页分裂与利用率**：自增主键总是插到最右端，走 "insert to the rightmost" 快速路径，页利用率接近满；UUID 随机插入必然落在页中间，频繁触发页分裂，利用率典型只有 50%~70%，表空间膨胀 30%~50%。
  2. **二级索引宽度**：二级索引叶子存主键值。`BIGINT` 8 字节 vs `CHAR(36)` 36 字节 vs `BINARY(16)` 16 字节。UUID 主键让每个二级索引都变宽 → 索引树变高、Buffer Pool 里索引页占比上升、更多 IO。
  3. **并发插入**：自增在 `innodb_autoinc_lock_mode=2`（本机实测值，MySQL 9.2 的默认值）下用轻量互斥锁分配 ID，**存在全局竞争点**；UUID 无竞争但带来页分裂成本。MySQL 8.0 的默认是 mode 1（批量预分配），代价更低但 `INSERT ... SELECT` 会退化。
  4. **复制**：ROW 格式的 binlog 记录 before/after image，主键是 UUID 时，从库定位对应行依赖主键值比对；UUID 作主键会让 "无主键表全表扫描定位" 这个问题更隐蔽地存在（因为看上去有主键）。
  5. **业务可读性**：UUID 可离线生成（不依赖数据库往返），适合分库分表与多数据中心；雪花 ID 兼顾趋势递增与全局唯一。
  6. **结论**：单库单表用自增；分库分表/多机房用雪花或号段。**UUID 作主键是"能跑但慢"的典型**，除非用 `BINARY(16)` 紧凑存储。
- **追问**：随机 UUID 做主键时 Change Buffer 也救不了写入，因为聚簇索引不能用它。那 UUID 主键到底省在哪、亏在哪？

### M-007. 行格式 DYNAMIC 与 COMPACT 有什么区别？变长字段超过阈值时分别怎么处理？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **Compact（5.7 默认）**：变长字段超过 768 字节时，前 768 字节存本地，其余存溢出页（外部存储），行内留一个 20 字节指针。
  2. **Dynamic（8.0 默认）**：支持把整行放到外部页，行内只留 20 字节指针；且溢出页使用 64KB 的页（Compact 用 16KB），减少溢出次数。
  3. **为什么改 Dynamic**：大 TEXT/BLOB 字段在 Compact 下会频繁跨越 768 字节阈值，导致行被拆得更碎、行内指针开销更高；Dynamic 直接整行外置，行内只剩指针。
  4. **对查询的影响**：行外置的字段在查询时不读外部页则不产生 IO；但 `SELECT *` 会把溢出页读出来，网络与 IO 放大。
  5. **验证**：`SELECT NAME,ROW_FORMAT FROM information_schema.INNODB_TABLESPACES WHERE NAME='dblab/orders';` 应为 `Dynamic`。改行格式需要 `ALTER TABLE ... ROW_FORMAT=DYNAMIC`，是**重建表**操作。
  6. **边界**：行格式是表级属性；改它对有外键的表会有限制，且大表重建要评估时间与磁盘（需要约等于表大小两倍的空间）。
- **追问**：为什么 MySQL 8.0 把 `Redundant` 和 `Compact` 标记为 deprecated？对一个全是 VARCHAR(255) 的表，DYNAMIC 和 COMPACT 的实际差别有多大？

### M-008. 一张表没有主键，会在哪些层面出问题？为什么说「有主键」不等于「主键是自增」？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **聚簇索引退化**：InnoDB 退化用第一个 NOT NULL 的唯一索引；如果连这个也没有，就生成隐藏的 `DB_ROW_ID`（6 字节），每行多占空间且二级索引变宽。
  2. **ROW_ID 分配是热点**：`DB_ROW_ID` 由一个全局自旋计数器分配，并发插入会互相争用，且顺序与业务语义无关。
  3. **二级索引无法定位**：二级索引叶子存主键值；没有主键就必须用隐藏 ROW_ID，等于给每行加了一个无业务意义的列。
  4. **复制是头号杀手**：ROW 格式 binlog 的 Row Event 里含 before image，从库要靠主键定位"那一行"；无主键时只能逐列逐行比对，复杂度 O(n)，一个大事务能让从库卡几小时，而且**无法并行回放**。
  5. **「有主键 ≠ 自增」**：UUID / 雪花做主键解决了"从库 O(n) 定位"的问题，但没解决页分裂与二级索引变宽；反过来自增主键在分库分表后又有了全局唯一性问题。**两个维度要分开评估**。
  6. **验证**：`SHOW CREATE TABLE t;` 看有没有 `PRIMARY KEY`；再查 `SHOW INDEX FROM t;` 看是否只有 `GEN_CLUST_INDEX`（生成的聚簇索引名）。
- **追问**：如果表有主键但没有 NOT NULL 的唯一索引，且要做 `INSERT ... ON DUPLICATE KEY UPDATE`，幂等还能靠什么实现？

### M-009. 如何量化表空间碎片？`OPTIMIZE TABLE` / `ALTER TABLE ... ENGINE=INNODB` 的代价和风险是什么？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **量化**：比较 `information_schema.TABLES` 的 `Data_length + Index_length` 与 `innodb_stats` 里的实际行数 × 平均行宽；或看 `SHOW TABLE STATUS` 的 `Data_free`（独立表空间模式下有洞但文件不缩小）。
  2. **根因**：随机主键 → 页分裂后留下无法合并的空洞；页合并要求相邻页填充率都低于 `MERGE_THRESHOLD`（默认 50%）**且相邻**，碎片化的页往往不满足"相邻"条件，所以碎片**不会自动回收**。
  3. **代价**：`OPTIMIZE TABLE` 实质是 `ALTER TABLE ... ENGINE=INNODB`，会**重建整张表**：需要约等于表大小的额外磁盘空间、耗时与行数成正比、全程持有 MDL 锁（阻塞读写）。
  4. **风险**：重建期间如果写入了新数据，重建后的表可能"丢掉"重建期间的变更（MySQL 8.0 的在线 DDL 有一定保护，但仍应先评估）；磁盘必须留够 2 倍空间，否则中途失败。
  5. **更好的做法**：先治本（换有序主键），再建新表 + 双写 + 切换；`OPTIMIZE` 只作为一次性收尾。
  6. **注意**：`file_per_table=ON` 只是让 `DROP TABLE` 能把空间还给操作系统，**并不能自动消除单表内部的碎片**。
- **追问**：用 pt-osc 或 gh-ost 做在线改表时，它们怎么保证重建期间的新写入不丢？

### M-010. `innodb_page_size` 选 16KB 还是 8KB/32KB？影响面有哪些？
- **难度**：★★★★☆　**频率**：低
- **参考答案要点**：
  1. **决定时机**：`innodb_page_size` 只能在实例初始化时指定（`mysqld --initialize` 前），建库后不可改——这是最常见的误解点。
  2. **对 B+ 树高度的影响**：页越小 → 单页能放的键越少 → 树越高 → IO 次数更多。16KB 是官方推荐值。
  3. **对锁粒度与刷盘的影响**：页小 → 单页写入更轻量、刷盘抖动更小，但页内目录和碎片开销占比更高。
  4. **32KB 的典型场景**：配合分区表（PARTITION BY RANGE）——单分区索引能放进单页时，扫描可"分区裁剪 + 单页读完"，省掉大量 IO。
  5. **8KB 的典型场景**：小表、TPS 极高且单条记录很小的场景，减少单页刷盘的写放大。
  6. **验证**：本机 `SELECT @@innodb_page_size;` = 16384；页大小还会影响 `innodb_log_file_size` 的默认计算与压缩页行为。
- **追问**：页大小改变后，redo log 的单位和 checkpoint 的计算方式有什么变化？

### M-011. 自适应哈希索引（AHI）在什么情况下是负优化？怎么证明是 AHI latch 争用？
- **难度**：★★★☆☆　**频率**：低
- **参考答案要点**：
  1. **AHI 做什么**：InnoDB 为被频繁访问的页在**内存中**建哈希索引，把 B+ 树的多次页访问降为一次哈希查找；只存在内存，重启后重建，不持久化。
  2. **负优化场景**：① 高并发下哈希页分裂会分裂 latch，AHI latch 竞争严重，QPS 反而下降；② 占用额外内存；③ 数据分布倾斜时哈希冲突多。
  3. **判据**：`SHOW ENGINE INNODB STATUS\G` 的 **SEMAPHORES** 段里出现大量 `adaptive hash index latch` 等待，就是信号；同时 `SHOW ENGINE INNODB STATUS` 的 `SEMAPHORES` 里 `spin rounds` 与 `res spins` 很高。
  4. **处理**：`SET GLOBAL innodb_adaptive_hash_index=OFF;`（本机实测已经是 OFF，说明本环境规避了这个坑）。
  5. **取舍**：关掉 AHI 后热点页的 B+ 树查找会变慢，但锁竞争消失；要不要关必须压测，不能一刀切。
  6. **对比**：AHI 与二级索引是两回事——AHI 只加速**页级定位**，不改变回表次数，也不影响索引选择。
- **追问**：MariaDB 的 AHI 实现与 InnoDB 有何不同？为什么有人更愿意用"多建几个窄索引"来替代 AHI？

### M-012. 为什么 InnoDB 以 1MB（一个区）为单位预分配空间？这和表空间自动扩展、`file_per_table` 有什么关系？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **物理连续性**：一次申请 1MB = 64 个连续的 16KB 页，保证全表/范围扫描时磁盘磁头不必反复寻道，接近顺序读；若 16KB 零散申请，表空间会碎成"面条"，顺序扫描退化成随机读。
  2. **分配与回收单位不同**：分配单位是区，回收单位是页——这正是碎片难以自动回收的根源（见 M-009）。
  3. **与 `file_per_table`**：独立表空间下每张表一个 `.ibd`，`DROP TABLE` 删文件 → 空间立即还给操作系统；共享表空间（`file_per_table=OFF`）下空间只在 `ibdata1` 内部复用，文件不缩小。
  4. **与自动扩展**：表空间按区扩展，扩展会分配新的连续区；频繁扩展造成文件系统碎片，生产上更推荐预留空间 + 监控告警，而不是靠自动扩展。
  5. **段（segment）**：一个表空间里有数据段、索引段等，段是区的集合；段的划分让「索引数据可以独立回收」成为可能。
  6. **验证**：`SELECT NAME,PATH,FILE_TYPE,SIZE FROM information_schema.INNODB_DATAFILES;` 与 `INNODB_TABLESPACES` 对照。
- **追问**：一个 16KB 的行也占满 1MB 的区吗？表空间里那 99.8% 的空间浪费去哪了？

---

## 二、索引

### M-013. 给 `users(city, age)` 设计一条能支持「按城市筛 + 按年龄过滤 + 按注册时间排序 + 取详情」的索引，并写出推理链。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **先列查询模式再定列序**：目标是「等值 city → 范围 age → 排序 created_at」，那么索引列序天然是 `(city, age, created_at)`：等值列在前可收窄到单一 city 子树，age 作为范围列能定位区间边界，created_at 在范围内有序可直接供排序。
  2. **为什么等值列必须在范围列之前**：B+ 树的字典序只有在**前一个列已确定**的前提下，后一个列才有序。范围条件之后的列**不再全局有序**，既不能收窄区间也不能用于排序（除非范围是单点）。
  3. **覆盖索引的取舍**：`SELECT *` 需要回表。若改为 `SELECT id, name, email, age FROM users WHERE ...` 并把 `name, email` 也塞进索引，可做到 `Extra=Using index` 完全不回表，但索引明显变宽、写入放大增加。**决策依据是这条查询的 QPS 和返回行数**。
  4. **已有 `idx_city_age(city, age)` 的情况下**，`ORDER BY created_at` 会 filesort。可选：加 `(city, created_at)` 专门服务排序，或改用 `users` 已有的 `idx_created_at` 走索引但放弃 city 过滤的收窄。
  5. **数据分布验证**：`SELECT city, COUNT(*) FROM users GROUP BY city;` 本机 8 个城市各约 2.5 万人（1/8），单列 city 区分度只有 1/8，**必须靠 age/created_at 继续收窄**。
  6. **写放大核算**：每多一条二级索引，每次 INSERT/UPDATE 的成本 +1；用 `sys.schema_unused_indexes` 定期回收。
- **追问**：如果业务还有「按 age 单独查」（不带 city），上面这条索引还能用吗？怎么在不新增索引的前提下兼顾？

### M-014. 「区分度高的列应该放最左」这句话对吗？给出正例和反例。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **这句话不完整，经常是错的**。真正的优先级是：① **满足查询模式**（等值前置、范围后置、排序复用）→ ② 在此前提下尽量覆盖 → ③ 最后才考虑区分度。
  2. **反例**：`orders(status, created_at)` 中 status 只有 5 个值（区分度 1/5），但查询模式是 `WHERE status=? AND created_at BETWEEN ? AND ?`，status 必须在最左，否则 created_at 无法定位区间。**区分度再高也不能违反最左前缀**。
  3. **正例（区分度确实要看的场景）**：多个候选列**都能等值定位**、顺序可互换时，用区分度决定谁在前面。比如 `WHERE city=? AND age=?` 与 `WHERE age=? AND city=?` 都能用 `(city, age)`，此时把区分度高的放前面能更快缩小扫描区间（本机 city 1/8 vs age 约 1/43，age 区分度更高）。
  4. **反例（区分度陷阱）**：`WHERE email=?`（唯一）比 `WHERE name=?`（可能大量重复）好定位——但如果 name 一定要模糊匹配 `LIKE '%x%'`，它根本不能用索引，此时区分度再高也没意义。
  5. **另一个常见误用**：认为「区分度高 → 一定走索引」。优化器是**基于成本**选择，区分度低但能避免 filesort / 回表时也可能被选。
  6. **正确表述**：「先满足查询模式，再在可互换的列中按区分度优化」。
- **追问**：如果一个联合索引 `(a, b)` 中 a 的区分度是 1/1000、b 是 1/2，查询总是 `WHERE b=?`，你会怎么设计？

### M-015. 把「索引失效」拆成两类：真的用不了 vs 优化器基于成本放弃。请各举 5 个例子并解释成本模型。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **第一类：真的用不了（语法/语义层面）**——① 列上套函数（`DATE(created_at)=?`）；② 前导通配符（`LIKE '%x'`）；③ 最左列缺失且无法下推；④ 违反最左前缀且该列不能作为 ICP 条件；⑤ 联合索引第一列是范围，后面的等值列无法定位。
  2. **第二类：能用但优化器放弃（成本判断）**——① `!=` / `<>`；② `NOT IN`；③ `IS NOT NULL`（选择性差时）；④ **隐式类型转换**（VARCHAR 列用数字查：索引仍会被用，但退化成"全索引扫描 + 逐行把列转成数字"，见 M-016）；⑤ 联合索引跳过前缀只能扫过大范围。
  3. **成本模型**：优化器估算「走索引 = 索引扫描 + N 次回表（随机 IO）」对比「全表扫描 = 顺序 IO × 表大小」。只要回表次数接近表行数，全表扫描就赢。
  4. **经典判定公式**：走索引更优的条件大致是 `命中行数 × 回表成本 < 表总行数 × 顺序读成本`。命中行数占比低于约 5%~10% 时通常值得走索引。
  5. **面试要点**：把这两类分清楚，是区分「背过八股」和「真懂优化器」的分水岭。**说 "!= 会导致索引失效" 是错的**，它只是"优化器认为不划算"。
  6. **验证**：`EXPLAIN` 看优化器选了谁；`EXPLAIN ANALYZE` 看实际行数（**注意：它没有 `Extra` 列**，Extra 要用普通 `EXPLAIN` 看）；用 `optimizer_trace` 看优化器的成本估算过程。
（已按 9.2 实测修正：隐式类型转换不再"必然全表扫"）
- **追问**：怎么让优化器"必须"用某个索引？`FORCE INDEX` 的代价是什么？

### M-016. 隐式转换的规则是什么？为什么 VARCHAR 列用数字查会失效，INT 列用字符串查却不会？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **转换规则**：数值与字符串比较时，**把字符串转为数值**（因为在数值语境下字符串的"定义"更明确）；字符串与字符串比较则是逐字符比较。
  2. **转换发生在哪一侧决定了后果**：列是 VARCHAR、参数是数字 → 转换发生在**列侧** → 索引里存的字符串键没法与"数字形态"比较，**等值条件无法用于定位**，只能把索引扫一遍再逐行比较。列是数值、参数是字符串 → 转换发生在**参数侧**（只转换常量），索引键不变 → 仍能走索引定位，只是多一次常量转换。
  3. **额外坑**：VARCHAR 列被转换时，除了比较，还要把每一行的字符串解析成数字——这是**逐行函数调用**，比全表扫描还贵。
  4. **字符集/collation 也会引发同类问题**：两表 JOIN 时列的字符集或 collation 不一致同样产生隐式转换。本机所有表都是 `utf8mb4_0900_ai_ci`，一致。
  5. **9.2 实测（本机 `users.email` 是 `VARCHAR(128)`，`uk_email` 是唯一索引）**：
     - `EXPLAIN SELECT id FROM users WHERE email=123;` → `type=index, key=uk_email, Extra="Using where; Using index"` —— **不是 `type=ALL`**。8.0/9.2 里索引仍会被用，但退化成**全索引扫描 + 逐行把列转成数字**（`id` 在二级索引里，所以是覆盖索引）。**"隐式转换必然全表扫"是 5.7 时代的说法，别再背。**
     - `EXPLAIN SELECT id FROM users WHERE email=0;` → 同样 `type=index`，但**命中全部 20 万行**——因为字符串转数字后大部分 email 变成 0，条件几乎恒真。**这才是隐式转换真正的危害。**
     - `EXPLAIN SELECT id FROM users WHERE email='123';` → 字符串常量，唯一索引直接定位，`Extra="no matching row in const table"`（优化阶段就查完了）。
  6. **结论与规范**：**字符串列必须用字符串参数查询**；ORM 里绑定参数类型要与列类型一致；DTO 层统一用 String 接 ID。
（已按 9.2 实测修正）
- **追问**：`WHERE phone = 13800138000`（phone 是 VARCHAR）不仅索引失效，还有什么更严重的问题？

### M-017. 覆盖索引什么时候反而更慢？给出一个量化判据。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **收益**：省掉回表（随机 IO），把「索引扫描 + N 次随机读」变成「索引扫描 + 0 次 IO」。
  2. **代价**：索引变宽 → 每个索引页能放的条目变少 → 索引树变高 → 文件更大 → Buffer Pool 里索引页占比上升 → 命中率下降。
  3. **量化判据**：加宽索引后，若**单行新增字节数 × 行数**使得索引体积增长超过约 30%~50%，就要重新评估。更实用的判据是 `MEMORY USAGE` 类比：比较加索引前后 Buffer Pool 的索引页占比。
  4. **另一个判据（更实用）**：看这条查询**回表了多少行**。如果返回行数很少（几十行）且回表是随机 IO → 覆盖索引收益大；如果一次返回几万行 → 覆盖索引的省下来的 IO 有限，写入放大却是实打实的。
  5. **写入侧的代价被低估**：每条 INSERT 要维护 聚簇索引 + N 个二级索引，写放大 = N+1；同时 redo/binlog 体积随索引数增加。
  6. **结论**：**先做最核心 1~3 个查询的覆盖索引，而不是给所有查询都做覆盖**。用 `sys.schema_unused_indexes` 定期回收，用 `sys.schema_redundant_indexes` 找可被覆盖的冗余索引。
- **追问**：覆盖索引把 `SELECT *` 改成 `SELECT 需要的列`，除了 IO 收益还有什么副作用？（提示：应用层、ORM 映射、后续加列）

### M-018. 什么样的 SQL 能同时命中 `Using index` 和 `Using index condition`？本机怎么验证？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **`Using index` = 覆盖索引**：查询需要的列全在二级索引里，完全不回表。
  2. **`Using index condition` = ICP（索引条件下推）**：索引里没有全部需要的列，但部分**过滤条件**可以下推到存储引擎，先过滤再回表。
  3. **两者同时出现的条件**：过滤列在索引里（满足 ICP 前提），而 SELECT 列表里还有**至少一个不在索引里**的列（否则就是纯覆盖索引，只有 `Using index`）。
  4. **例子**：`SELECT name, city FROM users WHERE city='北京' AND age>30;` ——索引 `(city, age)`：city 用于定位，age 用于 ICP 下推过滤，`name` 不在索引里需要回表 → `Extra=Using index condition`（可能同时出现 `Using index`，取决于 MySQL 是否认为回表行少）。
  5. **价值**：ICP **不减少读的行数**（最终还是要回表取数据），但**减少回表的次数**——从"候选行数"降到"结果行数"。在候选行多、命中行少时收益最大。
  6. **开关**：`optimizer_switch` 里的 `index_condition_pushdown=on`（默认开，8.0 起支持多表 ICP）；验证用 `EXPLAIN` 看 Extra 列。
- **追问**：8.0 之后 ICP 支持多表（可以引用其它表的列），这带来什么新的优化空间？又带来什么风险？

### M-019. `SELECT ... FOR UPDATE` 在 RR 下到底锁了什么？为什么它不走 MVCC？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **它是"当前读"**：读**最新已提交版本**并加排他行锁，不走版本链。走 MVCC 的话会拿到旧值，与"我要基于最新值修改"的语义矛盾。
  2. **锁什么**：锁定**扫描到的索引记录**，在 RR 下默认是**临键锁**（next-key lock，左开右闭），即记录 + 记录前的间隙；唯一索引等值命中且记录存在时用**记录锁**。
  3. **当前读会更新版本链**：加锁后如果需要修改，该行会生成新版本；其它事务的快照读可能因此无法看到自己的旧值——这就是 RR 下的"半快照"问题。
  4. **间隙锁的附带作用**：RR 下 `FOR UPDATE` 的范围查询会锁住区间，阻止别人插入 → 解决当前读的幻读。
  5. **代价**：把并发写串行化；范围越大、扫描行越多，锁越多；无索引时会退化成"扫过的每一行都加 X 锁"，近似全表锁。
  6. **使用原则**：只在"读出来准备改"时用；纯校验用普通快照读；锁范围要尽可能小（走主键/唯一索引）。
- **追问**：为什么很多团队建议把 `SELECT ... FOR UPDATE` 换成 `UPDATE ... WHERE 条件` 的原子写法？

### M-020. 回表什么时候是随机 IO？`WHERE user_id=?` 和 `WHERE created_at=?` 两种查询的回表成本差异从哪来？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **回表路径**：二级索引 → 主键 → 聚簇索引定位 → 取行。
  2. **回表是否随机，取决于二级索引返回的主键在聚簇索引中是否物理相邻**。
  3. **`WHERE user_id=?` 走 `idx_user_created(user_id, created_at)`**：同一个 user_id 的记录在索引中连成一段，对应的主键（自增）也连成一段 → 回表接近**顺序读**，代价可接受。
  4. **`WHERE created_at=?` 走 `idx_created_at(created_at)`**：命中的是时间上连续、主键上离散的行 → 主键在聚簇索引里跳跃 → **纯随机 IO**。
  5. **结论**：**索引的列顺序同时决定了排序成本和回表成本**。设计索引时除了"能不能定位"，还要想"回表时主键是否连续"。
  6. **优化手段**：把回表改造成覆盖索引（消除回表）；或让排序键与主键同向（`(created_at, id)` 联合索引，让主键在索引内有序，回表变成按索引顺序的近似顺序读）。
- **追问**：为什么"二级索引里加一个排序列"常常同时解决了 filesort 和随机回表两个问题？

### M-021. 什么是跳跃扫描（Skip Scan，官方术语）？在 `users(city, age)` 上执行 `WHERE age=?`（不带 city）什么时候能用上？
- **难度**：★★★★☆　**频率**：低
- **参考答案要点**：
  1. **跳跃扫描是什么**：联合索引 `(city, age)` 中，当第一列 `city` 的**不同取值很少**时，优化器可以对每个不同的 city 值分别做一次 `age` 定位，再把结果合并——跳过了没有 city 前缀的无效区间。**官方术语是 skip scan**（早期 8.0.x 文档写作 jump scan，官方后来改名并重写了实现，别按旧名字写答案）。
  2. **成立条件**：① 必须有**至少两列**的联合索引；② **跳过的是第一列**；③ 第一列的**基数（不同取值的数量）要足够小**；④ 后续列有等值条件。
  3. **本机为什么值得试**：本机 `users.city` 只有 8 个取值（`北京/上海/广州/深圳/杭州/成都/武汉/西安`），`users.age` 是 18~60 共 43 个取值。`WHERE age=30` 单独查时 `idx_city_age` 无法定位（缺最左列），但前导列基数足够低 → skip scan 可行。
  4. **开关**：**9.2 实测 `@@optimizer_switch` 里只有 `skip_scan=on`，根本没有 `jump_scan` 这一项**（8.0.13+ 引入，8.0.20 前后曾叫 jump scan）；对比验证用 `SET optimizer_switch='skip_scan=off'`。
  5. **验证方法（本环境可复现的两条对比查询）**：
     ```sql
     EXPLAIN SELECT id FROM users WHERE age=30;      -- type=range, key=idx_city_age, key_len=131, Extra="Using where; Using index for skip scan"
     EXPLAIN SELECT name, email FROM users WHERE age=30;  -- type=ALL, key=NULL, Extra="Using where"（要回表，skip scan 不划算，优化器放弃）
     ```
     `id` 在索引内 → 覆盖索引，不用回表，skip scan 划算；一旦要取 `name`/`email`，每个候选行都要回聚簇索引，代价超过全表扫描 → 退化成 `type=ALL`。`EXPLAIN ANALYZE` 更直观，输出里直接写 `Covering index skip scan on users using idx_city_age over age = 30`。
  6. **边界**：如果第一列基数很大（比如 10 万个不同值），skip scan 会退化成 10 万次单点查找，比全表扫描还慢 → 这正是它对"低基数第一列"有依赖的原因。
（已按 9.2 实测修正）
- **追问**：skip scan 和 Index Merge 都能"合并多个索引结果"，它们的本质区别是什么？

### M-022. Index Merge 有哪几种形态？成立条件是什么？为什么 `city=? OR age=?` 不适合？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **三种形态**：`Union`（多个索引结果取并集，对应 OR）、`Intersection`（多个索引结果取交集，对应部分 AND）、`Sort-Union`（先各自排序再归并去重）。
  2. **成立条件**：**每个分支都必须是高选择性的**（各自命中行数很少）。Index Merge 的成本 ≈ Σ(各分支索引扫描) + 结果集归并成本，只有当每个分支都很便宜时，合并才优于单条索引。
  3. **反例**：`WHERE city=? OR age=?` ——本机 city 有 8 个取值（1/8 命中约 2.5 万行）、age 有 43 个取值（1/43 命中约 4600 行），两个分支都是**大范围扫描**，归并后接近全表，不如全表扫描或一条合适的联合索引。
  4. **正例**：`WHERE email=? OR id=?` ——`uk_email` 和 `PRIMARY` 都是唯一索引，各命中 1 行，合并成本极低，优化器很愿意用 Index Merge。
  5. **对 OR 改写的通用建议**：把 OR 拆成 UNION ALL + 延迟关联，每个分支加 LIMIT 限制候选量；很多业务上的 OR 其实是"语义被写错"，应该拆成两个查询在应用层合并。
  6. **验证**：`EXPLAIN` 的 `key` 列出现 `union` / `intersect` / `sort_union` 前缀，或 Extra 里出现 `Using index_merge`。
- **追问**：Intersection 形态在什么查询里最有用？它和"让优化器用一条联合索引"相比谁更好？

### M-023. 前缀索引能解决什么、不能解决什么？`users.email` 要做前缀索引怎么设计？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **能解决**：索引体积。`VARCHAR(128)` 建全索引最坏每条 128 字节，前缀索引只存前 N 字节，索引体积大幅下降。
  2. **不能解决**：**等值查找**。`WHERE email='abc@x.com'` 无法用前缀索引定位（MySQL 会对每个索引项比较前缀，不命中就回表），也无法覆盖索引。
  3. **长度选择**：用 `SELECT AVG(LENGTH(email)) FROM users;` 估算平均长度，取能覆盖大部分唯一值的 N（本机 email 形如 `user_12345@sqlforge.io`，长度约 21~23，取 20~24 即可）。
  4. **前缀索引的选择性会退化**：前缀相同的行越多，索引内的重复越多 → 扫描量上升。用 `SELECT COUNT(DISTINCT LEFT(email,20))/COUNT(*) FROM users;` 估算选择度。
  5. **替代方案**：① 用**哈希列**（对 email 做 MD5/SHA 后建索引，等值查找可用，代价是碰撞与多一个列）；② 用**生成列 + 索引**；③ 直接用 `BINARY(16)` 紧凑存储。
  6. **注意**：前缀索引对 `ORDER BY` / `GROUP BY` 的排序利用会受限；MySQL 8.0 的 `utf8mb4` 下前缀长度按**字符**计，索引里按字节存。
- **追问**：如果业务主要用邮箱**前缀**搜索（`LIKE 'abc%'`），前缀索引反而比全索引更合适吗？

### M-024. 函数索引 vs 生成列索引：`WHERE DATE(created_at) = '2026-01-01'` 到底该怎么改写？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **根本原因**：B+ 树的键是**原值**。索引里存的是 `created_at` 的原始时间戳，不是它的函数值；用 `DATE()` 包裹后，优化器无法把任意时间戳映射到一个**有序区间**，只能对每一行算函数再比较——成本接近全表扫描。
  2. **最佳改写（不加任何结构）**：改成范围条件 `created_at >= '2026-01-01 00:00:00' AND created_at < '2026-01-02 00:00:00'`。左值和右值都是原值常量，索引区间的端点可确定 → 完美走索引。
  3. **MySQL 8.0 的函数索引**：`CREATE INDEX idx ON users ((DATE(created_at)));` 直接对表达式建索引，优化器能匹配 `DATE(created_at)=?`。但注意：**`DATE()` 的语义依赖时区**，而 MySQL 的函数索引对非确定性函数（依赖 `time_zone` 的）在某些版本会拒绝创建。
  4. **生成列方案（5.7 通用）**：`ALTER TABLE users ADD COLUMN created_date DATE GENERATED ALWAYS AS (DATE(created_at)) STORED, ADD INDEX (created_date);` 生成列是物化的，索引里存的是真正的日期值。
  5. **MySQL 8.0 的不可见列（invisible column）**：`ADD COLUMN created_date DATE GENERATED ALWAYS AS (DATE(created_at)) STORED, ADD INDEX(created_date), ALGORITHM=INPLACE;` 配合 `ALTER TABLE users ALTER COLUMN created_date INVISIBLE;` —— 索引照建，但 `SELECT *` 不返回它，避免破坏应用层代码。**这是 8.0 最推荐的写法**。
  6. **对比**：范围改写 > 生成列 + 不可见列 > 函数索引（时区脆弱）；能用范围就别用函数。
- **追问**：为什么"按时间分区表"（PARTITION BY RANGE）有时比任何索引都更合适？它的代价是什么？

### M-025. 主键用 `BIGINT UNSIGNED` 还是 `BIGINT`？和二级索引宽度、指针大小、覆盖索引的关系。
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **UNSIGNED**：多出一倍正整数范围，且 InnoDB 的二级索引会把主键值**以有符号形式**存储（有符号 8 字节可存的最大值是 2^63-1，所以 UNSIGNED 的高半区在二级索引里实际用不到，导致这部分值在二级索引里无法被正常比较）。
  2. **结论**：**有符号 BIGINT 更安全**，因为 InnoDB 的内部主键处理以有符号为前提；UNSIGNED 的高位区间在二级索引中可能带来比较异常。
  3. **宽度影响**：主键是每个二级索引的"载荷"，`BIGINT`(8B) vs `INT`(4B) vs `CHAR(36)`(36B) vs `BINARY(16)`(16B)。主键每宽 8 字节，100 万行的每个二级索引就宽 8MB。
  4. **与覆盖索引的关系**：覆盖索引把需要的列都塞进索引，宽度直接决定索引页能放多少条目 → 影响树高与命中率。
  5. **与指针大小无关**：InnoDB 的页内记录指针是固定 2 字节（相对偏移），**与行宽无关**——这点常被误解。行宽影响的是"每页能放多少条记录"和"一条记录跨页"。
  6. **实践**：分布式场景用雪花 ID 时也要保证是**有符号** BIGINT（部分雪花实现会产生负数或超出 UNSIGNED 语义），并处理符号位。
- **追问**：为什么很多分库分表中间件给分片表推荐 `BIGINT` 而不是 `BIGINT UNSIGNED`？

### M-026. 给出 `EXPLAIN` 的 `Extra` 常见值速查表，并在本机 `users` / `orders` 上各验证一条。
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **`Using index`**：覆盖索引，不回表。（不是"用了索引"的同义词）
  2. **`Using index condition`**：ICP，索引条件下推，减少回表次数但仍要回表。
  3. **`Using where`**：引擎层返回结果后还要再过滤（可能是 ICP 之外的条件）。
  4. **`Using filesort`**：不能利用索引顺序，需要额外排序（不一定是磁盘排序，小数据量时在内存排序）。
  5. **`Using temporary`**：需要建临时表（常见于 `GROUP BY` 与 `DISTINCT` 顺序不一致时），临时表可能落磁盘。
  6. **`Using join buffer`**：BNL（Block Nested Loop）连接，说明**连接列没有索引**。本机 `employee.dept_id` 有 `idx_dept`，所以 JOIN 走 Index Nested-Loop；去掉该索引就能复现 BNL。
  7. **`Impossibly WHERE`**：优化器判定条件恒假，查询直接返回空。
  8. **验证方式**：`EXPLAIN SELECT ...;` 看 Extra；`EXPLAIN ANALYZE` 看实际执行（8.0.18+，**它没有 `Extra` 列**，给的是执行树 + `cost=` + `actual time=`）；`EXPLAIN FORMAT=JSON` 看 `cost_info`。
- **追问**：`Using temporary` + `Using filesort` 同时出现意味着什么？给一个会产生这个组合的 SQL。

---

## 三、事务与隔离级别

### M-027. 四个隔离级别分别解决什么、留下什么？用「脏读 / 不可重复读 / 幻读」做对照表。
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **RU（读未提交）**：什么都不解决。不加读锁，能读到未提交数据 → 脏读。性能最好但几乎不可用。
  2. **RC（读已提交）**：每个**语句**读一份新快照 → 解决脏读，不解决不可重复读（同一条 SQL 执行两次结果不同），也不解决幻读（本事务内两次同条件查询结果集行数不同）。
  3. **RR（可重复读）**：**整个事务**读一份快照 → 解决脏读和不可重复读；快照读层面解决幻读（看不见别人新插入的行），当前读层面靠间隙锁阻止插入。
  4. **Serializable**：所有读都加共享锁、写加排他锁 → 解决全部并发问题，但退化成表级串行，并发度极低。
  5. **MySQL 的实现路径**：RC/RR 用 **MVCC** 实现快照读（不加锁），用**行锁**实现写冲突；Serializable 额外把普通读转成加锁读（`SELECT ... LOCK IN SHARE MODE`）。
  6. **对照表（面试可直接画）**：RU：脏读✓不可重复读✓幻读✓；RC：✗✓✓；RR：✗✗（快照读层面）✗；Serializable：全部解决。
- **追问**：MySQL 的 RR 在"当前读"层面也防幻读，靠的是什么机制？代价是什么？

### M-028. 什么是快照读和当前读？各自加什么锁？怎么在 `information_schema` / `performance_schema` 里区分？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **快照读**：普通 `SELECT`（不加锁），走 MVCC 版本链，读**符合 read view 可见性规则的版本**，不加任何行锁。
  2. **当前读**：`SELECT ... FOR UPDATE` / `SELECT ... LOCK IN SHARE MODE` / `UPDATE` / `DELETE`，读**最新已提交版本**并加行锁（X 或 S）。
  3. **为什么当前读不走版本链**：要拿最新值做修改决策，读旧版本会基于过期数据做判断。
  4. **诊断**：快照读**不会**在 `performance_schema.data_locks` 里留下任何行锁；当前读会留下行锁，**但 `LOCK_TYPE` 只有 5 种取值（`RECORD` / `TABLE` / `PAGES` / `TABLESPACE` / `FILE`）**——间隙锁、临键锁、插入意向锁的 `LOCK_TYPE` 全是 `RECORD`，要靠 `LOCK_MODE` 区分（`X,GAP` / `X,INSERT_INTENTION` / `X`=next-key）。
  5. **排查长事务**：`SELECT * FROM information_schema.INNODB_TRX;` 看事务的 `trx_state`、`trx_started`、`trx_query`；配合 `data_locks` 看它锁住了什么。
  6. **陷阱**：RR 事务里如果先做快照读、后面做当前读，两种读的结果可能不一致（自己写的值也可能"读不到"），这就是半快照问题（见 M-029）。
（已按 9.2 实测修正：`data_locks.LOCK_TYPE` 只有 5 种取值）
- **追问**：为什么 `UPDATE` 明明改了数据，却"看不见"自己改的值？

### M-029. RR 下为什么会出现"自己写的值自己读不到"的半快照现象？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **RR 的 read view 是固定的**（第一次快照读时创建，后续复用），它不会因为本事务自己的 UPDATE 而更新。
  2. **但 UPDATE 会生成新版本**（新行版本的 `DB_TRX_ID` 是当前事务 ID），旧版本被 undo 保留。由于 read view 冻结，可见性判断仍按"快照时刻"来做 → 事务可能读到**快照时刻的旧版本**。
  3. **典型复现**：事务 T1 在 RR 下先 `SELECT`（建立 read view），T2 提交了一笔修改，T1 再 `UPDATE` 某行并 `SELECT` 同一行——T1 可能读到 T2 提交前的旧值，而不是自己刚写的值。
  4. **为什么这样设计**：read view 固定是"可重复读"语义的基石；若每次读都重建 view，就退化成 RC 了。
  5. **解法**：① 涉及"读了要改"的场景一律用**当前读**（`FOR UPDATE` / 直接 `UPDATE`）；② 用**原子 UPDATE**（`SET balance = balance - 100 WHERE balance >= 100`）避免读改写；③ 用乐观锁版本号。
  6. **工程原则**：**所有"读出来是为了改"的逻辑，一律不要用普通 SELECT**——这是把快照读误用成当前读最常见的原因。
- **追问**：怎么在 RR 下"读自己刚写的值"？加个 `SELECT ... FOR UPDATE` 就行吗？

### M-030. 描述一个事务从 BEGIN 到 COMMIT 的完整时序：每一步 InnoDB 做了什么、持有了哪些锁？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **`BEGIN`**：开启事务（`START TRANSACTION`）。**注意：此刻并不创建 read view**，也不持有任何行锁。read view 在**第一次快照读**时才创建。
  2. **第一条读语句（快照读）**：创建 read view（RC 每次读都建新 view，RR 只建一次并复用），走 MVCC，不加行锁。
  3. **写语句**（当前读）：定位索引记录 → 加 **X 记录锁**（RR 下可能是临键锁）→ 生成新版本（旧版本写 undo）→ 记录 redo。
  4. **锁的持有**：行锁一直持有到事务结束（COMMIT/ROLLBACK）；间隙锁同理。
  5. **`COMMIT`**：① 写 undo（提交前的 undo 在事务提交时才真正"定稿"）；② 生成并写入 redo 的 COMMIT 记录；③ 进入两阶段提交：写 redo PREPARED → 写 binlog → 写 redo COMMIT；④ 释放所有锁；⑤ 事务 ID 从 `trx_list` 摘除。
  6. **不 COMMIT 的后果**：锁不释放、undo 不被 purge、主从延迟累积、连接被占用；应用层必须保证异常路径也提交或回滚（用 try/finally）。
- **追问**：`BEGIN` 之后立刻 `ROLLBACK` 和 `COMMIT`，对 undo/redo 分别有什么影响？

### M-031. `SAVEPOINT` 和嵌套事务有什么区别？`ROLLBACK TO SAVEPOINT` 之后事务处于什么状态、锁释放了吗？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **SAVEPOINT 不是嵌套事务**：MySQL **没有真正的嵌套事务**。SAVEPOINT 只是给事务内的某个位置起个名字，允许部分回滚。
  2. **`ROLLBACK TO SAVEPOINT` 的语义**：撤销该 savepoint 之后的操作，**事务仍处于 ACTIVE 状态**，可以继续后续操作并最终 COMMIT。
  3. **锁不释放**：`ROLLBACK TO SAVEPOINT` **不会释放该 savepoint 之后获取的锁**。只有完整的 `ROLLBACK` 或 `COMMIT` 才释放全部锁。这是面试高频陷阱。
  4. **回滚到哪里**：回滚到 savepoint 时，该 savepoint 之后的修改被 undo 撤销；savepoint 本身**不会被销毁**（可以重复回滚到它），但 MySQL 会在新语句开始时**销毁所有在它之后创建的 savepoint**。
  5. **与 undo 的关系**：部分回滚会让 undo 链上出现"空洞"，需要 undo 段能回溯，对长事务的 undo 清理有影响。
  6. **用途**：批量导入中间失败时回滚到最后一批；复杂业务逻辑分阶段试错。
- **追问**：如果 savepoint 回滚后事务因为死锁被整体回滚，savepoint 还在吗？

### M-032. 长事务的危害是什么？怎么用 SQL 找出超过 60 秒的事务？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **定义**：持续时间长的事务（本环境慢日志阈值 0.2s，但业务上通常以 60s 为告警线），常见于应用代码漏了 commit、事务里塞了 RPC、以及人为开着事务不提交。
  2. **危害 1 —— undo 膨胀**：长事务持有 read view，`purge` 线程无法清理比它更早的 undo 版本 → 表空间持续膨胀、历史版本链越来越长 → 查询沿版本链遍历变慢。
  3. **危害 2 —— 锁长期占用**：行锁、间隙锁不释放 → 其它事务大面积等待 → 死锁概率上升。
  4. **危害 3 —— 主从延迟**：大事务的 binlog 是巨大的 Row Event 集合，从库串行回放 → 延迟飙升且**无法通过调并行度解决**。
  5. **排查 SQL**：
     ```sql
     SELECT trx_id, trx_state, trx_started,
            TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS dur_sec,
            trx_rows_modified, trx_mysql_thread_id, LEFT(trx_query,100) AS q
     FROM information_schema.INNODB_TRX
     WHERE trx_started < NOW() - INTERVAL 60 SECOND
     ORDER BY trx_started;
     ```
     配合 `performance_schema.data_locks` 看锁了什么，以及 undo 历史长度（**9.2 里 `INNODB_TRX` 没有 `trx_rseg_history_len` 列**，要从 `INNODB_METRICS` 或 `SHOW ENGINE INNODB STATUS` 的 `History list length` 取）。
  6. **治理**：应用层设置事务超时；连接池借出连接前检查；把 RPC/发消息移出事务；批处理分批提交。
- **追问**：为什么 `trx_rows_modified` 很大的事务比"运行时间长但改得少"的事务更危险？

### M-033. ACID 里的"一致性"由谁保证？举一个数据库层面做不到的例子。
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **一致性分两层**：**约束层面**的一致性由数据库保证（PRIMARY KEY / UNIQUE / FOREIGN KEY / CHECK / NOT NULL）；**业务层面**的一致性（余额不为负、库存不为负、订单状态与支付状态匹配）**只能由应用保证**。
  2. **举例**：`balance >= 0` 是跨行的业务不变量，单靠列约束表达不了（CHECK 只能约束单行）。正确做法是把判断写进 UPDATE 的 WHERE：`UPDATE account SET balance = balance - 100 WHERE id=1 AND balance >= 100;` 然后检查 affected rows。
  3. **为什么"检查后更新"比"先查后更新"安全**：单条 UPDATE 是原子的，判断与赋值在存储引擎内一次完成，避免了检查与更新之间被插入的并发写。
  4. **数据库能做但应用常忽略的**：用 `CHECK (balance >= 0)` 兜底（MySQL 8.0 支持 CHECK），但它会让写入报错而不是返回业务错误码，业务上通常仍以 WHERE 条件为主、CHECK 为保险。
  5. **一致性的另一层含义**：副本之间的一致性、缓存与 DB 的一致性，都是"一致性"在不同范围下的体现——这也是为什么面试官爱问"你的系统怎么保证一致性"。
  6. **结论**：不要把业务不变量寄托在"应用会记得判断"上；能用一条原子 SQL 表达的，就不要拆成"查+改"两步。
- **追问**：如果用乐观锁（version 字段）做扣减，一致性由谁保证？affected rows=0 时应该怎么处理？

### M-034. 应用层乐观锁与数据库悲观锁，怎么选？乐观锁的重试风暴怎么防？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **悲观锁（`SELECT ... FOR UPDATE`）**：先占锁再操作，冲突频繁时不会浪费 CPU；代价是持锁期间阻塞别人，且范围大时并发度骤降。
  2. **乐观锁（version 字段）**：`UPDATE ... WHERE id=? AND version=?` 配合 `version=version+1`；affected rows=0 说明有并发修改，重试。适合**冲突率低**的场景。
  3. **重试风暴**：热点行上冲突率高时，所有请求都失败重试 → CPU 打满、请求量放大 → 雪崩。防护手段：
     - **有限次重试 + 指数退避 + 随机抖动**（避免同时重试再次冲突）；
     - **重试前先判断业务是否有意义**（余额都不够时重试是浪费）；
     - **热点隔离**：把冲突收敛到少数几行（库存分段），或用队列串行化；
     - **熔断**：重试率超阈值时快速失败。
  4. **判断依据**：冲突率 < 1% 用乐观锁；> 10% 用悲观锁；中间地带要压测。
  5. **注意乐观锁的额外成本**：每次更新多一列、索引可能变宽（version 在二级索引里会重复，区分度差）；且必须保证"读到的 version 与更新用的是同一个 version"。
  6. **组合用法（本环境 `account` 表就有 `version` 列）**：本地事务用乐观锁，跨系统用幂等键（`message_log.uk_biz`）。
- **追问**：乐观锁的 `version` 列应该放在唯一索引的最后一位还是最前面？为什么？

### M-035. "先查后改"会导致丢失更新吗？列出三种修法并说明各自边界。
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **会丢失更新**：两个事务都读到 `balance=1000`，各自算出 900 并写回 → 最终 900 而不是 800。这是经典的 lost update。
  2. **修法 1 —— 原子 UPDATE**：`UPDATE account SET balance = balance - 100 WHERE id=1 AND balance >= 100;` 判断与修改在引擎内一次完成，没有中间态。**这是首选**。
  3. **修法 2 —— 悲观锁**：`SELECT balance FROM account WHERE id=1 FOR UPDATE;` 然后改。代价是持锁时间 = 业务处理时间，事务内不能有 RPC。
  4. **修法 3 —— 乐观锁**：`UPDATE ... WHERE id=? AND version=?`。适合冲突少，但需要重试与幂等。
  5. **边界对比**：原子 UPDATE 不需要重试、不怕冲突，但**表达能力有限**（复杂的读改写难以写成一条 SQL）；悲观锁最通用但并发度低；乐观锁在高冲突下会放大负载。
  6. **配套**：任何修法都要配合**幂等键**，否则重试/网络重发会造成重复扣减（本环境用 `message_log.uk_biz`）。
- **追问**：为什么"原子 UPDATE"在 RR 下也可能因为锁升级/死锁而失败？失败后该怎么处理？

### M-036. 什么业务应该把隔离级别从 RR 降到 RC？降级会带来哪些新问题？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **RC 的收益**：① **消除间隙锁** → 大幅减少锁等待与死锁；② 每个语句一个新 read view → 长期事务的 undo 版本更容易被 purge → undo 膨胀缓解；③ 主从延迟更容易控制（每个语句短）。
  2. **RC 的代价**：① **不可重复读**（同一事务内两次读同一行可能不同）→ "读-改-写"逻辑必须自己处理；② **幻读**（范围内被插入新行）→ 统计类查询结果不稳定；③ 依赖快照一致性的报表逻辑要重写。
  3. **适合降 RC 的业务**：短事务、OLTP 高并发、只依赖主键单行读写、可以接受"读到最新已提交"的场景（如库存扣减用原子 UPDATE）。
  4. **不能降 RC 的业务**：需要"多次读结果一致"的报表/对账；依赖"先查集合、再按集合改"（如批量改价）的逻辑。
  5. **MySQL 特有优势**：RC 下**唯一索引的等值查找（记录不存在）仍然加间隙锁**（防止并发插入重复键），这是 RC 下间隙锁仍存在的重要例外——很多人以为 RC 完全没间隙锁。
  6. **降低范围的写法**：不要全局改 `transaction_isolation`，而是在**确实需要的会话**上 `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;`。
- **追问**：RC 下 `SELECT COUNT(*) FROM t WHERE status=0` 两次结果可能不同，这在业务上为什么通常无害？什么时候会有害？

### M-037. `SET TRANSACTION ISOLATION LEVEL` 和 `SET SESSION TRANSACTION ISOLATION LEVEL` 有什么区别？改了之后对新连接和现有连接分别生效吗？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **`SET TRANSACTION ISOLATION LEVEL ...`（不带 SESSION/GLOBAL）**：只对**下一个事务**生效，且必须**在事务开始前**执行（`BEGIN` 之前）；执行完即失效。
  2. **`SET SESSION TRANSACTION ISOLATION LEVEL ...`**：对**当前会话之后的所有事务**生效。
  3. **`SET GLOBAL TRANSACTION ISOLATION LEVEL ...`**：对**之后新建的所有连接**生效，**不影响已有连接**。且它修改的是 `transaction_isolation` 系统变量（MySQL 8.0 起是唯一入口，8.0.3 起废弃了 `tx_isolation`）。
  4. **优先级**：会话级 > 全局级 > 默认值。`SELECT @@SESSION.transaction_isolation` 与 `@@GLOBAL.transaction_isolation` 分别查看。
  5. **注意**：全局改隔离级别**不影响已经建立的连接**——这是"我改了配置怎么没生效"的经典原因；需要重启应用或重建连接池。
  6. **验证**：`SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED; SELECT @@SESSION.transaction_isolation;`
- **追问**：用连接池时，"设置会话级隔离级别"应该在哪里做？为什么在借出连接后设置会有坑？

### M-038. 用 `message_log.uk_biz` 做幂等，重复插入时会发生什么？为什么必须和业务在同一事务里？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **重复插入触发唯一键冲突**：MySQL 报 `ERROR 1062 (23000): Duplicate entry 'xxx' for key 'message_log.uk_biz'`。**注意：唯一键冲突不会回滚整个事务，只会让这条语句失败**——这是最容易踩的坑。
  2. **正确写法**：用 `INSERT IGNORE INTO message_log ...`（忽略冲突）或 `INSERT ... ON DUPLICATE KEY UPDATE biz_id=VALUES(biz_id)`（冲突时变成 no-op 更新），再根据 affected rows 判断是否首次：
     ```sql
     INSERT IGNORE INTO message_log (biz_id, payload) VALUES (?, ?);
     -- affected rows = 0 → 已处理过，直接返回成功
     ```
  3. **为什么必须在同一事务内**：如果幂等记录先提交、业务后执行，中途崩溃 → 记录存在但业务没做 → 下次重试被幂等拦截 → **业务永远丢失**。反过来（业务先、记录后）则业务会重复。所以两者必须原子。
  4. **推荐的更强幂等**：`INSERT IGNORE` 后**检查 affected rows**，而不是用"捕获异常"判断——`INSERT IGNORE` 会把**其它错误**（如数据截断）也降级成警告，可能掩盖真实问题。严谨做法是捕获 1062 异常并回滚整个事务。
  5. **分布式场景的补充**：跨服务幂等还需要下游也支持 biz_id 透传 + 去重，单靠本库唯一键不够。
  6. **验证**：
     ```sql
     INSERT INTO message_log (biz_id, payload) VALUES ('t1','x');
     INSERT INTO message_log (biz_id, payload) VALUES ('t1','x');  -- 1062
     ```
- **追问**：如果幂等表和业务表在**不同的库**，还能放在同一个事务里吗？不能的话怎么保证？

---

## 四、MVCC

### M-039. read view 的四个字段分别是什么？为什么 `max_trx_id` 取「下一个将要分配的事务 ID」而不是「当前已分配的最大值」？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **四个字段**：`m_ids`（创建 read view 时**尚未提交**的活跃事务 ID 列表）、`min_trx_id`（`m_ids` 中的最小值）、`max_trx_id`（**下一个将要分配**的事务 ID）、`creator_trx_id`（创建这个 read view 的事务自己的 ID）。
  2. **为什么 max_trx_id 是"下一个"**：事务 ID 是**先分配后执行**的。T 拿到 ID=100 时可能还没开始执行、更没提交。如果 read view 记"当前最大 ID=100"，就无法区分"ID=100 的事务在快照时已提交"和"刚分配还没提交"。
  3. **取"下一个"的收益**：所有 ID >= `max_trx_id` 的事务在快照时刻**必然还没开始**，可以一步判定不可见，不需要放进 `m_ids`。
  4. **min_trx_id 的作用**：所有 ID < `min_trx_id` 的事务在快照时**必然已提交**（因为它们比 `m_ids` 里最老的那个还老），可以一步判定可见。
  5. **所以可见性判断只有三种情况**：`< min_trx_id` 可见；`>= max_trx_id` 不可见；在两者之间则查 `m_ids` 名单。
  6. **`creator_trx_id` 的作用**：自己的事务永远可见（`trx_id == creator_trx_id` 直接可见），这是"读己之写"的基础。
- **追问**：事务 ID 是全局递增的，那么 RC 和 RR 各自生成的 read view 里 `m_ids` 的长度有什么区别？

### M-040. 写出 MVCC 的可见性判断伪代码。为什么不能简化成 `trx_id < max_trx_id` 就可见？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **伪代码**：
     ```
     is_visible(trx_id, read_view):
         if trx_id == read_view.creator_trx_id: return true    # 自己写的
         if trx_id >= read_view.max_trx_id:       return false   # 快照之后的事务
         if trx_id <  read_view.min_trx_id:       return true    # 快照之前已提交
         return trx_id not in read_view.m_ids                   # 活跃名单里 → 不可见
     ```
  2. **简化会错在哪**：简化成 `trx_id < max_trx_id` 可见，会把**快照时刻仍在执行（未提交）**的事务当成可见 → 产生**脏读**。这正是 RC 之前 RU 隔离级别的行为。
  3. **`m_ids` 是快照时刻的静态名单**：即使某个事务在 read view 创建之后提交了，它的 ID **仍然留在名单里**、仍被判为不可见。这就是 RR「可重复读」的实现机制。
  4. **找不到可见版本怎么办**：沿 `DB_ROLL_PTR` 指向 undo 里的上一个版本继续判断；如果版本链走到头仍不可见（说明该行是本事务插入后又被删掉等特殊情况），返回"不存在该行"。
  5. **判断顺序很重要**：先判 `creator_trx_id`（自己可见），再判 `>= max_trx_id`（未来不可见），再判 `< min_trx_id`（过去可见），最后查名单——**先做 O(1) 的极端判断，再做 O(n) 的名单查找**。
  6. **代价**：版本链遍历是 O(链长)。长事务 + 高频更新 → 链很长 → 快照读越来越慢。
- **追问**：如果一条记录的 `DB_TRX_ID` 恰好等于 `creator_trx_id`，说明什么？它还需要查 undo 吗？

### M-041. RC 与 RR 的 read view 创建时机差异，写一个可执行的对比实验脚本。
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **核心差异**：RC **每次快照读都创建新 read view**；RR **只在第一次快照读时创建一次，之后整个事务复用**。
  2. **不是 BEGIN 时创建**：如果一个 RR 事务只写不读，`BEGIN` 不会创建 read view——read view 是在**第一次执行快照读语句时**才创建。
  3. **实验脚本（两个会话）**：
     ```sql
     -- 会话 A
     SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;   -- ⚠️ 必须用空格；写成 REPEATABLE-READ 会报 ERROR 1064
     START TRANSACTION;
     SELECT * FROM account WHERE id = 1;          -- 第一次快照读，创建 read view
     -- 会话 B
     UPDATE account SET balance = 2000 WHERE id = 1;  -- 并发提交
     -- 会话 A（继续）
     SELECT * FROM account WHERE id = 1;          -- RR：仍是 1000.00；RC：变成 2000.00
     COMMIT;
     ```
     把 A 的隔离级别改成 RC 再跑一遍即可对比。
  4. **如何观察 read view 的创建**：`SHOW ENGINE INNODB STATUS` 的 TRANSACTIONS 段能看到活跃事务；`performance_schema.events_transactions_current` 也能查。
  5. **推论**：RC 的长事务仍会拖住 undo（每个语句一个新 view，但**最早的 view 仍在**），只是 undo 清理条件宽松一点。
  6. **推论 2**：RR 下"第一次读"的位置很重要——如果事务先做了 30 秒的写、然后才第一次读，read view 会在读的时刻才建立，看得到期间别人提交的数据。
- **追问**：RC 下如果事务先读一次、再写、再读，第二次读到什么？和 RR 的差别在哪？

### M-042. MVCC 的多版本从哪来？为什么放在 undo log 而不是单独建一张版本表？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **版本来自 undo**：每行记录里有隐藏列 `DB_TRX_ID`（6 字节，最后修改该行的事务 ID）和 `DB_ROLL_PTR`（7 字节，指向 undo 中的旧版本）。undo 记录自身也有 `DB_ROLL_PTR`，于是形成**版本链**。
  2. **为什么不建版本表**：独立版本表需要维护「行 ID → 版本列表」的映射表，**每次读都要一次额外随机 IO** 去查表；而且版本表与主表分离会破坏聚簇索引的局部性。
  3. **放在 undo 的额外好处**：undo 按事务分组存放，**同一行的历史版本天然聚集在一起**，沿版本链遍历是顺序读而不是随机读。
  4. **物理前提**：把版本信息放在记录里（而不是另加可见列），意味着同一行的多个版本可以作为**独立记录**存在于不同页/不同 undo 链上，快照读只需判断"版本链头是否可见"。
  5. **代价**：undo 空间大（每个版本都是一份完整的行镜像）；版本链遍历是 O(链长)；长事务会阻止 purge。
  6. **与 redo 的分工**：redo 是**物理**日志（页的字节修改），undo 是**逻辑**日志（逆操作），一个用于崩溃恢复，一个用于回滚 + MVCC。
- **追问**：如果一条记录被更新了 100 次，版本链有多长？读它要花多少时间？

### M-043. undo log 有哪些类型？哪些能被 purge、哪些不能？RC 下为什么 undo 回收更快？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **四种 undo 类型**：① `INSERT_UNDO`（插入的逆操作 = 删除）；② `UPDATE_UNDO`（更新的逆操作）；③ `DELETE_UNDO`（标记删除）；④ `TRUNCATE_UNDO`（8.0 新增，TRUNCATE 的逆操作）。
  2. **purge 的回收条件**：undo 版本只有在**没有任何 read view 需要它**时才能被清理——具体条件是：该版本对应的修改事务已提交，且**所有活跃的 read view 的 `trx_id` 都比它新**（即没有活跃事务还需要看到它）。
  3. **RC 为什么回收更快**：RC 的 read view 生命周期是"一条语句"，旧的 view 很快失效 → 满足 purge 条件的事务更多 → undo 回收更快。RR 的 read view 跟随整个事务 → 长事务会一直卡住 purge。
  4. **`INSERT_UNDO` 的特殊性**：它对应的行已不存在（被删掉了），其 undo 不能被别的版本链引用 → 更容易被清理。
  5. **观测**：`SHOW ENGINE INNODB STATUS` 的 `History list length`；`SELECT name, count FROM information_schema.INNODB_METRICS WHERE name = 'trx_rseg_history_len';`。
     > ⚠️ **9.2 的 `information_schema.INNODB_TRX` 里没有 `trx_rseg_history_len` 列**（本机 `DESCRIBE` 实测确认），写 `SELECT trx_rseg_history_len FROM information_schema.INNODB_TRX;` 会报 `ERROR 1054 Unknown column`。正确来源是 `INNODB_METRICS` 或 `SHOW ENGINE INNODB STATUS` 的 `History list length`。
  6. **后果**：history list length 持续增长 = 有长事务或 purge 跟不上 = 表空间膨胀 + 历史版本链变长 → 查询变慢。
- **追问**：为什么 `TRUNCATE TABLE` 在 MySQL 8.0 里比 `DELETE` 更快？它对 undo 和 binlog 分别有什么影响？

### M-044. 为什么长事务会阻塞 purge？它对表空间和查询性能分别造成什么影响？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **机制**：purge 线程清理 undo 的前提是"没有活跃的 read view 需要这个版本"。一个跑了 2 小时的事务，它的 read view 让 purge 只能清到 2 小时前 → 2 小时内的所有历史版本全部滞留。
  2. **对表空间的影响**：undo 空间持续膨胀，且 `ibdata1` / undo 表空间不缩（**9.2 实测 `innodb_undo_tablespaces=2`、`innodb_max_undo_log_size=1G`**；8.0 起 undo 表空间名已是 `innodb_undo_001` / `innodb_undo_002`，按 `NAME LIKE 'undo%'` 过滤会一条都查不到，要用 `%undo%`）。
  3. **对查询性能的影响**：版本链变长 → 快照读沿链遍历的次数增加 → 读放大。极端情况下一行被更新上万次，读它要遍历上万层。
  4. **对复制的影响**：大事务在从库串行回放 → 延迟飙升。
  5. **对 purge 自身的压力**：undo 堆积后 purge 每轮要处理更多记录，可能出现 purge 线程跟不上、history list 继续涨的正反馈。
  6. **治理**：① **找出并干掉长事务（查 `INNODB_TRX`）—— 这是根因，优先级最高**；② 调整 `innodb_max_undo_log_size`（**9.2 内建默认 1024MB**）：单个 undo log 超过它会**触发内部 purge 强制执行并截断**，**不是"满了直接报错"**；③ `innodb_undo_log_truncate`（本环境实测 ON）控制是否自动截断 undo log；④ 应用层给事务加超时。
（已按 9.2 实测修正）
- **追问**：undo 表空间满了会怎样？为什么它不能像表空间那样自动收缩？

### M-045. 在同一个 RR 事务里混用快照读和当前读会发生什么？给一个具体的坑。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **两者语义不同**：快照读 = 事务开始（首次读）时的世界；当前读 = 此刻的最新已提交世界。混用时，同一行的两次读可能给出不同的值。
  2. **典型坑（"不可重复读"在自己身上发生）**：
     ```sql
     START TRANSACTION;
     SELECT balance FROM account WHERE id=1;          -- 快照读：1000
     -- 此时 T2 提交了 UPDATE account SET balance=2000 WHERE id=1;
     SELECT balance FROM account WHERE id=1 FOR UPDATE; -- 当前读：2000
     SELECT balance FROM account WHERE id=1;          -- 快照读：还是 1000
     ```
     同一条 SQL 在一个事务里给出两个答案，**应用逻辑很容易因此算错钱**。
  3. **更隐蔽的坑**：应用层"先快照读校验、再 UPDATE"的模式，如果 UPDATE 是当前读而校验是快照读，两者基于不同版本 → 校验通过但更新覆盖了别人的修改。
  4. **"读己之写"也不总是成立**：RR 的 read view 固定，事务自己写的行的新版本 `trx_id` 是自己——`creator_trx_id` 匹配应该可见。但如果这次读被**优化器转成了别的方式**（如 semijoin、派生表物化）或该行经历了复杂更新链，可能读到旧版本。
  5. **正确做法**：事务内的语义要统一。要么全用快照读（纯读事务），要么所有"读了要改"的地方都用当前读或原子 UPDATE。
  6. **工程启示**：把「校验 + 修改」合并成一条 SQL，是消除这类不一致最省事的办法。
- **追问**：为什么 MySQL 官方不建议在事务中混用两种读？

### M-046. MySQL RR 到底解决没解决幻读？分别靠什么机制？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **快照读的幻读 —— 由 MVCC 解决**：read view 冻结了事务视角，新插入的行对已有快照不可见。所以「同一事务内两次 `SELECT COUNT(*)` 返回同样的行数」。
  2. **但快照读不阻止别人插入**：别人可以插入新行（只是本事务看不见）。所以 RR 下的幻读是"看不见"，不是"被阻止"。
  3. **当前读的幻读 —— 由间隙锁解决**：`SELECT ... FOR UPDATE` 的范围查询在 RR 下加**临键锁**，物理上阻止别人在区间内插入 → 当前读看到的行集合不会变。
  4. **注意 RC 下的例外**：RC 下范围查询只用记录锁（不锁间隙）→ **别人可以插入 → 当前读也会幻读**。唯一例外是唯一索引等值查找且记录不存在时，RC 仍会加间隙锁（防止并发插入重复键）。
  5. **结论**：MySQL 的 RR = 「快照读用 MVCC + 当前读用间隙锁」的组合，比其它数据库的 RR 更强，代价是并发度和死锁风险更高。
  6. **业务启示**：如果业务要求"我查完后，别人插入的行我提交前不能出现"，必须用当前读（加锁），快照读给不了这个保证。
- **追问**：PostgreSQL 的 RR 为什么做不到 MySQL 这种程度？

### M-047. MySQL 的 RR 和 PostgreSQL / SQL Server 的 RR 在幻读上有什么区别？代价是什么？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **其它数据库**：PostgreSQL、SQL Server 的 RR 通过**行版本链（MVCC）**实现，快照读不加锁 → 并发插入不被阻止 → 幻读依然存在。PostgreSQL 更进一步，在 RR 下并发更新会抛 `could not serialize access due to concurrent update`，要求应用重试。
  2. **MySQL 的做法**：在物理层面用**间隙锁**阻止插入 → 幻读被真正消除。
  3. **代价 1 —— 并发度**：间隙锁让"范围内插入"必须等待，批量插入场景（数据迁移、批量任务）容易被一个范围查询卡住。
  4. **代价 2 —— 死锁**：间隙锁之间互相冲突的范围更多 → 死锁概率显著上升（这也是很多系统降级到 RC 的原因）。
  5. **代价 3 —— 锁范围膨胀**：范围查询锁住整个区间，热点区间上的并发写全部串行。
  6. **结论**：MySQL 的 RR 更"强"但更"重"。这不是 MySQL 更优，而是**不同的设计取向**：MySQL 选择在存储引擎层用锁解决问题，其它数据库选择在事务层用 SSI（可串行化快照隔离）检测冲突并让应用重试。
- **追问**：PostgreSQL 的 SSI（可串行化快照隔离）是怎么避免幻读的？和间隙锁相比优劣如何？

### M-048. MVCC 已经让读不加锁了，为什么还需要行锁？锁和版本各管什么？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **MVCC 只解决"读"**：快照读拿旧版本，不阻塞也不被阻塞。但**写**必须基于最新数据，否则会丢失更新。
  2. **锁解决"写-写冲突"**：两个事务同时改同一行时，必须串行化。行锁的作用是「保证当前读的准确性 + 阻止并发写互相覆盖」。
  3. **锁还解决范围问题**：间隙锁防止幻读（当前读语义），这是版本机制做不到的——版本机制只能让你"看不见"，不能让你"插不进去"。
  4. **锁还承担外键约束、唯一性校验、级联更新的保护**：插入时需要检查是否存在相同键、是否存在被引用行，这些检查必须在锁保护下进行，否则会读到不一致的状态。
  5. **分工总结**：**MVCC 管"历史可见性"，锁管"当下互斥"**。快照读走前者，当前读写走后者。
  6. **工程启示**：一个事务里如果既有大批量快照读、又有少量当前读，间隙锁的范围可能被意外放大——所以要控制"读-改-写"语句的扫描范围（尽量走唯一索引）。
- **追问**：唯一性检查为什么必须在锁保护下做？能不能靠 MVCC 做？

### M-049. 事务 ID 从哪里分配？回滚后 ID 会被重用吗？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **分配时机**：事务 ID 在**第一次需要写 undo 的语句执行时**（也就是第一次写操作）才分配，并且是**全局递增**的；纯只读事务不消耗事务 ID。
  2. **来源**：InnoDB 的 `trx_sys` 系统表（`trx_id` 列的下一个可用值），由一个全局 latch 保护分配——**高并发写入时这里是一个竞争点**。
  3. **不会重用**：事务 ID 单调递增，**回滚的事务 ID 也不会被回收重用**。这很重要：如果回滚后重用 ID，MVCC 的可见性判断（基于 ID 大小比较）就会出错。
  4. **自增与只读事务**：autocommit 模式下每条语句一个事务；纯 SELECT 在 autocommit 下虽然会走快照读，但不需要事务 ID。
  5. **与 GTID 的区别**：事务 ID 是**实例内部**的、只在本实例内有意义；GTID 是**全局唯一**的、跨实例可比。复制时从库会把源库的事务映射成本地事务 ID。
  6. **观察**：`SELECT trx_id, trx_state FROM information_schema.INNODB_TRX;` 可以看到已分配的事务 ID。
- **追问**：为什么从库的复制线程可以并行回放多个事务，而它们在从库上的事务 ID 是不同的？

### M-050. `START TRANSACTION WITH CONSISTENT SNAPSHOT` 和普通 `START TRANSACTION` 有什么区别？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **普通 `START TRANSACTION`**：只开启事务，**不立即创建 read view**；read view 在**第一次快照读**时才建立。
  2. **`WITH CONSISTENT SNAPSHOT`**：立刻建立 read view（等价于立即执行一次快照读），后续所有快照读都用这一份。
  3. **为什么需要它**：一致性 dump（`mysqldump --single-transaction`）需要**在事务开始那一刻就固定视图**，否则备份过程中读到的数据来自不同时间点，备份内部不一致。
  4. **副作用**：read view 提前建立 → 事务开始到第一次读之间提交的数据**在本次事务里看不到**。若中间有长时间的写操作，undo 会堆积。
  5. **另一个副作用**：RC 下 `WITH CONSISTENT SNAPSHOT` **无效**（RC 本来每次读都建新 view，该子句在 RC 下不生效）。
  6. **实践**：备份工具用；普通业务事务**不要**加这个子句，否则会引入不必要的"看不见"。
- **追问**：`mysqldump --single-transaction` 备份期间，对被备份表加锁会怎样？备份期间 undo 为什么会堆积？

---

## 五、锁

### M-051. InnoDB 的锁分几层？给出兼容性矩阵。意向锁到底解决了什么问题？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **层次**：全局锁（`FLUSH TABLES WITH READ LOCK` 等）→ 表级锁（`LOCK TABLES`、意向锁、元数据锁 MDL）→ 页级锁（InnoDB 中基本不用）→ 行级锁（记录锁、间隙锁、临键锁、插入意向锁、自增锁）。
  2. **意向锁的作用**：表级锁与行级锁必须互斥协调。T1 持有行级 X 锁时，T2 想给整表加 S 锁，T2 必须知道"T1 还没提交"，否则 T2 读到的数据会被 T1 修改。
  3. **为什么不能直接遍历全表检查行锁**：那是 O(n) 的操作，**加锁本身变成性能灾难**。意向锁把它变成 O(1)：表上放一个标记 + 查兼容性矩阵。
  4. **兼容性**：意向锁之间**互相兼容**（IX 与 IX、IX 与 IS 都兼容），只有与表级 S/X 锁冲突。表级 S 与表级 X 互斥；S 与 S 兼容。
  5. **代价**：粒度变粗——只要表上有 IX，任何表级 S 锁（比如 `mysqldump --lock-all-tables`）都会被阻塞。
  6. **与 MDL 的区别**：意向锁是**数据锁**体系的一部分，保护的是"行级锁与表级锁的协调"；MDL 保护的是**表结构**。两者独立。
- **追问**：`FLUSH TABLES WITH READ LOCK` 会拿什么锁？为什么它比 `LOCK TABLES ... READ` 更适合做全局备份点？

### M-052. 记录锁、间隙锁、临键锁分别是什么？RR 下默认加哪种？为什么唯一索引等值查找用记录锁？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **记录锁（REC_NOT_GAP）**：锁住**索引记录本身**（含主键和二级索引记录），不锁间隙。
  2. **间隙锁（GAP）**：锁住**索引记录之间的间隙区间**（开区间，不含端点），防止在区间内插入；间隙内**没有对应的行**也会被锁。
  3. **临键锁（NEXT_KEY）**：间隙锁 + 记录锁的组合，即**左开右闭**区间 `(1, 3]`，这是 **RR 下的默认行锁形态**。
  4. **唯一索引等值查找（记录存在）→ 记录锁**：因为主键值唯一，定位点唯一，不存在"插入到哪一行会造成幻读"的问题，不需要锁间隙——这是**唯一能大幅提升并发**的场景。
  5. **唯一索引等值查找（记录不存在）→ 间隙锁**：目的是防止别人插入相同的键值（哪怕不存在的键），所以仍要锁住那个间隙。
  6. **RC 下的差异（官方口径）**：RC 下 **gap locking 对"搜索与索引扫描"是禁用的**，间隙锁只保留给**外键约束检查与重复键检查**使用 → 所以 RC 的普通范围查询只加记录锁、允许并发插入 → 幻读。**别背"RC 没有间隙锁"**：唯一索引等值查找记录不存在时走的是重复键检查路径，**仍会加间隙锁**（例外）。
  7. **诊断**：`performance_schema.data_locks` 的 `LOCK_TYPE` **只有 `RECORD` / `TABLE` / `PAGES` / `TABLESPACE` / `FILE` 5 种**（间隙锁、临键锁、插入意向锁的 `LOCK_TYPE` 都是 `RECORD`，**没有 `GAP` / `NEXT_KEY` / `INSERT_INTENTION` 这几个取值**）；**区分锁的种类要靠 `LOCK_MODE`**：`X,REC_NOT_GAP`=记录锁、`X,GAP`=间隙锁、`X`=next-key 锁、`X,INSERT_INTENTION`=插入意向锁。
（已按 9.2 实测修正）
- **追问**：为什么"唯一索引 + 等值查询"是 OLTP 系统里最该追求的锁形态？它对并发度的影响有多大？

### M-053. 插入意向锁（Insert Intention Lock）为什么和普通间隙锁不互斥？它和 X 记录锁的关系是什么？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **插入意向锁的语义**：一个事务**打算**在某个间隙里插入记录，它是一个"预告"，不是一个"排斥"。
  2. **为什么不互斥**：两个事务往同一个间隙插入**不同**记录本身不冲突。如果用普通 X 间隙锁，两者会互相等待，产生完全不必要的阻塞。
  3. **真正的互斥点**：插入意向锁 vs **已存在的**间隙锁/临键锁。别人锁住了范围，我不能往里插——这样才能防止"我锁了范围之后别人插入造成幻读"。
  4. **与记录锁的关系**：插入意向锁**不与记录锁冲突**（官方口径）——它**只与已存在的间隙锁 / next-key 锁的间隙部分冲突**；与记录锁、与其它插入意向锁**都不冲突**。所以"别人锁住了这一行记录"挡不住插入，只有"别人锁住了这个间隙"才挡得住。
  5. **观察**：在 `performance_schema.data_locks` 里会看到 `LOCK_TYPE=RECORD`、`LOCK_MODE=X,INSERT_INTENTION`（插到 supremum 之后时是 `X,INSERT_INTENTION,SUPER`）——**`LOCK_TYPE` 里没有 `INSERT_INTENTION` 这一项**。
  6. **常见误解**："插入意向锁是给插入语句加的间隙锁"——错，它只标记意图，真正的间隙排斥来自别人的间隙锁/临键锁。
（已按 9.2 实测修正）
- **追问**：如果两个事务同时向同一个间隙插入**相同**的主键值，会发生什么？哪个锁先起作用？

### M-054. MDL 锁为什么能让一个慢查询"拖死"整个库的 DDL？给出完整解法。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **MDL 是什么**：元数据锁，保护表结构。查询开始时持有表的 **S 锁**，`ALTER TABLE` 需要 **X 锁**。
  2. **为什么会雪崩**：MDL 等待队列是 **FIFO** 的。一个长查询持有 S 锁 → ALTER 排队等 X 锁 → 后续**所有**查询排在 ALTER 之后 → 即使长查询已经结束，后续查询仍要等 ALTER 执行完才能拿 S 锁。**ALTER 期间该表的所有查询全部阻塞**。
  3. **放大效应**：大表加索引的 ALTER 要几十分钟，期间该表不可访问；如果还有其它表排队等待同一个 MDL 锁，阻塞会扩散。
  4. **完整解法（5 步）**：
     - ① **执行前确认无长事务**：查 `information_schema.INNODB_TRX` 过滤 `trx_started` 早于 N 分钟的事务，先处理掉；
     - ② **设置有限的 MDL 等待超时**：`SET lock_wait_timeout = 5;`（默认 31536000 秒 = 一年！），让 ALTER 快速失败而不是排队堵死全库；
     - ③ **必要时 KILL 长查询**：`KILL <trx_mysql_thread_id>;`；
     - ④ **选择低峰期执行**，或用 `pt-online-schema-change` / `gh-ost` 避开长时间的 MDL X 锁（它们只短暂持有 MDL）；
     - ⑤ **重试 + 告警**：失败是常态，要能自动重试。
  5. **诊断**：`SELECT * FROM performance_schema.metadata_locks WHERE OBJECT_NAME='users';` 看谁持有什么锁、等谁；配合 `SHOW PROCESSLIST;` 找到持有者。
  6. **预防**：把 `lock_wait_timeout` 调小是**通用建议**（默认一年太危险）。
- **追问**：为什么 `pt-osc` 比原生 `ALTER TABLE` 对业务影响小？它的代价又是什么？

### M-055. 死锁的四个必要条件是什么？InnoDB 怎么检测死锁、牺牲者怎么选、代价在哪？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **四个必要条件**：互斥、占有且等待（不可剥夺）、不可剥夺、可循环等待。**破坏任意一个即可消除死锁**——这是所有解法的理论依据。
  2. **检测机制**：维护**等待图**。T2 等 T1 就加一条 T1→T2 的边，出现**环**即判定死锁。每次加锁遇到冲突时检查一次（不是定时扫描）。
  3. **牺牲者选择**：InnoDB 选择**改动行数最少**的事务回滚（`trx_rows_modified` 最小），因为回滚代价最低。
  4. **代价**：检测成本与并发事务数相关（事务越多、图越大、检测越慢）；高并发下可以 `innodb_deadlock_detect=OFF` 改用超时（配合较小的 `innodb_lock_wait_timeout`）。
  5. **本机配置**：`innodb_deadlock_detect=ON`、`innodb_lock_wait_timeout=10`。
  6. **事后分析**：`SHOW ENGINE INNODB STATUS\G` → 找 `LATEST DETECTED DEADLOCK` 段，里面有事务、持有的锁、等待的锁、**被回滚的那条语句**和"建议"（通常直接给出可以避免死锁的改写方式）。
- **追问**：为什么"回滚改动行数最少的事务"这个策略在某些场景下反而不好？

### M-056. 给一套完整的死锁治理方案，并说明每条措施破坏了死锁的哪个必要条件。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **统一加锁顺序**（破坏"可循环等待"）：所有事务按主键升序访问资源；`SELECT ... WHERE id IN (1,2) ORDER BY id FOR UPDATE` 保证全局顺序。本环境 `account` 表 id=1、2，转账时按 id 升序加锁即可。
  2. **缩短事务**（破坏"占有且等待"）：事务内禁止 RPC、写日志、发 MQ；批量操作分批提交；能立即提交就不要 BEGIN。
  3. **降低隔离级别到 RC**（消除间隙锁，大幅减少冲突）：间隙锁是死锁的主要来源之一；代价是接受幻读，需业务兜底。
  4. **改用原子语义**（消除"读-改-写"竞争）：`UPDATE ... WHERE balance >= 100` 取代"先查后改"，从根上少了一类锁。
  5. **缩小锁范围**（减少冲突面）：保证 WHERE 条件走唯一索引；避免无索引的 UPDATE。
  6. **兜底重试**（不是预防，是善后）：捕获 1213/1205 → **回滚整个事务** → 指数退避 + 抖动重试；重试前提是**业务幂等**（本环境用 `message_log.uk_biz`）。
  7. **监控**：`SHOW ENGINE INNODB STATUS` 的死锁计数、`performance_schema` 的死锁事件表、告警死锁次数与热点 SQL。
- **追问**：死锁重试为什么必须"回滚整个事务"而不是只重试失败的那条语句？

### M-057. 错误码 1213 和 1205 有什么区别？应用层分别该怎么处理？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **1213 = ER_LOCK_DEADLOCK**：死锁被 InnoDB 的检测器**主动打破**，一个事务被选中回滚。
  2. **1205 = ER_LOCK_WAIT_TIMEOUT**：等待锁超过 `innodb_lock_wait_timeout`（本机 10 秒）超时。**注意：这个事务只被标记为"需要回滚该语句"，事务本身还没结束**。
  3. **1213 的处理**：整个事务已回滚 → 可以**重试整个事务**（必须先确认幂等）。
  4. **1205 的处理**：本机 `innodb_rollback_on_timeout=OFF`（官方默认）→ **只有超时的那条语句被单独回滚，事务本身仍然保持活动状态**（它持有的锁也还在），后续语句可以继续执行。**但应用层仍应整体回滚重试，理由要说准**：不是"后续语句会报错"，而是为了避免事务停在**半失败状态**（超时语句已回滚，同一事务里此前的语句却还没提交，一个原子业务单元被拆成两半），也避免长时间持锁。
  5. **共同要求**：重试必须**有限次 + 指数退避 + 随机抖动**；无幂等键的重试 = 可能重复扣款。
  6. **区分方法**：异常对象里带错误码，`1213` 与 `1205` 分别处理。**1213**：整个事务已被 InnoDB 回滚，连接可直接复用；**1205**：默认配置下事务还活着，连接归还连接池前**必须显式 `ROLLBACK`**，否则池里会留下一个还持着锁的事务。
（已按 9.2 实测修正）
- **追问**：连接池在收到 1205 后把这个连接还回池子会怎样？为什么必须先 ROLLBACK 再归还？

### M-058. `SELECT ... FOR UPDATE` 加了锁但并发还是很低，根因可能是什么？怎么诊断？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **根因 1 —— WHERE 条件没走索引**：行锁加在**索引记录**上。没有索引时 InnoDB 只能按聚簇索引全表扫描，**扫到的每一行都加 X 锁** → 等同全表锁，而且是扫描过程中逐步加锁，期间任何插入都被阻塞。
  2. **根因 2 —— 锁范围过大**：走了索引但是范围条件太宽（`WHERE created_at > '2020-01-01'` 锁住千万行）；RR 下的临键锁会把整个区间都锁住。
  3. **根因 3 —— 事务太长**：持锁期间做 RPC、等待用户输入、串行调外部接口 → 锁持有时间被放大。
  4. **根因 4 —— 热点行**：所有请求锁同一行（如库存=1），无论怎么优化范围都是串行。这是吞吐的**物理上限**，只能靠拆行/分段/排队解决。
  5. **诊断路径**：
     ```sql
     SELECT * FROM performance_schema.data_locks;              -- 看锁了哪些行、什么类型
     SELECT * FROM performance_schema.data_lock_waits;         -- 看谁在等谁
     SELECT * FROM performance_schema.metadata_locks;          -- 看 MDL
     ```
     再用 `EXPLAIN` 确认 WHERE 条件是否走了预期索引。
  6. **修复**：补索引 → 缩小范围 → 用原子 UPDATE 替代 FOR UPDATE → 缩短事务 → 热点行拆分。
- **追问**：为什么"UPDATE 没走索引"会锁住全表，而"SELECT ... FOR UPDATE 没走索引"也是全表级？两者的加锁时机有什么不同？

### M-059. `SKIP LOCKED` 和 `NOWAIT` 怎么用？给出"任务队列认领"的应用模式。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **`NOWAIT`**：拿不到锁立刻返回错误（errno 3572 `ER_LOCK_NOWAIT`），不等待。适合"抢不到就跳过"的场景。
  2. **`SKIP LOCKED`**：拿不到锁就**跳过被锁的行**继续处理下一行。MySQL 8.0 支持。
  3. **任务队列模式**（多消费者抢任务）：
     ```sql
     BEGIN;
     SELECT id, payload FROM task_queue
     WHERE status = 0
     ORDER BY id
     LIMIT 1
     FOR UPDATE SKIP LOCKED;
     -- 处理
     UPDATE task_queue SET status = 1 WHERE id = ?;
     COMMIT;
     ```
     多个消费者并行跑，**不会互相阻塞**，也不会重复处理同一行。
  4. **为什么这比"用 Redis 队列"更适合 DB 任务**：不需要引入额外组件；事务保证了"认领 + 处理状态"原子；不需要处理 ack/重投。
  5. **代价**：`SKIP LOCKED` 会跳过正在被处理的行，如果任务失败需要靠 `status` 字段的**超时重置**机制兜底（如 `status=1 AND updated_at < NOW()-5min` 重新可领）。
  6. **对比 `NOWAIT`**：队列场景用 `SKIP LOCKED`；"必须拿到，否则报错"的场景用 `NOWAIT`。
- **追问**：如果消费者处理到一半崩溃了，任务会怎样？你的方案怎么保证它最终会被重新处理？

### M-060. 自增锁的三个模式有什么区别？本环境实测是 mode 2，这对高并发插入意味着什么？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **mode 0（Traditional）**：每条 INSERT 持表级自增锁到语句结束；并发插入被完全串行化。
  2. **mode 1（Consecutive，MySQL 8.0 默认）**：对**行数可预知**的语句（如 `INSERT ... VALUES` 多行）批量预分配连续 ID，锁持有到语句结束；`INSERT ... SELECT` 行数未知，退化为逐行分配。
  3. **mode 2（Interleaved，MySQL 9.x 的默认值）**：用轻量互斥锁逐个分配，**并发度最高**；但自增 ID 的分配**不再具有"事务回滚可回收"的语义**（回滚会留下 ID 空洞），且 **MySQL 8.0 起 mode 2 被标记为 deprecated**（9.x 虽作为默认，但仍在废弃路径上，迁移时要检查兼容性）。
  4. **本环境实测**：`SELECT @@innodb_autoinc_lock_mode;` = **2**（MySQL 9.2.0 的默认行为；网上大量文章说默认是 1，是 8.0 的情况——**这就是"别背默认值"的典型**）。
  5. **对高并发插入的影响**：mode 2 的轻量锁在极高并发下仍是一个**全局竞争点**，但比 mode 0/1 的表级锁好很多；真正的瓶颈往往在 binlog 组提交和 redo fsync 上，而不是自增锁。
  6. **实践**：如果观察到自增锁竞争（`SHOW ENGINE INNODB STATUS` 的 SEMAPHORES 段），可临时切到 mode 1 观察差异；但**注意 mode 2 的废弃状态**，长期方案是改用应用层发号器（雪花 / 号段）。
- **追问**：为什么说 mode 2 "并发最高"，但它不是 8.0 的默认？8.0 为什么不选它？

### M-061. 怎么读 `performance_schema.metadata_locks`？给出一条完整的 MDL 阻塞诊断 SQL。
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **关键列**：`OBJECT_TYPE`（TABLE）、`OBJECT_NAME`、`LOCK_TYPE`（SHARED / SHARED_WRITE / EXCLUSIVE）、`LOCK_STATUS`（GRANTED / WAITING）、`OWNER_THREAD_ID`。
  2. **诊断思路**：找出所有 `LOCK_STATUS='WAITING'` 的行 → 它们是**等待者**；再通过 `OWNER_THREAD_ID` → `performance_schema.threads` → `PROCESSLIST_ID` 找到**持有者**。
  3. **典型现场**：`ALTER TABLE users`（X，等待中）+ 一堆 `SELECT`（SHARED，GRANTED，因为前面那个长查询还持着 S 锁）+ 一堆 `SELECT`（SHARED，WAITING，排在 ALTER 后面）→ 这就是"一个慢查询拖死全表"的证据链。
  4. **完整 SQL**：
     ```sql
     SELECT ml.OBJECT_NAME, ml.LOCK_TYPE, ml.LOCK_STATUS, ml.OWNER_THREAD_ID,
            t.PROCESSLIST_ID, t.PROCESSLIST_USER, t.PROCESSLIST_TIME, t.PROCESSLIST_INFO
     FROM performance_schema.metadata_locks ml
     LEFT JOIN performance_schema.threads t ON t.THREAD_ID = ml.OWNER_THREAD_ID
     WHERE ml.OBJECT_TYPE='TABLE' AND ml.OBJECT_NAME IN ('users','orders');
     ```
  5. **兜底**：实在查不动就直接 `SHOW FULL PROCESSLIST;` 找 `State` 是 `Waiting for table metadata lock` 的会话并 `KILL`。
  6. **预防**：`SET GLOBAL lock_wait_timeout = 5;`（默认 31536000 秒）。
- **追问**：`metadata_locks` 里的锁和 `data_locks` 里的锁能同时持有吗？它们之间会不会互相等待？

### M-062. 为什么一个事务的 `SELECT ... WHERE id BETWEEN ? AND ? FOR UPDATE` 会挡住别人的批量 INSERT？现场与解法。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **机理**：RR 下范围查询加**临键锁**，锁住的是 `(1, 100]` 这样的**闭区间 + 前置间隙**，区间内不允许插入。任何落在这个区间的新 id 都要等。
  2. **为什么批量 INSERT 特别容易被挡**：批量插入通常带自增主键或有序 id，会连续落在被锁区间里 → 整批卡住，一条都插不进去。
  3. **更糟的情况**：锁的区间**自动扩大**——每次插入都会在 supremum 附近再加一个间隙锁，范围逐步向上蔓延。
  4. **现场特征**：`SHOW PROCESSLIST` 里一个会话 `State = "Waiting for ..."` 或应用侧大量 `Lock wait timeout exceeded`；`performance_schema.data_lock_waits` 能看到等待关系。
  5. **解法（按代价排序）**：
     - ① **统一加锁顺序 + 缩小锁范围**：改成按主键**点查**（`WHERE id = ?`），点查是记录锁，不挡插入；
     - ② **把校验与修改合并成一条原子 UPDATE**：`UPDATE ... WHERE id BETWEEN ? AND ? AND status = 0`（避免先 SELECT 再 UPDATE 的两段式加锁）；
     - ③ **降到 RC**：RC 下范围查询只用记录锁，不挡插入（代价是接受幻读）；
     - ④ **错开批量插入的 id 区间**（不现实，一般不用）；
     - ⑤ **缩短事务**，减少持锁窗口。
  6. **本质**：**"先查一批再改一批"是分布式系统里最容易制造大锁范围的写法**，应改成单条原子 SQL。
- **追问**：为什么"点查 + 循环更新"在大批量场景下也可能比一条范围 UPDATE 更差？

### M-063. InnoDB 的行锁是排队还是抢占？公平性如何？会饿死吗？
- **难度**：★★★☆☆　**频率**：低
- **参考答案要点**：
  1. **排队（不抢占）**：等待中的事务按请求锁的顺序排队，InnoDB 有一个**锁队列**（`lock_sys` 里的 `lock queue`），同一条记录上的多个请求形成队列，先来先服务。
  2. **队列顺序**：同一个事务多次请求同一条记录时，会合并成一个请求（不重复入队），避免自己把自己卡住。
  3. **阻塞范围**：等待 X 锁的事务会阻塞其后所有请求该行的 S/X 锁的事务——**即使那些请求本来可以与当前持有者兼容**（InnoDB 的队列是"记录级"的，一个事务的队列头部在等 X 锁时，后面的 S 锁请求也要等）。这是 InnoDB 与某些数据库"不兼容请求可越过"策略的差别。
  4. **不会饿死**：只要持锁事务最终提交或回滚，队列就会推进。但持锁事务如果长期不结束（长事务），后面的全部饿死。
  5. **与死锁检测的关系**：排队遇到环 → 死锁 → 检测器打破环，选牺牲者。
  6. **实践含义**：**长事务是锁队列的头号杀手**；同时这也是为什么"锁等待超时"（1205）比死锁（1213）更常见。
- **追问**：如果持锁事务被 kill 了，等待队列会怎样？

### M-064. 库存只有 1 件时，上万请求同时抢购，锁排队导致吞吐极低。给出三种治理方案并比较它们的吞吐上限。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **问题本质**：所有请求竞争**同一行**，事务的吞吐上限 = 1 / 单次事务耗时（如 1ms）≈ 1000 TPS，且排队长度决定了延迟（1 万请求排队 = 10 秒延迟）。
  2. **方案 1 —— 库存分段**：把 100 件库存拆成 10 行各 10 件，随机挑一行扣减（`UPDATE stock SET quantity=quantity-1 WHERE id=? AND quantity>=1`，失败换下一行）。**并发度提升 10 倍**，代价是库存碎片（可能卖得不够均匀，需要"碎片回收"逻辑）。
  3. **方案 2 —— 队列削峰**：请求入队（Redis List/Stream），由少量消费者串行扣减。**吞吐上限仍然是单行处理速度**，但请求方变成"排队等待"而非"长时间持锁等待"，且可以在队列层做限流与削峰；延迟依然存在。
  4. **方案 3 —— Redis 预扣减 + 异步落库**：用 Lua 脚本在 Redis 里原子扣减库存，把并发压力挡在 DB 之外；DB 只做最终落库。**吞吐上限是 Redis 的单线程吞吐（十万级 TPS）**，代价是引入缓存与 DB 的一致性问题、Redis 故障时库存丢失、需要库存回滚与对账机制。
  5. **方案 4 —— 乐观队列/无锁化**：用 CAS（`UPDATE ... WHERE version=?`）或 Redis DECR 原子扣减，把"排队"换成"快速失败 + 重试"，在下游有重试能力时吞吐更高但无效请求消耗更多。
  6. **比较表**：分段 → 并发度线性提升、库存碎片；队列 → 延迟不变但平滑、可削峰；Redis 预扣 → 吞吐最高、一致性代价最大。**没有银弹，取决于瓶颈是 DB 还是入口 QPS。**
- **追问**：如果要求"先到先得、绝不能超卖、且失败率极低"，你会选哪个？为什么？

---

## 六、日志与崩溃恢复

### M-065. redo / undo / binlog 三者的分工、物理与逻辑、幂等性、生命周期，给出对照表。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **redo（物理日志）**：记录"某个数据页的某个偏移从什么字节改成什么字节"。用于**崩溃恢复**，靠 LSN 判断是否需要重放（幂等），**循环写**，空间由 checkpoint 回收。
  2. **undo（逻辑日志）**：记录"怎么撤销这个操作"（逆操作）。用于**事务回滚**和**MVCC 版本链**，**不幂等**，追加写，由 purge 按 read view 回收。
  3. **binlog（Server 层逻辑日志）**：记录**数据变更事件**（statement / row / mixed）。用于**主从复制**和**PITR**，追加写、按时间或大小过期清理。
  4. **层级差异**：redo 在 **InnoDB 引擎层**（只对 InnoDB 有效）；binlog 在 **Server 层**（对所有引擎统一，是复制的唯一数据来源）；undo 在 InnoDB 层。
  5. **生命周期差异**：redo 空间固定（循环）；undo 与 read view 绑定（长事务卡住回收）；binlog 靠 `binlog_expire_logs_seconds`（本机 2592000 秒 = 30 天）滚动删除。
  6. **为什么需要三个**：redo 解决"崩溃不丢已提交数据"；undo 解决"回滚 + 并发读"；binlog 解决"复制 + 时间点恢复"。**redo 不能代替 binlog**（redo 不能跨实例重放，格式也不适合），**binlog 不能代替 redo**（binlog 是逻辑的，回放代价高且无法保证事务原子性）。
- **追问**：为什么说"binlog 是复制的唯一数据来源"？能不能基于 redo 做复制？

### M-066. WAL（Write-Ahead Logging）是什么？为什么必须先写日志再写数据页？没有它会怎样？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **定义**：脏页刷盘前，对应的 redo **必须先落盘**。
  2. **核心收益**：**提交延迟与数据量解耦**。提交只需要刷日志（顺序写，吞吐高），不需要刷数据页（随机写，代价高）。
  3. **没有 WAL 的两种后果**：① 要么提交时同步刷所有脏页（大事务提交要几十秒，吞吐极低）；② 要么先返回成功再写数据页（崩溃丢数据）。
  4. **顺序写 vs 随机写**：即使 SSD，顺序写吞吐仍显著高于随机写；日志是追加写，天然顺序。
  5. **注意**：WAL 不等于"只写 redo 就够了"——数据页可以滞后，崩溃时靠 redo 重放补齐。
  6. **参数体现**：`innodb_flush_log_at_trx_commit=1` 保证每次提交 redo 都 fsync，这就是 WAL 的"日志先落盘"环节。
- **追问**：binlog 也有 WAL 性质吗？MySQL Server 层写 binlog 的顺序和 InnoDB 写 redo 的顺序是怎么协调的？

### M-067. 两阶段提交解决什么问题？完整推演 P1~P6 六个崩溃点，并说明为什么恢复时以 binlog 为准。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **解决什么**：redo（引擎层）与 binlog（Server 层）是**两个独立的持久化点**，必须保证它们对同一个事务的记录**要么都成功要么都失败**，否则主从会分叉且无法自动修复。
  2. **P1~P6**：P1 写 redo PREPARED → P2 刷 redo → P3 写 binlog → P4 刷 binlog → P5 写 redo COMMIT → P6 释放锁。
  3. **关键崩溃点 A（P2 之后、P4 之前）**：redo 是 PREPARED，binlog **没有**完整事务 → 恢复时**回滚** → 主库回滚、binlog 无、从库无 → 三方一致。
  4. **关键崩溃点 B（P4 之后、P5 之前）**：redo 是 PREPARED，binlog **有**完整且 XID 匹配的事务 → 恢复时**提交** → 主库有、binlog 有、从库有 → 三方一致。
  5. **为什么以 binlog 为准**：binlog 已经流出去，下游（从库 / 订阅方 / 备份）可能已消费。主库单方面回滚会造成**分叉**，而分叉无法自动修复。**跟随 binlog 是把不一致概率降到最低的策略。**
  6. **反证**：去掉 2PC（先写 redo COMMIT 再写 binlog），在 P5 后 P3 前崩溃 → 主库有数据、binlog 没有 → **从库缺数据**，无法自愈。这就是 2PC 的必要性。
  7. **注意 `sync_binlog=0` 的风险点**：P3 后 P4 前崩溃时，若只是 MySQL 进程崩溃，page cache 还在 → binlog 还在 → 提交；若 OS 崩溃，page cache 丢失 → 回滚。
- **追问**：如果 binlog 是 MIXED/STATEMENT 格式，XID 匹配还成立吗？恢复逻辑有什么不同？

### M-068. checkpoint 是什么？它靠什么推进？和 redo 循环写是什么关系？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **定义**：checkpoint 是一条水位线——**LSN 小于它的所有脏页都已刷盘**，因此对应的 redo 也不再需要保留。
  2. **推进条件**：① Buffer Pool 中脏页比例超过 `innodb_max_dirty_pages_pct`；② checkpoint age（`trx_rseg_history_len` 类指标）超过 `innodb_checkpoint_age`；③ **redo 空间紧张**；④ 实例关闭或重启时做一次完整 checkpoint。
  3. **与循环写的关系**：redo 是固定大小的循环文件（如本机 `innodb_redo_log_capacity=64M`），只能保留 checkpoint 之后的部分。**checkpoint 推进 = 回收 redo 空间**。
  4. **空间不够时的后果**：InnoDB 被迫**强制推进 checkpoint**，即强制刷脏页，用户线程被迫等待 → 表现为**写入抖动**（平时很快，突然卡一下）。这是判断 redo 容量是否够用的重要信号。
  5. **redo 容量调优**：调大 `innodb_redo_log_capacity` 能减少 checkpoint 频率（写抖动更少），但**崩溃恢复时间变长**（要重放更多 redo）。这是一个必须显式权衡的取舍。
  6. **观测**：`SHOW ENGINE INNODB STATUS` 的 "Log" 段看 `Latest checkpoint LSN` 与 `Last redo log file no.`；`information_schema.INNODB_METRICS` 里 `log_checkpoints` / `log_checkpoint_age`。
- **追问**：checkpoint 期间用户提交的事务会阻塞吗？为什么大 redo 容量能提升写入吞吐？

### M-069. binlog 的三种格式如何取舍？`binlog_row_image` 又是什么？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **STATEMENT**：记录 SQL 语句。体积小，但要求语句在从库重放时结果一致——遇到 `NOW()`、`RAND()`、`UUID()`、`DELETE ... LIMIT`（无序）、`INSERT ... SELECT`（并发写）时结果会与主库不同 → **主从数据不一致**。
  2. **ROW**：记录行的**前后镜像**，重放是"按主键覆盖"的语义，**天然幂等**。代价是日志体积变大（`UPDATE` 一行 10 个字段，会记录 before image + after image）。
  3. **MIXED**：默认用 STATEMENT，遇到不安全语句自动切到 ROW。8.0 的默认仍是 ROW（本机实测 `binlog_format=ROW`）。
  4. **ROW 的额外要求**：表**必须有主键**，否则从库定位不到行（见 M-008），且无法并行回放。
  5. **`binlog_row_image`**：控制 Row Event 里记录多少列。`FULL`（默认）记录全部列；`MINIMAL` 只记录主键和被修改的列 → 日志显著变小，但**依赖 CDC 的下游（Canal/Debezium）解析能力更强**，且从库要做列缺失补齐。
  6. **与 PITR 的关系**：PITR 依赖 binlog 重放，ROW 格式可以精确重放到任意时刻；STATEMENT 在非确定性函数场景无法精确重放。
- **追问**：改成 `binlog_row_image=MINIMAL` 后，误操作恢复时有什么影响？

### M-070. `innodb_flush_log_at_trx_commit` 与 `sync_binlog` 的四种组合：丢失窗口、吞吐、适用场景。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **`innodb_flush_log_at_trx_commit`**（redo）：`1`=每次提交写+fsync；`2`=每次提交写进 OS page cache，由 OS 决定刷盘；`0`=每秒由后台线程写并 fsync。
  2. **`sync_binlog`**（binlog）：`1`=每次提交 fsync；`N`=每 N 次事务 fsync；`0`=交给 OS。
  3. **四种组合**：
     - **1/1**：MySQL 进程崩溃零丢失，OS 崩溃也零丢失；代价是提交路径上两次 fsync 串行，吞吐上限 ≈ 1/(2×fsync 时间)。**金融级默认。**
     - **1/N**：redo 严格，binlog 最多丢 N 个事务；吞吐提升明显。
     - **2/N**：MySQL 崩溃不丢，**OS 崩溃/断电最多丢约 1 秒**；吞吐最高。**只有在有电池缓存（BBU / RAID 卡 / 带掉电保护的云盘）时才可接受。**
     - **0/N**：最不安全，只适合可重放的数据（能从上游重新灌）。
  4. **本环境实测**：`innodb_flush_log_at_trx_commit=1` / `sync_binlog=1`（最强持久性配置）。
  5. **工程建议**：**不要为了跑分改这个参数**。要用 2/N 就必须配套掉电保护硬件，并把"RPO ≤ 1s"写进 SLA。
  6. **观测**：用 `SHOW GLOBAL STATUS LIKE 'Innodb_os_log_fsyncs';` 看实际 fsync 次数，用它算真实提交 TPS 上限。
- **追问**：为什么"组提交"能让 1/1 配置的吞吐也上去？它是在牺牲持久性吗？

### M-071. 组提交是什么？为什么能提升吞吐？它的实现机制和边界？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **问题**：fsync 是昂贵的物理操作且全局串行 → 无组提交时 TPS 上限 = 1/fsync 时间（本机若 fsync 1ms，上限就是 1000 TPS），**加并发连接数没用**。
  2. **做法**：把多个事务的日志攒成一批，一次 fsync 让这批一起生效 → 吞吐提升接近批大小倍数。
  3. **redo 侧机制**：**leader / follower**。第一个到达的线程成为 leader 负责 fsync，其余 follower 等待；leader 完成后**比较 LSN**——如果 follower 的 LSN 已经 ≤ leader 刷到的 LSN，就说明自己的日志也已经在盘上，直接返回。
  4. **binlog 侧机制**：**flush / sync / commit 三阶段**。多个线程可以同时进入 flush 阶段写 binlog，然后 leader 统一 sync，最后统一 commit 响应客户端。
  5. **边界 1 —— 没有并发就没有组提交**：批量大小由并发度决定，单连接串行提交时批大小恒为 1。
  6. **边界 2 —— 调参**：`binlog_group_commit_sync_delay` 控制 leader 等 follower 的时间；太大降低单批实时性，太小则批太小。**最优值必须压测找**。`binlog_group_commit_sync_no_delay_count` 控制攒够 N 个就不再等。
  7. **不牺牲持久性**：组提交只改变"几次 fsync 覆盖多少事务"，`1/1` 配置下每个事务仍然在自己的 fsync 之后才返回。
- **追问**：如果 leader 在 fsync 期间挂掉会怎样？follower 怎么办？

### M-072. 崩溃恢复期间数据库可用吗？恢复时间取决于什么？redo 容量调大的双刃剑？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **不可用**：恢复期间实例不对外服务（要先完成 redo 重放和未提交事务回滚，才能启动接受连接）。
  2. **恢复时间 ≈ 重放 redo 的时间 + 回滚未提交事务的时间**。redo 量取决于"最后一次 checkpoint 之后有多少脏页"和"redo 本身有多大"。
  3. **redo 容量调大**：checkpoint 间隔变长 → **崩溃时需要重放的 redo 更多** → 恢复更慢；但平时 checkpoint 更少 → 写抖动更少、吞吐更高。**这是一个明确的取舍，不是免费的性能优化。**
  4. **另一个影响恢复时间的因素**：脏页数量。`innodb_max_dirty_pages_pct` 调低 → 脏页少 → 恢复快，但 fsync 更频繁 → 吞吐低。
  5. **实践**：恢复时间是**分钟级**的，所以生产上真正保障可用性的手段是**主从 HA**——把"恢复期不可用"缩短到秒级（切换到从库）。备份恢复是最后手段。
  6. **观测**：`SHOW ENGINE INNODB STATUS` 的 "InnoDB Recovery" 段能看到重放进度。
- **追问**：一个 1TB 的库，redo 容量 64M 和 4G 分别意味着什么样的恢复时长量级？

### M-073. MySQL 8.0 为什么把复制元数据从文件改成表？
- **难度**：★★★☆☆　**频率**：低
- **参考答案要点**：
  1. **旧方式**：`master.info` / `relay-log.info` 是**普通文件**，更新不是事务性的——进程崩溃可能写坏文件，只能靠人工修复。
  2. **新方式**：改成 `mysql.slave_master_info` / `mysql.slave_relay_log_info` 系统表（元数据表），写入走 InnoDB 事务 → **原子性、崩溃安全**。
  3. **附带好处**：① 备份 `mysql` 库时会自动包含复制元数据；② 可以用 SQL / `performance_schema.replication_*` 表做监控告警；③ 多源复制场景下多个文件会冲突，表结构能统一管理。
  4. **文件模式已被移除**：8.0.23 曾把变量统一为 `source_info_repository`，但 **8.4 起整个文件模式机制被移除**；**9.2 实测 `SHOW VARIABLES LIKE '%info_repository%'` 返回 0 行** → 复制元数据**固定存系统表**，没有开关可切。
  5. **观察**：`SELECT * FROM mysql.slave_master_info\G` 与 `performance_schema.replication_connection_status`。
  6. **注意**：本机 MySQL 9.2 已完全使用表形式，**9.2 的表名是 `mysql.slave_master_info` / `mysql.slave_relay_log_info` / `mysql.slave_worker_info`**（8.0 里叫 `source_log_info` / `relay_log_info` / `replica_log_info`——那几个名字在 9.x 不存在），`SHOW REPLICA STATUS` 的数据都来自这些系统表。
（已按 9.2 实测修正）
- **追问**：元数据改成表之后，做备份时有什么新的注意点？

### M-074. redo 和 binlog 的写入顺序如果反过来会怎样？MySQL 用什么机制保证它们的原子性？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **正确顺序**：redo PREPARED → 刷 redo → 写 binlog → 刷 binlog → redo COMMIT。这正是两阶段提交（见 M-067）。
  2. **如果先写 binlog 再写 redo**：崩溃在中间 → binlog 有、redo 没有 → 主库回滚（数据没了），但 binlog 已发出 → **从库多出数据** → 主从分叉，无法自动修复。
  3. **如果先写 redo COMMIT 再写 binlog**：崩溃在中间 → 主库有数据、binlog 没有 → **从库缺数据** → 同样分叉。
  4. **保证机制**：Server 层在写 binlog 前后通过 `ha_prepare` / `ha_commit` 回调与 InnoDB 协调（`binlog` 与 `innodb` 引擎的 XA 交互）；MySQL 内部实现上表现为**事务在 binlog 与引擎之间的协调**，外部观察到的就是"redo PREPARED → binlog → redo COMMIT"三段。
  5. **注意**：这不是标准的分布式 2PC 协调者角色，而是**同一个进程内的两阶段**，所以没有协调者单点问题，性能开销也比跨进程的 XA 小得多。
  6. **工程含义**：因为 binlog 是复制的唯一来源，**binlog 的完整性 = 主从一致性的底线**；这也是为什么 `sync_binlog=1` 是生产默认。
- **追问**：如果把 binlog 关掉（`skip_log_bin`），两阶段提交还有必要吗？redo 的 PREPARED 状态怎么处理？

---

## 七、主从复制与高可用

### M-075. 主从复制的完整链路和三个线程是什么？IO/SQL 分离的意义在哪？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **主库 Binlog Dump Thread**：每个从库一个连接一个线程，负责读取 binlog 并推送。
  2. **从库 Receiver（IO Thread）**：接收 binlog 并写入**relay log**（从库自己的本地日志）。
  3. **从库 Applier（Coordinator + SQL Workers）**：读 relay log 并重放。
  4. **IO/SQL 分离的意义**：**接收速率与重放速率解耦**。重放慢（比如大事务）只会造成延迟，**不会造成 binlog 丢失**——因为 relay log 已经落盘了。
  5. **为什么中间要有 relay log**：① 从库可以离线保存还没应用的事件，主库不必等从库；② 从库崩溃重启后从 relay log 继续回放；③ 支持"从库重新拉取"而不必打扰主库。
  6. **观察**：`SHOW REPLICA STATUS\G` 在从库上看 `Replica_IO_Running` / `Replica_SQL_Running` / `Relay_Log_File`；主库上 `SHOW PROCESSLIST` 能看到 dump 线程。**9.2 的位点列名是 `Relay_Source_Log_File` / `Exec_Source_Log_Pos`**（8.0 的 `Relay_Master_Log_File` / `Exec_Master_Log_Pos` 在 9.x 已改名）；**看主库 binlog 位点要用 `SHOW BINARY LOG STATUS`**——`SHOW MASTER STATUS` 在 8.4 被取代、9.x 已移除，本环境实测报 `ERROR 1064 (42000) ... near 'MASTER STATUS'`。
- **追问**：relay log 是什么格式？和 binlog 完全一样吗？能不能直接用 binlog 工具解析它？

### M-076. GTID 解决了什么问题？`Executed_Gtid_Set` 怎么用来比较两个从库谁更完整？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **解决的问题**：故障切换时的**位点定位**。基于位点（binlog 文件名 + offset）时，从库指向新主需要人工推算，极易出错；GTID 用"我执行过哪些事务"的集合自动求差。
  2. **附带好处**：自动跳过已执行事务、复制拓扑重构更灵活（换主、从库级联）、`SOURCE_AUTO_POSITION=1` 一行搞定。
  3. **组成**：`server_uuid:transaction_id`（server_uuid 是实例 UUID，transaction_id 是实例内递增号），集合用区间压缩表示。
  4. **比较方法**：`Executed_Gtid_Set` 是**集合包含关系**而非大小关系。正确的比较是"**B 的集合是否包含 A 的集合**"，用 `GTID_SUBSET(set1, set2)` 判断。
  5. **三个 GTID 变量**：`gtid_executed`（本实例已执行的）、`gtid_purged`（已执行但已从 binlog 中清理掉的）、`gtid_owned`（本实例正在执行、尚未提交或已提交但未写入 gtid_executed 的）。
  6. **限制**：`enforce_gtid_consistency=ON`（本机实测 ON）会禁止 `CREATE TABLE ... SELECT`、临时表、RANDOM() 等不安全操作；且 GTID 是**全局唯一**的，不能在数据迁移后随意改写。
- **追问**：GTID 和 binlog 位点（文件名 + offset）能同时用吗？把一台已有的位点复制的主库改成 GTID 模式要注意什么？
### M-077. 主从延迟的成因排序是什么？各自怎么验证？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **排序（从常见到少见）**：① **无主键表**（头号杀手）；② **大事务**（第二大杀手）；③ 并行度不足；④ 单线程回放瓶颈 / 磁盘慢；⑤ 从库硬件配置低于主库；⑥ 主库上有长事务持有锁导致从库回放等待。
  2. **无主键的验证**：`SHOW CREATE TABLE t;` 看有没有主键；ROW 格式下从库要逐行比对定位，复杂度 O(n) → O(n²)。
  3. **大事务的验证**：`SELECT trx_id, trx_rows_modified, TIMESTAMPDIFF(SECOND,trx_started,NOW()) FROM information_schema.INNODB_TRX;` 找 `trx_rows_modified` 很大的事务；主库上 `SHOW PROCESSLIST` 看长事务。
  4. **并行度的验证**：`SHOW REPLICA STATUS\G` 看 `Replica_SQL_Running_State`；`SELECT * FROM performance_schema.replication_applier_status_by_worker;` 看各 worker 的状态与线程；`replica_parallel_workers`（本机 4）、`replica_parallel_type`（本机 LOGICAL_CLOCK）。
  5. **硬件的验证**：对比主从的 `SHOW GLOBAL STATUS` 里 `Innodb_buffer_pool_read_requests` / `Innodb_data_reads`、磁盘 IOPS、`Threads_running`。
  6. **治理优先级**：**补主键 → 拆大事务 → 调并行度 → 升级从库硬件 → 中间件延迟路由 → 关键读走主库**。**顺序不能乱：前两项成本最低、收益最大。**
- **追问**：为什么"无主键表"能让从库延迟从秒级变成小时级？并行复制能救吗？

### M-078. `Seconds_Behind_Source` 准吗？应该看哪些指标？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **不准确**，只是一个**估算**。它基于"IO 线程已接收到的位点"与"SQL 线程已应用到的位点"的差值推算时间。
  2. **不准的两种表现**：① 主库没有活跃事务时它可能显示 0，但 relay log 里还堆着未应用的事件（**实际有延迟**）；② 大事务回放时它可能显示得离谱（回放中位点不前进）。
  3. **更可靠的指标**：
     - `SHOW REPLICA STATUS\G` 的 `Replica_SQL_Running_State`（是 "Applying of many events" 还是 "Waiting for ..."）；
     - `performance_schema.replication_applier_status_by_worker`（每个 worker 的 `LAST_APPLIED_TRANSACTION` 与 `APPLYING_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP`）；
     - `performance_schema.replication_applier_status_by_coordinator` 的 `Retrieved_Gtid_Set` 与 `Applied_Gtid_Set` 的差集；
     - 主从**心跳表**（主库定期更新一行带时间戳，从库对比差值）——这是业务侧最稳的做法。
  4. **本机可直接验证**：`mysql -h 127.0.0.1 -P 3308 -u root '-proot123456' -e "SHOW REPLICA STATUS\G"`。
  5. **告警设计**：延迟超阈值时**把该从库从读写分离池中摘除**（中间件的 health check 必须包含延迟检查）。
  6. **注意**：半同步解决的是**丢数据**，**不解决延迟**，两者不要混为一谈。
- **追问**：心跳表方案要怎么设计才能避免"主从时钟不同步"带来的误判？

### M-079. 并行复制有哪几种类型？为什么大事务不能并行拆分？`replica_preserve_commit_order` 有什么用？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **三种类型**：`DATABASE`（按库分发，不同库的表可以并行，但同一张表不能）、`LOGICAL_CLOCK`（按"组提交"的时间戳依赖关系分发，**同一组内可以并行**）、`WRITE_SET`（按行级冲突检测分发，冲突最少的并行度最高；MySQL 8.0.27 起标记 deprecated，后续版本可能移除）。
  2. **并行粒度是"事务"不是"行"**：**一个大事务内部不能被并行拆分**。所以 4 个 worker 面对一个 100 万行的事务时，也只能有 1 个在回放，其余 3 个空闲（后续事务依赖它，不能越过）。
  3. **结论**：**大事务导致的延迟调并行度解决不了，只能拆事务。**
  4. **`replica_preserve_commit_order`**：默认开启，保证**从库上的提交顺序与主库一致**。副作用：某些情况下会**降低并行度**（为了保序，worker 需要等待）。关掉它能提高吞吐，但会破坏"从库上事务提交顺序 = 主库顺序"这个重要语义（影响依赖顺序的业务，比如 `SELECT ... FOR UPDATE` 的可见性）。
  5. **本机配置**：`replica_parallel_workers=4`、`replica_parallel_type=LOGICAL_CLOCK`、`replica_preserve_commit_order` 默认 ON。
  6. **调参建议**：先确认主键齐全、没有大事务，再谈调并行度；否则调了也没用。
- **追问**：为什么"保序"和"高并行"是一对矛盾？有没有折中方案？

### M-080. 半同步复制保证了什么、没保证什么？和 `WAIT` 命令有什么区别？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **保证了**：至少 N 个从库**收到 binlog 并写入 relay log** 后，主库才向客户端返回提交成功 → 主库物理故障时已提交数据基本不会丢（把异步复制"可能丢最后几秒"降到"几乎不丢"）。
  2. **没保证**：① 从库**已重放**（延迟依然存在）；② **无从库连接时自动降级为异步**（要监控降级次数）；③ **超时后降级**；④ 主库返回成功后主库自身宕机，数据仍可能只存在于从库（此时要把从库提升为主库）。
  4. **超时降级的监控**：8.0.26+ 用 `rpl_semi_sync_source_no_tx`（历史上是 `rpl_semi_sync_master_no_tx`）等状态变量看降级次数，**这个值必须告警**。
  5. **`WAIT N timeout` 命令**：客户端在**事务提交之后**主动等待 N 个从库确认，**比半同步更灵活**（可以按业务重要性分级：核心交易用 WAIT 3，可靠性不高的用 WAIT 1），而且**不会在主库端引入额外延迟路径**（代价是 WAIT 本身要阻塞客户端）。
  6. **`WAIT` 的局限**：它是**客户端侧的等待**，如果客户端超时返回成功，从库可能还没确认；且 `WAIT` 只保证 relay log 落盘，不保证已回放。
  7. **现代实践**：MySQL 8.0 之后半同步被弱化，很多团队改用**异步复制 + 强一致路由（关键读走主库）+ 延迟监控 + 定期备份**，因为半同步的实际吞吐损失往往被高估。
- **追问**：半同步降级成异步时你怎么发现？降级计数这个状态变量具体看哪几个？怎么把它做成告警？
### M-081. 读写分离有哪 5 个坑？中间件层面分别怎么解？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **坑 1 —— 读到旧数据**（从库延迟）：解法是**延迟阈值路由**——心跳检测复制延迟，超阈值的从库自动摘除出读池。
  2. **坑 2 —— 写完立刻读不到**（同一请求的读落到了从库）：解法是**写后读一致性**——① 同一连接的读强制走主库；② 按用户/session 路由（粘性）；③ 写后带 token，读时带上 token 强制走主库（本环境可用 `message_log` 或一个 `version` 标记）。
  3. **坑 3 —— 主从切换瞬间的连接风暴**：中间件需要**故障摘除 + 快速重连 + 连接池预热**；应用侧要能容忍重试。
  4. **坑 4 —— 事务跨主从**：事务必须**整体路由到同一节点**（中间件按事务边界识别，常见做法是事务开始时绑定节点）。
  5. **坑 5 —— 延迟从库被当成健康节点**：心跳检查必须**包含复制延迟**，不能只做 TCP 探活。
  6. **额外坑 6 —— 从库的读一致性级别**：从库上跑快照读时，read view 反映的是从库自己的回放进度，业务上要理解"从库读到的是从库视角的某个时间点"。
- **追问**：如果业务允许"读旧数据"，但不能接受"写完读不到"，你会怎么设计路由？

### M-082. 设计一次完整的主库故障切换流程，并说明为什么回滚能力依赖旧主快照。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **T+0 检测与摘除**：中间件心跳连续失败 → **先把旧主从 hostgroup 标记为 SHUNNED（停止发送新查询）**，再继续探测。**这一步防脑裂，必须先做。**
  2. **T+5s 选新主**：对所有候选从库执行 `SHOW REPLICA STATUS\G`，**按 `Executed_Gtid_Set` 的包含关系选**（用 `GTID_SUBSET`），不是按"延迟小"；再比较复制状态与资源。
  3. **T+8s 补齐**：在新主上 `STOP REPLICA;` 停止其它方向的接收；等它把 relay log 应用完（确认 `Executed_Gtid_Set` 已包含从旧主收到的全部）。
  4. **T+10s 提升**：`RESET REPLICA ALL;` → `SET GLOBAL super_read_only = OFF;` → `SET GLOBAL read_only = OFF;`（**从库的 `read_only` 与 `super_read_only` 必须两个都关才能写**：本环境从库默认 `super_read_only=ON` + `read_only=ON`，**只关一个会出现"切换完成但业务全部写入失败"**。另外 `super_read_only` **不是 `offline_mode` 的改名**——8.0.26 没有这回事，两个变量现在并存、语义不同，`super_read_only` 这个名字一直有效）。
  5. **T+15s 重配其它从库**：`STOP REPLICA; RESET REPLICA ALL; CHANGE REPLICATION SOURCE TO SOURCE_HOST=..., SOURCE_AUTO_POSITION=1; START REPLICA;` —— 顺序必须是"**先停所有从库 → 提升新主 → 重配 → 启动**"。
  6. **T+20s 应用层切换**：中间件更新 hostgroup；应用做一次读写健康检查。
  7. **回滚能力**：切换前**必须保留旧主的磁盘快照/云盘快照**。没有快照就没有回滚——切换后如果发现选错新主或数据缺失，只能从快照恢复旧主再重来。**这是运维方案里最容易被忽略、代价最大的一步。**
  8. **数据丢失的诚实说明**：异步复制下"旧主最后几秒未同步的事务"**无法完全避免**，只能靠半同步降低概率。方案里必须写明 RPO。
（已按 9.2 实测修正：仍是 `super_read_only`，没有改名成 `offline_mode`；`read_only` 与 `super_read_only` 必须两个都关）
- **追问**：如果切换做到一半失败了（新主已提升、但旧主还没摘干净），这个中间态怎么收拾？
### M-083. 逻辑备份、物理备份、存储快照三种备份怎么选？对比 RTO / RPO / 一致性 / 业务影响。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **逻辑备份（`mysqldump`）**：导出 SQL 或转储格式。**优点**：跨版本/跨引擎可用、可只恢复部分表、体积小。**缺点**：恢复极慢（百万行级）、备份期间有事务开销、跨大实例很慢。
  2. **物理备份（XtraBackup / MySQL 8.0 的 `mysqlbackup`）**：拷贝数据文件 + redo。**优点**：恢复快（拷贝 + 少量 redo 重放）、备份窗口短。**缺点**：**版本敏感**（物理格式与实例版本强绑定，升级前后的兼容性要提前规划）、通常需要锁或短暂停顿。
  3. **存储快照（云盘快照 / LVM）**：秒级创建、几乎不影响业务。**缺点**：① **崩溃一致性而非事务一致性**——必须配合 binlog 才能做到 PITR；② 快照期间的写会丢失；③ 单快照是"某一时刻"，不是"一个事务"。
  4. **RTO / RPO**：逻辑备份 RTO 小时级、RPO 取决于 binlog 归档频率；物理备份 RTO 分钟级、RPO 秒级；快照 RTO 分钟级（恢复要拷贝数据）、RPO 取决于 binlog 归档频率。
  5. **组合方案（生产标准）**：**全量备份（物理或快照）+ binlog 连续归档 → 支持 PITR 到任意秒**。
  6. **关键指标**：备份必须**定期做恢复演练**（见 S-15），否则"备份文件在不在"和"能不能恢复"完全是两回事。
- **追问**：备份文件存在但从没验证过能恢复，算不算有备份？你的恢复演练应该怎么做、多久做一次？
### M-084. PITR 怎么实现？`mysqldump --single-transaction` 的原理与副作用是什么？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **PITR 链路**：① 用全量备份恢复到备份时刻 T0；② 用 `mysqlbinlog` 重放 T0 之后的 binlog 到目标时刻 T1（`--start-datetime` / `--stop-datetime` 或 `--start-position` / `--stop-position`）。
  2. **前提条件**：① binlog **完整保留**（`binlog_expire_logs_seconds` 本机 30 天，且要有独立的归档）；② binlog 是 **ROW 格式**（能精确重放）；③ `mysqlbinlog` 的时区与服务器一致（否则时间点会错位）；④ **全量备份必须与 binlog 序列对齐**（记录备份时刻对应的 binlog 文件名+offset 或 GTID 集合）。
  3. **`--single-transaction` 的原理**：在一个**一致性读事务**（MVCC 快照）内读完所有 InnoDB 表，**不加任何锁**，不阻塞写入。
  4. **副作用 1 —— 对 MyISAM 无效**（会锁表），非事务表无法保证一致性。
  5. **副作用 2 —— 阻塞 purge**：这个长事务持有 read view → purge 无法清理旧版本 → **备份期间 undo 膨胀**，对生产有影响。
  6. **副作用 3 —— 大实例备份窗口长**，期间 binlog 增长快（要有归档能力）。
  7. **现代替代**：8.0 的 `mysqlbackup` + `MySQL Enterprise Backup`，或物理备份工具（XtraBackup）+ binlog 归档。
- **追问**：`--single-transaction` 备份期间如果有人执行了 DDL 会发生什么？备份时刻和 binlog 序列怎么对齐？
### M-085. 延迟复制（`SOURCE_DELAY`）怎么用来救误删的数据？前提是什么？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **原理**：从库配置 `CHANGE REPLICATION SOURCE TO SOURCE_DELAY=3600;` → 从库**故意滞后 1 小时**应用 binlog → 误删操作发生后，从库上**还是 1 小时前的数据**。
  2. **操作流程**：① 停止该从库的复制；② 用 `SOURCE_SKIP`（8.0.23+）跳过误操作对应的 GTID；③ 用 `STOP REPLICA SQL_THREAD` 停在误操作之前；④ 从这个从库导出数据恢复。
  3. **前提 1 —— 误操作必须发生在延迟窗口内**。超过 1 小时就救不回来了，只能靠备份 + binlog 重放。
  4. **前提 2 —— 必须有一台从库专门做延迟从库**（生产上通常配 1~2 台 `SOURCE_DELAY=3600` 的"救援从库"，并**隔离**以免它延迟拖累业务）。
  5. **前提 3 —— GTID 可用**（`SOURCE_SKIP` 基于 GTID 集合）。
  6. **代价**：延迟从库上的数据是旧的，不能承接业务读；占资源；需要定期验证它还活着且延迟符合预期。
  7. **补充手段**：binlog 归档本身就是"任何时刻都能救"的手段——误删只是"某个 GTID 不要重放"，用 `mysqlbinlog` 按 GTID 排除重放到临时实例即可。
- **追问**：延迟从库的延迟是怎么实现的？它会不会因为落后太多而被主库强制断开？

### M-086. 什么是脑裂（split-brain）？怎么防护？为什么"先摘旧主再提新主"？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **脑裂的定义**：网络分区或误判导致**两个节点都认为自己是主库**，同时接受写入 → 数据分叉且无法自动合并。
  2. **成因**：① 主库只是"网络不通"而不是"真挂了"（比如机房网络抖动、慢查询导致心跳超时）；② 哨兵 quorum 设置过小（`quorum=1` 且有 3 个哨兵时，一个哨兵就能触发切换）；③ 人工强制切换未先摘旧主。
  3. **防护 1 —— quorum + majority**：客观下线需要 `quorum` 个哨兵达成一致，且真正的切换还需要**多数派**（`> N/2`）的哨兵授权。**少数派无法发起切换**，这是防脑裂的核心。
  4. **防护 2 —— 先摘旧主再提新主**：切换流程第一步就是**把旧主从可用列表中摘除**（ProxySQL 的 SHUNNED / VIP 漂移 / fencing）。摘不掉旧主就不允许提升新主。
  5. **防护 3 —— fencing token**：给每次主库身份变更加一个单调递增的 epoch 号，旧主恢复后发现自己的 epoch 落后，**主动拒绝写入**。这是防"旧主复活后继续写"的唯一可靠手段。
  6. **防护 4 —— GTID**：切到新主后，旧主重新上线时会因为 GTID 集合冲突而被拒绝（`STOP REPLICA` + `RESET REPLICA ALL`），能暴露问题但**不能阻止**旧主在被隔离期间继续写。
  7. **结论**：**脑裂防护靠"仲裁 + 摘除 + fencing"三层，缺一不可**；GTID 只能事后发现，不能事前阻止。

---

## 八、SQL 优化与 EXPLAIN
- **追问**：GTID 已经能检测出旧主和新主的数据冲突，为什么它不能阻止旧主继续写？fencing token 具体怎么落地？
### M-087. `EXPLAIN` 的各个字段逐一解释。哪些字段是"决策证据"，哪些只是"描述"？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **`id`**：查询块编号。`id` 相同 → 执行顺序从上到下；`id` 不同 → **值大的先执行**（子查询/派生表）。
  2. **`select_type`**：`SIMPLE` / `PRIMARY`（外层）/ `SUBQUERY` / `DERIVED`（派生表）/ `UNION` / `MATERIALIZED`。
  3. **`table`**：被访问的表。`<derived2>` 是 id=2 的派生表；`<subquery2>` 是子查询。
  4. **`type`（访问类型）—— 最重要**：const / eq_ref / ref / fulltext / ref_or_null / index / range / index_merge / unique_subquery / index_subquery / ALL。
  5. **`possible_keys` vs `key`**：`possible_keys` 只是**候选**，优化器可能因成本放弃；**真正生效看 `key`**，`key=NULL` 就是没走索引。
  6. **`key_len` —— 决策证据**：表示**实际用了索引的前几列**及其长度，据此判断联合索引用到了几列。
  7. **`ref`**：与常量比较的列或 `func()`（函数索引）；`const` 表示与常量比较（唯一索引等值）。
  8. **`rows` —— 决策证据**：预估扫描行数（**采样统计，不精确**）。
  9. **`filtered`**：按条件过滤后剩余的百分比（`rows × filtered/100` ≈ 最终行数）。
  10. **`Extra` —— 决策证据**：filesort / temporary / index condition / join buffer / Using index 等额外开销。
  11. **方法论**：看 `type`（走了什么路径）→ `key`（用哪个索引）→ `key_len`（用了几列）→ `rows`（扫多少）→ `Extra`（有什么额外开销）→ 最后用 `EXPLAIN ANALYZE` 拿**实际**数据校正估算。
  12. **`EXPLAIN` vs `EXPLAIN ANALYZE` 的关键差别**：`EXPLAIN` 是**估算**，输出表格（含 `Extra` 列）；`EXPLAIN ANALYZE`（8.0.18+）是**真的执行**，输出**执行树**，每个节点带 `cost=... rows=...` 和 `actual time=... rows=... loops=...` —— **它没有 `Extra` 列**，`Extra` 必须用普通 `EXPLAIN` 看。9.2 实测形如 `-> Covering index skip scan on users using idx_city_age over age = 30 (cost=5077 rows=19911) (actual time=0.167..2.25 rows=4651 loops=1)`。
（已按 9.2 实测修正）
- **追问**：`EXPLAIN` 和 `EXPLAIN ANALYZE` 的输出格式有什么关键差别？后者会真的执行查询吗？

### M-088. `type` 的性能阶梯是什么？每一档的含义与代价量级？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **`const`**：主键或唯一索引等值匹配，**最多返回 1 行**，优化阶段就能确定结果（`const` 出现在 `ref` 列）。最快。
  2. **`eq_ref`**：JOIN 时对被驱动表用主键/唯一索引做等值匹配，**每次最多 1 行**。
  3. **`ref`**：非唯一索引等值匹配，**可能多行**。
  4. **`ref_or_null`**：`ref` + 允许 NULL。
  5. **`fulltext`**：全文索引。
  6. **`index`**：**全索引扫描**（比 ALL 好，因为走的是索引的**有序**结构，扫完不用额外排序）。
  7. **`range`**：索引范围扫描（`>`, `<`, `BETWEEN`, `IN`）。
  8. **`index_merge`**：多索引合并（Union/Intersection/Sort-Union）。
  9. **`ALL`**：全表扫描。最差。
  10. **判定标准**：**只要出现 `ALL` 或 `index`，就要问"为什么不能用更好的索引"**；`index` 在"需要按索引顺序遍历全表"时是合理的（比如 `ORDER BY` + `LIMIT`），不算问题。
  11. **注意**：`type` 是**访问方式**不是"快慢"，最终代价取决于 `rows` 和 `Extra`——`range` 扫 100 万行比 `ALL` 扫 1 万行慢得多。
- **追问**：为什么 `index` 不算坏？什么场景下 `index` 比 `ALL` 更好？

### M-089. `key_len` 怎么算？它为什么能反映"用了索引的前几列"？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **`key_len` = 实际用于定位的索引列的字节和**（不是索引总宽度）。
  2. **计算规则（8.0 / 9.2 实测）**：定长类型按固定长度（`INT` 4、`BIGINT` 8、`TINYINT` 1、`DATE` 3、`DATETIME` 5、`TIMESTAMP` 4、`DECIMAL(10,2)` 5）；`VARCHAR(n)` = **长度前缀 2 字节（固定，不看 n 大小）** + `n × 最大字节/字符`（`utf8mb4` 按 4、`latin1` 按 1）；`CHAR(n)` = `n × 最大字节/字符`（无长度前缀）；**可空列再 +1 字节**（记录头里的 NULL 位）。
  3. **举例（本机 9.2 实测）**：`VARCHAR(32)` utf8mb4 NOT NULL → 2 + 32×4 = **130**；同一列可空 → **131**；`VARCHAR(128)` utf8mb4 NOT NULL → 2 + 128×4 = **514**；`VARCHAR(32)` latin1 NOT NULL → 2 + 32×1 = **34**；`INT` NOT NULL → **4**、可空 → **5**；`DATETIME` NOT NULL → **5**。
     > ⚠️ **常见资料说「`VARCHAR(32)` utf8mb4 = 1 + 32×4 = 129」（长度前缀 1 字节）—— 9.2 实测是 130**。MySQL 8.0+ 的 `key_len` 计算里 VARCHAR 长度前缀**一律按 2 字节**，与最大字节数是否超过 255 无关（「n<256 用 1 字节」是 5.7 口径）。写错这一条，整张 `key_len` 对照表都会偏 1。
  4. **能反映列数**：比较 `key_len` 与单列索引的宽度，就能推断出用了几列——这是判断"联合索引只用到第一列"的最直接信号。
  5. **不等于"覆盖索引"**：`key_len` 只说明**定位**用了多少列，`Extra` 的 `Using index` 才说明**取列**不用回表。
  6. **验证**：`EXPLAIN SELECT ...;` 读 `key_len` 列；对照 `SHOW INDEX FROM t;` 的 `Sub_part`（前缀索引长度）。
- **追问**：`key_len` 为 NULL 说明什么？如果联合索引实际用了三列，key_len 怎么和单列宽度对应起来？
### M-090. `Extra` 列的常见值逐条解释，并说明哪些是"危险信号"。
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **`Using index`**：覆盖索引，不回表。**好信号**。
  2. **`Using index condition`**：ICP 下推，减少回表次数（但仍要回表）。**好信号**。
  3. **`Using where`**：引擎层返回结果后还要过滤。**不一定是坏事**——过滤条件不在索引里时必然出现。
  4. **`Using filesort`**：需要额外排序。**危险信号**（排序无法利用索引顺序，数据量大时会落磁盘临时文件）。
  5. **`Using temporary`**：需要建临时表。**危险信号**（常见于 `GROUP BY`/`DISTINCT` 与索引顺序不一致；临时表可能落磁盘，8.0 的 `temptable` 引擎在内存不足时会转磁盘）。
  6. **`Using join buffer`**：BNL 连接，说明**连接列没有索引**。**危险信号**。
  7. **`Impossibly WHERE`**：优化器判定恒假（优化成功）。
  8. **`Using where; Using join buffer`**：典型的"驱动表全扫 + 被驱动表无索引"。
  9. **`Select tables optimized away`**：`MIN/MAX` 优化，直接从索引取端点，不扫表。
  10. **排查顺序**：先看有没有 `filesort` / `temporary` / `join buffer`，再决定是加索引还是改写 SQL。
- **追问**：为什么 `GROUP BY` 有时会出现 `Using temporary`？怎样通过调整索引消除它？

### M-091. `rows` 为什么不准？如何校正？为什么数据倾斜会让它错得更离谱？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **不精确**：InnoDB 的行数是**采样统计**的估算值。`innodb_stats_persistent_sample_pages`（默认 20）决定采样多少页来推算全表分布。
  2. **数据倾斜为什么会更糟**：采样基于**均匀采样页**，但如果某些值高度集中（热点用户占 50%），采样页里的比例可能严重偏离真实比例 → `rows` 估算偏差被放大。
  3. **校正方法 1 —— `ANALYZE TABLE t;`**：重新采样并持久化统计信息（`innodb_stats_persistent=ON` 时会存到 `mysql.innodb_index_stats`）。
  4. **校正方法 2 —— `EXPLAIN ANALYZE`**（8.0.18+）：**真正执行**并给出实际的 rows、loops、耗时，是最可靠的验证手段（**它没有 `Extra` 列**，输出的是执行树 + `cost=` + `actual time=`；Extra 仍要看普通 `EXPLAIN`。另注意：对 DML 语句它会真的改数据，生产上要小心）。
  5. **校正方法 3 —— `optimizer_trace`**：看优化器的完整决策过程（成本估算、为什么放弃某个索引）。
  6. **其它手段**：`SET SESSION optimizer_switch='...'` 做假设性优化（`innodb_stats_auto_recalc` 控制自动重算频率）。
  7. **本机验证**：`SELECT COUNT(*) FROM orders;` 与 `EXPLAIN SELECT * FROM orders WHERE user_id=1;` 的 `rows` 对比。
- **追问**：统计信息过期会导致什么后果？`ANALYZE TABLE` 在大表上有什么代价？

### M-092. 深度分页的代价模型是什么？三种优化方案各有什么限制？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **代价模型**：`OFFSET 100000 LIMIT 20` 的语义是"**产出并丢弃**前 10 万行"。如果查询需要回表（`SELECT *`），代价 = **10 万次索引扫描 + 10 万次随机回表**，只返回 20 行。
  2. **方案 1 —— 延迟关联**：内层子查询只查索引列（主键）完成 OFFSET 扫描，外层再 JOIN 回表。
     ```sql
     SELECT o.* FROM orders o
     JOIN (SELECT id FROM orders WHERE status = 0 ORDER BY created_at DESC LIMIT 100000, 20) t
       ON o.id = t.id;
     ```
     代价降为"扫 10 万个索引条目 + 20 次回表"。**限制**：内层必须能覆盖排序键与过滤键，否则优化器自己回表，延迟关联白做。
  3. **方案 2 —— Keyset（游标）分页**：`WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 20`。扫描量 = 返回量，与页码无关。**限制**：只能顺序翻页，**不能跳到任意页**；需要业务提供上一页的游标。
  4. **方案 3 —— 限制最大页码**：产品上限制"最多翻到第 100 页"，业务上接受。**最简单，往往最有效**。
  5. **方案 4 —— 覆盖索引 + 无排序**：如果业务能接受"不按时间排序"，`(status, id)` 覆盖索引 + `id > ?` 游标，最简单最快。
  6. **诊断**：`EXPLAIN` 看 `rows` 是否远大于返回行数；`Rows_examined/Rows_sent` 比值是最直接的信号。
- **追问**：本机 `orders` 有 100 万行，如果一个页面要展示第 5000 页（每页 20 条），延迟关联能救吗？为什么？

### M-093. 慢查询日志怎么读？本机的阈值是多少？采样会不会漏掉问题？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **本机配置**：`long_query_time=0.2`（慢日志落在 `.runtime/mysql/slow.log`）——比默认的 10 秒严格得多，适合实验环境。
  2. **最该看的指标 —— `Rows_examined` vs `Rows_sent` 的比值**：比值大 = 扫得多返回少 = **索引问题**；比值小但 `Query_time` 大 = **锁 / IO / 外部依赖问题**，不是 SQL 本身的问题。
  3. **其次看 `Lock_time` 占 `Query_time` 的比例**：占比大 → 锁等待 → 去看 `performance_schema.data_lock_waits`。
  4. **再次看是否有 `Using filesort` / `Using temporary` 的痕迹**（慢日志不记录 EXPLAIN，需要手动复现）。
  5. **`min_examined_row_limit`**：只有扫描行数超过该阈值的慢查询才记录，避免"扫 1 行但耗时长"的噪声日志占满磁盘。
  6. **采样与丢失**：`log_slow_extra`（8.0.14+）可记录更多信息；慢日志是**滚动覆盖**的（`slow_query_log_file` + `max_execution_time` 不会丢，但文件会被覆盖），生产上要配日志采集。`long_query_time` 之外的"秒级抖动"不会被记录——所以**光靠慢日志发现不了所有问题**，要配合 `performance_schema` 和 APM。
  7. **本机验证**：`SELECT @@long_query_time, @@min_examined_row_limit, @@log_output;` + 直接读 `.runtime/mysql/slow.log`。
- **追问**：一条 `Query_time=0.3s`、`Rows_sent=1`、`Rows_examined=1` 的慢查询，你从哪里开始查？

### M-094. JOIN 慢怎么排查？BNL 是什么？连接列要注意什么？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **先看 `Extra` 有没有 `Using join buffer`**：有 → 连接列**没有索引** → BNL（Block Nested Loop）全表 × 全表。
  2. **BNL 的代价**：外层表的每一行都要与内层表全量比对，代价 O(n×m)。优化器会按代价选择 BNL（当内层表小、或无法用索引时），所以 **`Using join buffer` 不一定是错的**——要看两张表的行数量级。
  3. **解法 1 —— 给连接列建索引**：本机 `employee.dept_id` 有 `idx_dept`，所以 JOIN 走 Index Nested-Loop；`dept.id` 是主键。去掉 `idx_dept` 就能复现 BNL。
  4. **解法 2 —— 检查两表的列类型和字符集是否一致**：不一致会隐式转换导致索引失效。本机所有表都是 `utf8mb4_0900_ai_ci`，一致。**跨库 JOIN 时这是高频坑。**
  5. **解法 3 —— 控制 JOIN 表数量**：3 张以上就该考虑拆解成应用层拼装；否则 planscan 组合爆炸。
  6. **解法 4 —— `optimizer_switch` 的 `block_nested_loop=off`**：MySQL 8.0 默认关掉了 BNL（改为 hash join），老版本上可以关掉它强制走 Index NL；8.0.20+ 引入 `hash_join`。
  7. **诊断**：`EXPLAIN` 看 `type`（被驱动表是 `ALL` 就是 BNL）、`key`（连接列用上索引了吗）、`rows`（两张表各扫多少）。
- **追问**：两表 JOIN 列的字符集不一致具体会怎么表现？怎么在开发期就拦住这种问题？
### M-095. `COUNT(*)`、`COUNT(列)`、`COUNT(DISTINCT 列)` 的执行路径有什么不同？
- **难度**：★★★☆☆　**频率**：高
- **参考答案要点**：
  1. **`COUNT(*)`**：只需知道有多少行，优化器会选**最窄的可用索引**做索引扫描，甚至在 `MIN/MAX` 场景直接 `Select tables optimized away`。**不读数据行**。
  2. **`COUNT(列)`**：必须读取该列的值并判断是否为 NULL。**如果该列不在任何二级索引里，就得读聚簇索引的完整行** → 慢得多。
  3. **`COUNT(DISTINCT 列)`**：需要去重 → 要么排序，要么用临时表/哈希（`Using temporary`）；无法走 `Select tables optimized away`。
  4. **实践结论**：**统计行数永远用 `COUNT(*)`**。
  5. **千万行表上 `COUNT(*)` 很慢怎么办**：① 用 `EXPLAIN SELECT COUNT(*)` 的 `rows` 拿**估算值**（InnoDB 本来就是估算，精确值对业务价值有限）；② 维护计数表（写时更新，`UPDATE ... SET cnt = cnt + 1`）；③ 用 Redis 计数器；④ 给统计场景建一个窄索引（如 `(status, id)`）让 COUNT 走索引扫描。
  6. **先问业务**：真的需要精确吗？很多场景"估算 + 误差范围"就够。
- **追问**：`COUNT(*)` 和 `COUNT(1)` 到底有没有区别？为什么 InnoDB 不能像 MyISAM 那样直接返回总行数？
### M-096. 批量导入 1000 万行，怎么做最快？完整清单是什么？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **`LOAD DATA INFILE`**：比逐条 INSERT 快一个数量级（顺序读文件 + 批量构造行）。需要 `local_infile=ON`（本机已开）+ `secure-file-priv` 配置。
  2. **导入前删掉二级索引，导完再建**：避免每行维护索引。这是**最大的一条**。
  3. **主键用自增或有序值**：顺序插入不触发页分裂。
  4. **分批提交**：每 5000~10000 行提交一次，不要一个大事务（否则 undo 膨胀 + binlog 巨大 + 从库卡死）。
  5. **大字段单独拆表**：主表只放常查字段，TEXT/BLOB 放扩展表，主表行宽小 → 每页能放更多行。
  6. **导入期间可临时调 `innodb_flush_log_at_trx_commit=2` 和 `sync_binlog=0`**（牺牲持久性换吞吐）——**必须立刻改回**，并明确这是有风险的操作。
  7. **导入期间不要开并行复制压力测试**；导入完成后 `ANALYZE TABLE` 刷新统计信息。
  8. **本机对应**：`orders` 表的导入可以先用 `SHOW INDEX FROM orders;` 记下索引，导入后重建。
- **追问**：导入期间把 `innodb_flush_log_at_trx_commit` 调成 0，中途断电会丢多少数据？你的补偿方案是什么？
### M-097. 大表 DDL 有哪些方案？`INPLACE` / `INSTANT` / `COPY` 怎么选？`pt-osc` 与 `gh-ost` 原理差在哪？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **先试原生**：`ALTER TABLE t ADD COLUMN c INT NULL, ALGORITHM=INPLACE, LOCK=NONE;` —— **报错信息会直接告诉你为什么不支持**。8.0 支持 INPLACE 的操作：加列（末尾）、加索引、删索引、改列默认值等；**改列类型 / 改字符集 / 改引擎必须 COPY（重建表）**。
  2. **`INSTANT`**：8.0.12+ 支持"秒级加列"（只改元数据），早期版本有列数上限、后续版本放宽；8.0.29+ 还支持"任意位置加列"（`ALGORITHM=INSTANT` + 指定列位置）。这是 DDL 工具链里最需要先试的一项。
  3. **`LOCK=NONE` 仍有 MDL**：原生 DDL 在开始和结束时会短暂持有 MDL 排他锁，**期间该表的所有访问都会排队**——这是"在线 DDL 依然会卡库"的根因。
  4. **`pt-osc`（pt-online-schema-change）原理**：建影子表 → 用**触发器**把原表的变更同步到影子表 → 分批拷贝历史数据 → 原子 rename。**代价**：触发器会显著增加原表的写开销；MySQL 8.0 上触发器对 binlog 有影响。
  5. **`gh-ost` 原理**：建影子表 → 用 **binlog（row-based）** 消费变更同步 → 原子 rename。**优点**：不依赖触发器、原表几乎无写入开销；**代价**：对从库压力大（从库也要 apply binlog 建影子表），从库多时可能需要先 `STOP REPLICA` 或用 `--postpone` / 手动在从库上做。
  6. **共同风险**：① 都要**约等于表大小的额外磁盘空间**；② 都要处理 rename 瞬间的**元数据锁**；③ 都要能应对 DDL 过程中业务写入的持续变更。
  7. **演练要求**：任何大表 DDL 都必须先在**同规模副本**上验证，并预留回滚方案（gh-ost/pt-osc 的 `--[no-]cleanup` 与 abort 流程）。
- **追问**：`ALGORITHM=INPLACE, LOCK=NONE` 被拒绝时，报错信息里会告诉你什么？怎么用它快速判断哪些 DDL 能在线做？
### M-098. 连接池哪些参数最重要？取值依据是什么？为什么 `maxLifetime` 必须小于 `wait_timeout`？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **`maxLifetime`（连接最大存活时间）必须 < MySQL 的 `wait_timeout`**：否则连接被服务端静默关闭，客户端还在用它 → 报 `Communications link failure`。本机 `wait_timeout` 默认 28800 秒。
  2. **`maxWait`（获取连接的最大等待时间）**：必须设有限值——**快速失败好过拖垮上游**。不设的话，上游线程会全部阻塞在获取连接上，把下游的慢传导成上游雪崩。
  3. **`maxActive`（最大活跃连接数）**：不要盲目大。按 CPU 核数与磁盘能力推算（经验值是 `核数×2~4` 起步，压测确定）；**MySQL 侧同时要调 `max_connections`**（本机 500）。
  4. **`minIdle` / `idleTimeout`**：空闲连接回收；太小会频繁建连（建连本身有成本），太大会占住服务端连接数。
  5. **归还连接前必须重置会话状态**：回滚未提交事务、`SET SESSION` 的临时变量恢复、`last_insert_id` 的处理。**不重置就会污染下一个借用者**——这是连接池最隐蔽的 bug。
  6. **连接池耗尽的排查**：`SHOW PROCESSLIST;` 看连接都在干什么（是不是都在等锁、是不是有长事务占着）；`Threads_connected` / `Threads_running` / `Aborted_connects` 指标。
  7. **常见根因**：慢 SQL 占住连接、长事务、连接池配置与 `max_connections` 不匹配、以及**应用侧把连接泄漏了**（拿了不还）。

---

## 九、分库分表与分布式事务
- **追问**：连接池的 `maxActive` 调到多少合适？如果 MySQL 的 `max_connections` 比应用总连接数还小会怎样？
### M-099. 分片键选择要满足哪三条约束？怎么检测数据倾斜？（用本机 orders 表的数据说明）
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **约束 1 —— 查询覆盖度**：分片键要能覆盖绝大多数查询的路由条件，否则要广播到所有分片。**业务上"能定点的查询"必须落在分片键上**，否则这张表就废了。
  2. **约束 2 —— 数据均匀**：分片键的值分布要均匀，避免热点。**均匀性优先于范围性**——均匀但不能定点查询，通常还能加二级映射表解决；不均匀则是持续的运维灾难。
  3. **约束 3 —— 扩展性**：分片键的空间要能支撑未来的分片数（数据量翻倍时能否平滑拆分），且分片数与分片键基数要匹配（基数太小 → 热点分片）。
  4. **本机数据示例**：`orders` 里 `user_id % 10 = 0` 的行是热点用户（1/10 的订单集中在 20 个用户上）。若按 `user_id % 32` 分片，这 20 个用户会落在 1~2 个分片上 → **单分片压力是平均值的 5~10 倍**。
  5. **倾斜检测**：
     ```sql
     SELECT user_id, COUNT(*) cnt FROM orders GROUP BY user_id ORDER BY cnt DESC LIMIT 20;
     -- 看 max(cnt) 与 avg(cnt) 的比值，超过 5~10 倍就要警惕
     ```
     另外看**分片后的分布**：对候选分片键做 `GROUP BY shard_key` 统计每个分片的行数。
  6. **倾斜的解法**：① 换分片键（如改按 `product_id` 或按时间）；② **热点打散**（把热点行的读写打散到多个副本/分片，再用应用层聚合）；③ 对热点单独做"垂直分片"（同一分片键的热点行再拆一张表）。
- **追问**：如果热点是运营活动造成的临时倾斜，和数据分布本身倾斜，是同一个问题吗？该怎么分别处理？
### M-100. 分库分表后自增 ID 怎么解决？用 `id_generator` 表实现号段模式。
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **为什么不能用自增**：分库分表后每个分片各有自己的自增序列 → **ID 冲突**；且跨库插入顺序不代表全局时间顺序。
  2. **方案 A —— 号段模式（本机 `id_generator` 表已建好）**：每个业务（`biz_tag`）在表中占一段 `[max_id, max_id+step)`；应用启动时**一次取走一段**（`UPDATE id_generator SET max_id = LAST_INSERT_ID(max_id + step) WHERE biz_tag = ?`），然后在内存里**分段发号**。
     ```sql
     UPDATE id_generator SET max_id = LAST_INSERT_ID(max_id + step)
     WHERE biz_tag = 'order';
     SELECT LAST_INSERT_ID();   -- 本次拿到的段的起点
     ```
     优点：DB 压力小（每段一次更新）、ID 单调递增（利于索引与排序）。缺点：多一次 DB 往返（可预取多段缓解）、发号器单点（可用多实例 + 冗余号段解决）。
  3. **方案 B —— Snowflake**：64 位 = 1 位符号 + 41 位时间戳（毫秒）+ 10 位机器 ID + 12 位序列号。**趋势递增、分布式、无 DB 依赖**。注意**时钟回拨**处理与机器 ID 的分配（用 Redis/ZK 租约分配）。
  4. **方案 C —— UUID/UUIDv7**：无状态、无冲突，但**趋势性差**（UUIDv4 会导致页分裂，UUIDv7 改善了这一点）；存储建议用 `BINARY(16)`。
  5. **方案 D —— Redis `INCR`**：简单高效，但 Redis 故障/主从切换可能丢号（可用 `INCRBY` + 持久化缓解），且**不是全局单调持久可靠**。
  6. **对比**：号段 = 单调 + 有单点；Snowflake = 单调 + 无单点 + 依赖时钟；Redis = 快但可靠性弱。**生产主流是号段或 Snowflake。**
- **追问**：号段模式下如果某个实例崩溃，它手里没发完的号段会怎样？会浪费 ID 吗？为什么这可以接受？

### M-101. 分片后的分页与排序怎么处理？为什么游标分页更自然？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **问题**：分片后 `ORDER BY id LIMIT 10000, 20` 需要**每个分片都取 10020 条**，再在应用层归并排序取前 20 条 → 代价随分片数线性放大。
  2. **做法**：每个分片取 `offset + limit` 条 → 应用层做 k 路归并 → 取全局前 N。**代价 = 分片数 × (offset + limit)**。
  3. **深分页在分片下更糟**：offset=100000、16 个分片 → 要从每个分片取 10 万行 → 160 万行传到应用层 → 网络与内存都爆。
  4. **游标（Keyset）分页更自然**：每个分片各自按 `(created_at, id)` 游标推进 → 每片只取 limit 条 → 归并 → 总量 ≈ 分片数 × limit，**与页码无关**。代价是不能跳页。
  5. **另一个选择 —— 二级索引表（映射表）**：维护一张"全局有序的 (排序键, 分片键, 主键)"的索引表，先从它拿到全局前 N 条的主键，再按主键去各分片取数据。代价是这张表本身要分片或用 ES。
  6. **实用取舍**：产品上限制最大页码 + 游标分页，几乎所有分片系统最后都是这么收敛的。
  7. **注意**：归并时必须定义**全局一致的排序键**（带分片键做 tiebreaker），否则跨分片可能出现重复或漏行。
- **追问**：跨分片归并时两条记录排序键相同怎么办？归并过程的内存占用怎么控制？
### M-102. 跨分片的 JOIN 与聚合怎么做？给出至少三种方案和取舍。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **方案 1 —— 应用层拼装（map-join）**：先在分片表上查主表 → 收集 id → 批量查目标表 → 内存/缓存里拼装。**最通用**，代价是多次往返与数据在应用内存中的体积。
  2. **方案 2 —— 广播表（字典表）**：把小的、变化慢的维度表（城市、类目、配置）在每个分片存一份完整副本 → JOIN 变成本地 JOIN。**适用条件严格**：表要小、更新要少、不能有全局唯一性要求。**更新广播表是运维负担**（要能批量分发）。
  3. **方案 3 —— 绑定表（binding table）**：如果分片规则保证关联表按**相同分片键**分片（订单表和订单明细表都按 `user_id` 分），那么 JOIN 在分片内完成，**根本不需要跨分片 JOIN**。**这是设计阶段就要避免跨分片 JOIN 的根本办法。**
  4. **方案 4 —— 搜索引擎（ES）**：把需要多维检索的数据通过 CDC（Canal/Debezium/binlog）同步到 ES，用 ES 做跨维度查询与聚合，DB 只做写入与点查。**查询能力最强，一致性有延迟**。
  5. **方案 5 —— 汇总表/预计算**：定时任务把需要聚合的数据算好写入汇总表，查询直接读汇总表。**适合报表**，不适合实时需求。
  6. **取舍原则**：**优先在设计阶段消除跨分片 JOIN**（绑定表）→ 其次广播表 → 再考虑应用层拼装 → 最后才引入 ES。
- **追问**：广播表的更新怎么保证各副本最终一致？如果广播表本身有 100 万行还能广播吗？
### M-103. 从 4 库 64 表扩到 8 库 128 表，给出双写 + 迁移 + 切读的完整步骤与回滚方案。
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **Step 0 —— 准备**：盘点所有依赖这张表的查询与写入路径；准备**双写开关**（配置中心动态开关）；准备数据校验工具（按分片对比 checksum）；确认新库容量。
  2. **Step 1 —— 影子表/新库建表**：结构与索引完全一致；建好后再校验 DDL 一致性。
  3. **Step 2 —— 存量数据迁移**：按分片**批量迁移**（每批 1000~5000 行），**分批提交**，边迁边校验；记录迁移进度位点（可断点续传）。**迁移期间旧数据仍可读**。
  4. **Step 3 —— 双写**：开启双写（写旧库 + 写新库）；**双写必须幂等**（用 `biz_id`/主键 upsert），且**新库写失败不能影响主流程**（异步 + 重试队列 + 失败告警）。此时读仍然走旧库。
  5. **Step 4 —— 数据校验**：全量 checksum 比对 + 抽样业务口径比对（条数、金额汇总、最大最小时间）。差异必须归零才能进入下一步。
  6. **Step 5 —— 切读**：把读流量灰度切到新库（1% → 10% → 50% → 100%），每档观察错误率与延迟；**保留旧库可读**。
  7. **Step 6 —— 停旧写 + 观察**：确认双写稳定后关闭旧库写入，**继续保留一段时间的双写或补偿任务**。
  8. **回滚方案**：① 切读出问题 → **读开关切回旧库**（秒级，因为旧库一直是准的）；② 双写有问题 → 关闭双写开关，旧库一直是主；③ 新库数据损坏 → 旧库数据完好，配合 binlog 可重建新库。**前提：切换期间旧库不能被删。**
  9. **额外风险**：双写期间**主键冲突**（旧库的自增 ID 与新库的分片 ID 规则不同 → 必须提前统一 ID 生成策略，这是最容易被忽略的一步）。
- **追问**：双写期间新库的 ID 和旧库的自增 ID 冲突了怎么办？这个坑能不能在上线前就发现？
### M-104. 2PC（XA）的原理与代价？为什么分布式场景通常不用它？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **原理**：协调者（TM）向所有参与者（RM）发 `PREPARE`，所有参与者准备并锁定资源、记录 redo/undo 后回复"已准备"；全部就绪后协调者发 `COMMIT`，否则发 `ROLLBACK`。
  2. **代价 1 —— 阻塞**：处于 `PREPARED` 状态的参与者**持有锁不释放**，协调者故障时资源被锁住直到恢复。**这是最致命的**。
  3. **代价 2 —— 性能**：两轮 RPC + 每个参与者一次持久化 → 延迟远高于本地事务。
  4. **代价 3 —— 协调者单点**：协调者本身需要高可用（本身就是分布式问题）。
  5. **代价 4 —— 资源锁定时间长**：业务处理时间长 → 锁持有时间长 → 并发度骤降。
  6. **代价 5 —— 依赖数据库的 XA 支持**：MySQL 支持 XA，但许多新型数据库（MongoDB、Redis、多数 KV）不支持。
  7. **结论**：MySQL 的 XA 主要用于**跨 MySQL 实例的 binlog 复制场景**（内部使用）和**金融严格一致性场景**；**互联网业务更倾向最终一致性方案**（本地消息表 / TCC / Saga），因为可用性与吞吐更重要。
  8. **中间件方案**：Seata 的 XA 模式、Atomikos 等。
- **追问**：协调者在 PREPARE 之后挂了，参与者持有的锁要等多久？MySQL 内部自己的两阶段提交算不算 XA？
### M-105. TCC 的三个阶段是什么？如何处理空回滚、悬挂、幂等？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **Try**：预留资源（不真正扣减），冻结额度/库存。**必须做资源校验**（余额够不够、库存够不够）。
  2. **Confirm**：把预留转成真实变更（扣减）。**必须幂等**（重复 Confirm 不能重复扣）。
  3. **Cancel**：释放预留（回滚）。**必须幂等**。
  4. **空回滚**：Try 因为网络超时**根本没执行**，但 Cancel 先到了 → Cancel 必须能识别"没有对应的 Try"并**直接返回成功**，不能报错，也不能凭空回滚。
  5. **悬挂**：Cancel 比 Try **先到**并执行完了，Try 随后才到达 → Try 必须**拒绝执行**（检查该全局事务是否已被取消）。实现方式：Cancel 时写一条"已取消"标记，Try 执行前检查。
  6. **幂等**：用**全局事务 ID + 业务唯一键**做幂等表（唯一索引），重复请求时先查幂等记录再决定动作。
  7. **代码结构**：Try 和 Confirm/Cancel 都要实现成**独立的可重入接口**，因为网络抖动一定会导致重复调用。
  8. **适用场景**：**能预留资源**、**业务侵入可控**的场景（订单、支付、库存）。不适合无法预留资源（第三方支付）或不接受业务侵入的场景。
- **追问**：Try 阶段发现资源不足，应该直接返回失败还是也走 Cancel？空回滚和悬挂怎么区分和处理？
### M-106. 可靠消息最终一致：本地消息表方案怎么设计？为什么"先发消息再提交事务"不行？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **为什么"先发消息再提交事务"不行**：消息发出去了但本地事务提交失败 → 下游已经收到消息并执行了业务，而本地数据没变 → **数据不一致且无法自动修复**。
  2. **为什么"先提交事务再发消息"也不行**：事务提交后进程崩溃，消息没发出去 → **消息丢失**，下游永远收不到。
  3. **本地消息表方案（推荐）**：在**同一个本地事务里**写业务表 + 写消息表（`message_log` 表，本机已建，`uk_biz` 唯一键）：
     ```sql
     BEGIN;
     UPDATE account SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
     INSERT INTO message_log (biz_id, payload, status) VALUES ('transfer-xxx', '...', 0);
     COMMIT;
     ```
     事务保证"业务变更"和"待发消息"**同时成功或同时失败**。
  4. **发送环节**：独立的投递任务扫描 `message_log`（`status=0`），把消息投递给 MQ，投递成功后更新 `status=1`。**投递要幂等**（下游按 `biz_id` 去重）。
  5. **失败补偿**：投递失败 → 重试（指数退避）+ 超过阈值告警 + 人工介入；消息表要有 `retry_count`、`next_retry_at`。
  6. **消费环节**：下游**必须幂等**（用 `biz_id` 唯一键去重），因为 MQ 本身就是"至少一次"投递。
  7. **最终一致的边界**：方案能保证"消息一定最终被发出"，但**不能保证下游一定执行成功**——需要下游的重试与对账。
  8. **替代实现**：RocketMQ 的**事务消息**（half message + 事务状态回查）把这套流程做进了 MQ；但本质思路相同。
- **追问**：消息表里堆积了上万条待发消息，投递任务怎么保证不重复发送？下游消费超时重试会不会把库存扣两次？
### M-107. Seata AT 模式是怎么实现的？它对隔离级别有什么要求？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **AT 的核心**：**自动生成 SQL 反向补偿**。第一阶段（Begin）把业务 SQL 解析成 AST，**在同库执行**，同时在同一事务里写 `undo_log`（记录**前镜像**和**后镜像**）。
  2. **第二阶段（Commit）**：删 `undo_log`，提交本地事务；**全局事务结束**。
  3. **回滚**：用 `undo_log` 的前镜像**生成反向 SQL** 执行，删除 `undo_log`。
  4. **全局锁**：第一个执行业务 SQL 的分支会在该行上加一把**全局锁**（记录在 `undo_log` 里），保证同一行的全局事务串行执行，**避免全局事务之间互相覆盖**。锁是"事务级"的，提交/回滚时释放。
  5. **写隔离（防脏写）**：Seata 通过"**更新前检查**"和"**更新后校验**"（`before image` vs 实际值）发现脏写，回滚时**释放全局锁并重试**，保证 `SELECT ... FOR UPDATE` 的语义。
  6. **对隔离级别的要求**：AT 依赖 **MVCC**（行级锁 + 版本链），**在 RR 下工作良好**；**RC 下有脏读风险**（无法通过版本链判断"我的修改是否被别人改过"）→ **生产上要求 RR**。这是 Seata 文档明确要求的。
  7. **限制**：① 需要每个参与方的库都有 `undo_log` 表；② 只支持**关系型数据库**；③ 不适合"非关系型资源"的场景（那要用 TCC/Saga）；④ 全局锁会带来额外的等待。
- **追问**：AT 模式的全局锁会不会把并发度打穿？为什么 AT 模式要求 RR 而不是 RC？
### M-108. Saga 模式是什么？适合什么场景？和 TCC 的区别？
- **难度**：★★★☆☆　**频率**：中
- **参考答案要点**：
  1. **Saga 模式**：把长事务拆成多个本地事务，每个步骤都有**对应的补偿动作**；某步失败时，**反向执行已成功步骤的补偿**（而不是整体回滚）。
  2. **与 TCC 的区别**：TCC 有资源预留（Try 阶段冻结资源），**不产生脏数据**，但业务侵入重；Saga **没有预留**，每步直接提交真实变更，失败时靠补偿撤销 → **中间态对外可见**（用户可能看到"订单已创建但支付已取消"的中间状态）。
  3. **适合场景**：**长流程、跨多系统、无法预留资源**的场景——如订单履约流程（下单 → 扣款 → 配货 → 配送 → 签收），每一步耗时很长，用 TCC 预留资源不现实。
  4. **补偿的难题**：补偿必须**语义等价**（"退款"不等于"取消订单"，可能涉及第三方已发货无法退回）。**很多业务流程没有完美的补偿**，这是 Saga 的核心痛点。
  5. **两种编排方式**：**编排式（Orchestration）**——中央协调器驱动各步骤；**协同式（Choreography）**——各服务通过事件互相触发（无中心但流程隐式、难调试）。
  6. **对比 2PC**：Saga 不持有锁 → 无阻塞、性能好；但**一致性是最终一致**，且补偿失败需要人工兜底。
- **追问**：如果补偿这一步也失败了（比如第三方退款接口不可用），Saga 的补偿链就断了，怎么办？
### M-109. 分布式事务选型：给出一棵决策树。什么业务可以只靠"本地事务 + 补偿"？
- **难度**：★★★★☆　**频率**：高
- **参考答案要点**：
  1. **第一判断 —— 能不能避免分布式？** 如果两个操作在同一个库、可以合并成一个本地事务 → **就用本地事务**。**这是最优解，很多人跳过这一步。**
  2. **第二判断 —— 能不能接受最终一致？** 能接受 → **本地消息表 / 事务消息**（可靠消息最终一致），成本最低、可用性最好。
  3. **第三判断 —— 业务是否强一致、能否预留资源？** 是且能预留 → **TCC**。能预留但要严格隔离 → TCC 优于 2PC（无全局阻塞）。
  4. **第四判断 —— 长流程、跨多系统、无法预留？** → **Saga**（接受中间态 + 补偿）。
  5. **第五判断 —— 金融级强一致、且延迟可接受？** → **2PC/XA**（Seata XA），并配套**对账 + 补偿 + 人工兜底**。
  6. **判断依据总结**：**一致性要求 × 可用性要求 × 性能要求 × 业务侵入成本**。**没有银弹，越强的方案成本越高。**
  7. **绝对前提**：无论选哪种，**幂等是底线**（`message_log.uk_biz` 这类唯一键），**重试必须有上限**、**必须有对账机制**兜底。
  8. **面试加分点**：主动说出"我会先想办法把它变成本地事务"——这是资深工程师的思路。
- **追问**：你怎么向老板解释我们先不做分布式事务、只用补偿兜底这个决定的风险？
### M-110. 分库分表后，跨分片的唯一约束、自增、计数分别怎么实现？
- **难度**：★★★★☆　**频率**：中
- **参考答案要点**：
  1. **跨分片唯一约束**：① **全局 ID（雪花/号段）作为主键** → 天然全局唯一，且插入落在确定分片；② **唯一索引 + 分片内约束 + 应用层/中间件全局校验** → 存在并发窗口；③ **单独的全局唯一表**（集中一张小表，用 `uk_biz` 保证唯一，再由它路由到目标分片）→ 引入单点，但表小可控。
  2. **跨分片自增**：用号段模式（本机 `id_generator` 表）——每个 `biz_tag` 一段，内存分段发号。**注意号段模式要求"取号段"这一步是原子的**（用 `UPDATE ... SET max_id = LAST_INSERT_ID(max_id + step)` 实现）。
  3. **跨分片 COUNT**：① **精确计数要扫所有分片**（慢）；② **异步汇总表**（定时任务累加各分片结果，或业务写入时直接更新计数）→ 有延迟；③ **Redis 计数器** → 丢失风险；④ **近似计数**（如 HyperLogLog、采样估算）。
  4. **跨分片分页**：见 M-101（游标分页 + k 路归并）。
  5. **通用原则**：**把"强一致、全局、精确"的需求从分片库里挪走**，放到一个专门的小表或缓存里，否则分片系统会越来越难用。
  6. **提醒**：分库分表不是免费的——它把"单库 ACID"换成了"跨库最终一致 + 运维复杂度"。**在能用索引和缓存解决的问题上，不要轻易上分库分表。**

---

## 十、高频 TOP 20 速记表（考前 10 分钟翻）

| # | 题目 | 一句话答案 |
|---|---|---|
| 1 | InnoDB 最小 IO 单位为什么是 16KB 页？ | 页是 B+ 树节点与加锁粒度的折中：打包多条行摊薄寻道成本，又不至于让页内二分和刷盘抖动变差。 |
| 2 | 二级索引叶子存什么？为什么？ | 存**主键值**。行偏移量会因页分裂/合并失效，存主键多一次 B+ 树查找，换来永不错位。 |
| 3 | 什么是覆盖索引？ | 查询需要的列全在二级索引里，`Extra=Using index`，**完全不回表**。 |
| 4 | 最左前缀的本质是什么？ | B+ 树字典序只在**前一列确定**时对后一列成立；范围列之后的列**不再全局有序**。 |
| 5 | `Using index` 和 `Using index condition` 差在哪？ | 前者是**覆盖索引**（不回表）；后者是 **ICP**（减少回表次数，但仍回表）。 |
| 6 | 四个隔离级别与三种读异常？ | RU 全有；RC 只解决脏读；RR 解决脏读+不可重复读（快照读靠 MVCC、当前读靠间隙锁）；Serializable 全解决但并发最差。 |
| 7 | 快照读 vs 当前读？ | 快照读走 MVCC 版本链、不加锁；当前读读最新已提交版本并加行锁（`FOR UPDATE`/`UPDATE`/`DELETE`）。 |
| 8 | read view 四个字段？ | `m_ids`、`min_trx_id`、`max_trx_id`（**下一个待分配 ID**）、`creator_trx_id`。 |
| 9 | RC 与 RR 的 read view 差别？ | RC **每次快照读都新建**；RR **只在第一次快照读时建一次并复用**（不是 BEGIN 时建）。 |
| 10 | RR 下幻读解决了吗？ | 快照读幻读由 **MVCC**（read view 冻结）解决；当前读幻读由 **间隙锁**（物理阻止插入）解决。 |
| 11 | 间隙锁与临键锁？ | 间隙锁锁**开区间**、临键锁是**左开右闭**（间隙+记录）；RR 下默认**临键锁**。 |
| 12 | 意向锁解决什么？ | 让"表级锁 vs 行级锁"的兼容性判断变成 **O(1)**（表上打个标记），避免遍历全表检查行锁。 |
| 13 | 1213 和 1205 怎么区分处理？ | 1213=死锁（整个事务已回滚）；1205=锁等待超时（`innodb_rollback_on_timeout=OFF` 时**只回滚超时那条语句，事务仍活动**，但应用仍应整体回滚以避免半失败状态）。两者都要**退避重试 + 幂等**。 |
| 14 | 死锁怎么减少？ | 统一加锁顺序 → 缩短事务 → 降 RC 消除间隙锁 → 改原子 UPDATE → 缩小锁范围 → 兜底重试。 |
| 15 | redo / undo / binlog 各是什么？ | redo=**物理**、崩溃恢复、循环写；undo=**逻辑**、回滚+MVCC、随 read view 回收；binlog=Server 层、**复制+PITR** 的唯一来源。 |
| 16 | 为什么需要两阶段提交？ | redo 与 binlog 是两个持久化点，2PC 保证"要么都成要么都败"；**恢复时以 binlog 是否完整为准**，避免主从分叉。 |
| 17 | `flush_log_at_trx_commit` 与 `sync_binlog`？ | 1/1 最强（崩溃零丢失）也最慢；2/N 靠 OS，可能丢约 1 秒，**只在有掉电保护时用**。 |
| 18 | 主从延迟的头号杀手？ | **无主键表**（从库逐行比对定位，O(n²) 且无法并行）；第二大是**大事务**（并行复制的粒度是事务，拆不开）。 |
| 19 | 延迟的治理优先级？ | 补主键 → 拆大事务 → 调并行度 → 升硬件 → 中间件延迟路由 → 关键读走主库。 |
| 20 | 缓存与 DB 一致性怎么做？ | **Cache Aside：先写 DB 再删缓存**；删除失败用重试/订阅 binlog 兜底；不要"先删缓存再写 DB"。 |

---
- **追问**：跨分片 count 用扫所有分片求和还是维护计数表？两者不一致时以谁为准？