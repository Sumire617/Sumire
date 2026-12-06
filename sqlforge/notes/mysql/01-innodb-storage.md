# InnoDB 存储引擎与数据组织

> 一句话本质：InnoDB 把一行数据切成「行 → 页 → 区 → 段 → 表空间」五层，以 16KB 的页作为 I/O 与加锁的最小单位，用 B+ 树把页串成聚簇索引，并在每行末尾挂上事务 ID 与回滚指针，从而同时获得持久化、并发控制与多版本读取的能力。

## 1. 是什么

### 1.1 逻辑存储结构的五层

InnoDB 的逻辑存储是自底向上的五级树，越往下粒度越细：

| 层级 | 单位 | 默认大小 | 含义 |
|---|---|---|---|
| 表空间 Tablespace | `.ibd` 文件 / `ibdata1` | 任意 | 一组物理文件的抽象，是所有逻辑存储的容器 |
| 段 Segment | 多个区 | — | 由若干个连续的区构成，是 InnoDB 分配空间的基本单位，一个表空间含多个段（数据段、索引段） |
| 区 Extent | 1MB | 1MB = 64 个 16KB 页 | 物理上连续的一组页，**InnoDB 以区为单位的 I/O 分配单位**，保证空间连续性 |
| 页 Page | 16KB | 16KB | 磁盘 I/O 与加锁的最小单位，也是 B+ 树的一个节点 |
| 行 Row | 一条记录 | 变长 | 页内的逻辑记录，按行格式在页内拼装 |

关键点：**区是"物理连续"的抽象**。InnoDB 一次分配 1MB 的连续空间（64 个页），而不是一个个页零散申请。这样做是因为磁盘寻道成本高，连续区能显著减少随机 IO 的物理碎片。

段这个概念在实际操作中几乎不可见，但它是 InnoDB 空间回收策略的基础：`DROP TABLE` 能瞬间释放磁盘空间，靠的是独立表空间 `.ibd` 文件被整体删除；而共享表空间里释放出来的区只能被本实例的其他表复用，不能还给操作系统。

### 1.2 16KB 的页里放了什么

一个 InnoDB 页的物理布局（自上而下）：

```
┌─────────────────────────────────────────────┐
│ FIL Header          38 字节                  │  校验和、页号、前后页号（双向链表）
├─────────────────────────────────────────────┤
│ Page Header        56 字节                  │  页号、类型、LSN、校验和、方向、索引槽数量
├─────────────────────────────────────────────┤
│ Infimum + Supremum 26 字节                  │  两条虚拟记录，界定记录区的上下界
├─────────────────────────────────────────────┤
│ Page Directory     8 字节起（变长）          │  槽数组，每 4~8 条记录一个槽
├─────────────────────────────────────────────┤
│ User Records      变长                      │  行数据区，按插入顺序存放
├─────────────────────────────────────────────┤
│ Free Space        变长                      │  空闲空间，插入时优先复用
├─────────────────────────────────────────────┤
│ Page Trailer      8 字节                    │  校验和，与 FIL Header 呼应
└─────────────────────────────────────────────┘
```

页目录（Page Directory）是一个**稀疏目录**：它不记录每条记录的位置，只记录若干个「槽」，每个槽指向该组记录的**最后一条**。默认每 4~8 条记录分一组，因此一个满页最多约 16KB / (最小记录长度 26 字节) ≈ 630 条记录，对应约 80~160 个槽。查找时先二分定位槽，再在槽内最多顺序比较 8 条记录即可命中，所以页内查找复杂度是 O(log n) 而非 O(n)。页目录自己也放在页内，使用二分查找。

记录之间通过 `next_record` 偏移量（变长字段长度列表之后紧跟的 2 字节）串成**单链表**，链表头就是 Infimum，链表尾是 Supremum。这条链表保证同页内记录按主键有序，因此页内天然支持范围扫描。

### 1.3 行格式：Compact / DYNAMIC

MySQL 5.7 及之前有 4 种行格式：`Redundant`、`Compact`、`Compressed`、`Dynamic`。MySQL 8.0 默认是 `Dynamic`，`Redundant` 与 `Compact` 已标记废弃（官方文档说明各版本行为可能不同，以官方文档为准）。`Dynamic` 与 `Compact` 的差别在于：变长字段超过 768 字节时，`Compact` 会把前 768 字节存本地、其余存溢出页（外部存储，行内指针 20 字节）；`Dynamic` 支持把整行存到外部页，行内只留 20 字节指针，且溢出页使用 64KB 的页。

一条记录在页内的字节构成：

1. **变长字段长度列表**：变长列（VARCHAR、VARBINARY、TEXT/BLOB 等）每个占 1 或 2 字节表示长度。规则是：如果所有变长列的最大长度都小于 256 字节且总长度小于 256，则每个 1 字节；否则每个 2 字节。`VARBINARY`/`VARCHAR` 超出阈值后超出部分放在溢出页，此时长度列表记录的是**本地实际存储长度 + 指针标识**。
2. **NULL 值列表**：每个可为 NULL 的列占 1 个 bit，1 表示该列为 NULL。**列没有存 NULL 的值，只在列表里打标记**，因此 NULL 字段几乎不占空间（但会占列定义位）。
3. **记录头**：固定 5 个字段：
   - `info_bits`（1 字节）：标记本行是否有 NULL、是否是 DELETE MARK（删除标记）。
   - `n_owned`（1 字节）：本记录在本槽组中拥有多少条记录（用于页目录二分定位）。
   - `next_record`（2 字节）：下一条记录相对当前记录起点的偏移。
   - `heap_no`（2 字节）：插入顺序序号，和物理顺序相关，用于判断记录是否是"插入顺序"（顺序写入优化）。
   - `record_type`（1 字节）：0=普通记录、1=节点指针记录（非叶节点）、2=Infimum（最小记录）、3=Supremum（最大记录）。
4. **隐藏列（DB_TRX_ID、DB_ROLL_PTR、DB_ROW_ID）**：
   - `DB_TRX_ID`（6 字节）：最后一次修改这行的事务 ID，用于 MVCC 可见性判断。
   - `DB_ROLL_PTR`（7 字节）：指向 undo log 中这条行记录的回滚版本链。
   - `DB_ROW_ID`（6 字节）：**仅当表没有主键也没有任何 NOT NULL 的唯一索引时**才生成，顺序分配。对比：InnoDB 的二级索引叶子节点存的是主键值，所以没有主键就必须生成隐藏 ROW_ID，否则二级索引无法定位到行。

**没有主键会怎样**：InnoDB 会退化使用第一个 NOT NULL 的唯一索引作为聚簇索引；如果连这个都没有，就生成隐藏的 `DB_ROW_ID`。这意味着**每行都要多占 6 字节**，而且二级索引变宽、行无法按业务语义有序（ROW_ID 按插入顺序分配，看起来"有序"但和业务排序无关，且在并发插入时是全局自旋分配的热点）。

### 1.4 InnoDB vs MyISAM

| 维度 | InnoDB | MyISAM |
|---|---|---|
| 存储结构 | 聚簇索引组织，行即数据 | 数据与索引分离，`.MYD` + `.MYI` |
| 事务 | 支持 ACID | 不支持，只有表级原子性（无回滚） |
| 锁粒度 | 行锁 + 间隙锁 + 临键锁 | 表级锁（写互斥、读共享），读写互斥 |
| MVCC | 支持 | 不支持 |
| 崩溃恢复 | Redo Log + Undo Log 保证 ACID | 不安全，可能损坏，只能靠备份 |
| 外键 | 支持 | 不支持 |
| 索引 | 聚簇 + 二级索引，二级索引含主键 | 索引不含主键，需回定位固定偏移 |
| 全文索引 | 5.6+ 支持（8.0 才有真正的全文索引实现） | 支持较早，但需 `REPAIR` |
| 表结构 | 数据与结构在同一文件 | 结构单独存 `.frm`（8.0 移除了） |
| 压缩 | 页级压缩 / 通用表压缩 | 无 |
| 表锁 | 行锁为主，也有表锁 | 天然表锁 |

面试价值点：MyISAM 的表级读写互斥意味着**一个 SELECT 会阻塞另一个 INSERT**。InnoDB 把读锁降级为 MVCC 快照读（不加锁），把写冲突控制交给行锁，这是并发能力差距的根源。

### 1.5 缓冲池与 Change Buffer

**Buffer Pool** 是 InnoDB 存放数据页和索引页的内存区域，是数据库最重要的内存结构。所有数据页和索引页都先缓存在 Buffer Pool 中，脏页（Buffer Pool 中被修改但未刷盘）由后台线程异步刷盘。

Buffer Pool 内部按用途划分为若干链表（LRU、free、flush、zip），其中 **LRU 链表采用 midpoint 插入（3/8 机制）**：

- LRU 链表分为 `young` 链表头部 5/8 和 `old` 链表尾部 3/8 两个子链表。
- 新读入的页先放在 old 区（头部），而不是链表最头部。
- 只有当该页在 LRU 链表中停留时间超过 `innodb_old_blocks_time`（默认 1000ms）且再次被访问，才会从 old 区移动到 young 区头部。
- 原因是：一次性的全表扫描会把大量冷页灌进 LRU，把真正的热页挤出去（**缓冲池污染 / cache pollution**）。midpoint 机制让"扫描型"页只在 old 区待命，时间一长就被淘汰。
- `innodb_old_blocks_pct` 默认 37（即 old 区占 37%，约 3/8），可调。

**Change Buffer** 是 Buffer Pool 的一部分，专门用于**非唯一二级索引**的修改。当要修改的二级索引页不在 Buffer Pool 中时（读盘代价高，且这个页可能根本没有对应的行），InnoDB 先把变更记录到 Change Buffer 里，等这个页因为其它原因被读入内存时再合并（merge）进去。

- 适用范围：INSERT / DELETE / UPDATE 产生的**非唯一二级索引**变更。
- **不能用于聚簇索引**：因为聚簇索引是主键有序的，插入位置必须精确定位，不存在"先记下来再说"。
- **不能用于唯一二级索引**：唯一性校验必须立即读原值判断，延迟合并会破坏唯一约束。
- `innodb_change_buffer_max_size` 默认 25（占 Buffer Pool 的百分比）。
- 收益场景：写入量远大于读取量、且写入集中在二级索引尾部（比如随机 UUID 做二级索引）时。

### 1.6 Double Write 防页断裂

**页断裂（page torn）**：InnoDB 页是 16KB，而磁盘的物理扇区（sector）通常是 512B 或 4KB。操作系统把 16KB 的写入拆成多次物理写，**中途断电就可能只写入前半部分**，磁盘上留下半页数据——这叫页断裂。如果这个页是索引页，B+ 树就断了。

Double Write Buffer 的解法是「先写副本，再写原位」：

1. 所有脏页先顺序写入 Double Write Buffer（`#innodb_doublewrite` 临时文件）。
2. Double Write Buffer 写满（默认 16MB）后被刷盘并复用。
3. 然后才把脏页写到各自的数据文件位置。
4. 崩溃恢复时，InnoDB 会校验数据文件的页校验和；发现页损坏，就去 Double Write Buffer 中找到该页的完整副本，拷贝回来。

代价是**每个脏页多写一份**，大约多 10%~20% 的写 IO。`innodb_doublewrite` 默认为 ON，一般不建议关闭。

### 1.7 自适应哈希索引（AHI）

AHI 是 InnoDB 在内存中为**热点页**自动构建的哈希索引：某个页被反复访问时，InnoDB 对它的索引键前缀做哈希，建立内存中的哈希表，把 B+ 树的多次页访问降为一次哈希查找。

- **只在内存中，不持久化**，重启后重建。
- 8.0 默认开启（`innodb_adaptive_hash_index=ON`）。
- 风险：哈希页分裂时会分裂 latch，高并发下 AHI latch 竞争严重，QPS 反而下降；且占用内存。生产上遇到 AHI latch 争用可考虑关闭。
- 判断依据：`SHOW ENGINE INNODB STATUS` 的 SEMAPHORES 段中若出现大量 `adaptive hash index latch`，就是明显的信号。

### 1.8 页分裂与页合并

- **页分裂（page split）**：页内没有足够空间容纳新记录时，InnoDB 把该页一分为二。**分裂点默认是原页的 15/16 处**——这样做的目的是让新页只带走 1/16 的记录，原页仍保留大部分数据，有利于**顺序插入**场景（顺序主键总是插到最右侧，新页几乎为空，页利用率高）。
- **顺序插入不分裂**：当插入位置在页内最后一条记录之后（Supremum 之前）时，InnoDB 走 "insert to the rightmost" 的快速路径，只需分配空间而不做真正的分裂搬运。
- **页合并（page merge）**：当相邻两个页的数据填充率都低于 `MERGE_THRESHOLD`（默认 50%）时，InnoDB 会尝试把两页合并成一页，并释放一个页。合并的是**相邻且在同一个区/表空间内**的页。
- **碎片（fragmentation）**：随机主键（如 UUID）插入时，记录均匀落在每个页的中间位置，很快把每个页都填满，导致**页分裂数量激增 + 页利用率下降**（典型只有 50%~70%）+ 表空间膨胀。这正是"主键用自增整数"这条铁律的物理原因。

### 1.9 表空间的分类

| 表空间类型 | 物理文件 | 作用 | 关键参数 |
|---|---|---|---|
| 系统表空间 | `ibdata1` | 数据字典、Double Write、Change Buffer | `innodb_data_file_path` |
| 独立表空间 | `<db>/<table>.ibd` | 每张表一个文件 | `innodb_file_per_table`（默认 ON） |
| 共享表空间 | `ibdata1` 内 | 多表共用（`file_per_table=OFF` 时） | `innodb_file_per_table=OFF` |
| Undo 表空间 | `undo_001`、`undo_002` | 存放 undo log | `innodb_undo_tablespaces`（默认 2）、`innodb_undo_directory` |
| 临时表空间 | `ibtmp1` / tmpdir | 内部临时表、用户 TEMPORARY 表 | `tmpdir`、`innodb_temp_data_file_path` |
| Redo Log（重做日志） | `#innodb_redo/#ib_redo*` | **redo log 是循环写的物理日志**，记录的是**页的物理修改**（WAL），用于崩溃后重放、恢复已提交事务的变更；redo 记录先写进内存里的 **redo log buffer**，再由 `innodb_flush_log_at_trx_commit` 决定刷盘时机 | `innodb_redo_log_capacity`（8.0.30+ 统一管理 redo 空间，取代 `innodb_log_file_size`/`innodb_log_files_in_group`） |

**独立表空间 vs 共享表空间的取舍**：

| 维度 | 独立表空间（ON） | 共享表空间（OFF） |
|---|---|---|
| DROP TABLE 释放磁盘 | 立即还给操作系统 | 只在表空间内部复用，文件不缩小 |
| 单表文件膨胀 | 单文件增长，容易超限 | 整个 ibdata1 增长 |
| 备份粒度 | 可按表备份 | 需整实例 |
| 碎片 | 表内碎片 | 全局碎片 |
| 迁移/恢复 | 单表 .ibd 拷贝即可 | 需要 ibdata1 |

结论：绝大多数场景保持 `innodb_file_per_table=ON`，只有在需要"整实例单文件迁移"（如早期 XtraBackup、部分云迁移工具）时才考虑共享表空间。

## 2. 为什么这么设计（不这样设计会出什么问题）

**为什么用页作为最小单位？** 如果以行为单位做磁盘 IO，100 万行的表一次全表扫描就是 100 万次随机 IO，磁盘完全无法承受。页把多条行打包成一次 IO，16KB 是磁盘顺序吞吐与随机访问延迟的平衡点（再大则页内二分查找和刷盘抖动变差，再小则 IO 次数和 B+ 树高度上升）。

**为什么以区为单位分配空间？** 页大小 16KB，一次只申请 16KB 会在表空间里造成严重的物理碎片，导致连续扫描时磁盘磁头反复寻道。以 1MB 为单位分配，保证一个区内的页物理连续，全表扫描接近顺序读。

**为什么要隐藏列 DB_TRX_ID / DB_ROLL_PTR？** 这是 MVCC 的物理前提。把行版本信息放进记录本身（而不是另建一列），意味着**同一行的多个版本可以作为独立记录存在于不同页/不同 undo 链上**，快照读只需判断"当前可见的版本链头"，不需要额外的版本表。把 `DB_ROW_ID` 放进记录里而不是额外一张映射表，是为了避免二次 IO。

**为什么二级索引不能保存行偏移量（MyISAM 的做法）？** 行在页内的物理位置会因为页分裂、页合并而改变，MyISAM 只能保存"行号 + 定长字段长度"来定位，一旦出现变长字段（VARCHAR）就可能定位失败，只能做全表扫描。InnoDB 的二级索引叶子存**主键值**，定位过程是"二级索引 → 主键 → 回聚簇索引定位"，虽然多一次 B+ 树查找，但永远正确。这直接催生了后文的**回表代价**与**覆盖索引**优化。

**为什么要有 Double Write？** 唯一能保证"页不撕裂"的做法是让操作系统做原子写，但 16KB 超过扇区大小且没有通用保证（`O_DIRECT` 也只保证扇区对齐写）。副本先行是唯一的通用解，代价是写放大。

**为什么 Change Buffer 只用于非唯一二级索引？** 见 1.5：唯一索引要立即校验，延迟合并会破坏约束；聚簇索引插入位置必须确定。

**为什么 LRU 要有 midpoint？** 见 1.5：不加 midpoint，一次大范围扫描就能把热数据全部挤出 Buffer Pool，生产上表现为"平时很快，某天扫表之后业务全面变慢"。

## 3. 怎么用 / 边界与退化场景

**适用与边界**

- 16KB 页是**编译期/初始化期**决定的，`innodb_page_size` 只能在实例初始化时设置（`mysqld --initialize` 前指定），建库后不可更改。这条常被误当成可动态调整。
- 页大小会影响 B+ 树高度：页越大，树越矮，IO 次数越少，但单页刷盘和锁粒度变粗。16KB 是官方推荐值。
- 单表行数超过千万级、行变长后，B+ 树会出现多层结构；若主键是无序的，还会叠加页分裂与碎片。

**退化场景**

| 场景 | 现象 | 根因 | 处理 |
|---|---|---|---|
| 主键非自增/无序 | 表空间膨胀、插入变慢 | 页分裂 + 碎片 | 改用自增或有序复合主键 |
| 无主键表 | 行多占 6 字节、二级索引变宽 | 隐藏 DB_ROW_ID | 补主键 |
| 表无任何二级索引 | 全表扫描 | 本来就没有索引可用 | 按查询建索引 |
| Buffer Pool 太小 | QPS 抖动、频繁换页 | 热点页被换出 | 增大 `innodb_buffer_pool_size` |
| 频繁大范围扫描 | 缓存污染、热数据失效 | LRU 被冷页挤占 | 走只读从库、限制扫描范围 |
| Change Buffer 不生效 | 写放大 | 索引是唯一的、或数据已在 Buffer Pool | 正常现象，不要盲目调大 |
| AHI latch 争用 | 高并发 QPS 反而降低 | 哈希索引分裂锁竞争 | `innodb_adaptive_hash_index=OFF` |
| 表空间被撑大 | 磁盘告警 | 独立表空间文件只增不减 | `OPTIMIZE TABLE` 重建回收（8.0 支持在线 DDL） |

**观察手段**

- `information_schema.INNODB_TABLESPACES` / `INNODB_DATAFILES`：表空间与物理文件。
- `information_schema.INNODB_METRICS`：页分裂、刷盘、Buffer Pool 等内部计数器。
- `SHOW TABLE STATUS`：行数、平均行长、Data_length、Index_length、Row_format。
- `SHOW ENGINE INNODB STATUS`：Buffer Pool 命中率、LSN、checkpoint、最近死锁。

## 4. 动手验证

### 组 1：确认物理结构与表空间布局

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT NAME, SPACE, ROW_FORMAT, PAGE_SIZE, FILE_SIZE, ALLOCATED_SIZE
FROM information_schema.INNODB_TABLESPACES
ORDER BY SPACE;

-- 9.2 的 INNODB_DATAFILES 只有 SPACE / PATH 两列（没有 NAME、FILE_TYPE），要拿表名得 join
SELECT d.SPACE, ts.NAME, d.PATH
FROM information_schema.INNODB_DATAFILES d
JOIN information_schema.INNODB_TABLESPACES ts ON ts.SPACE = d.SPACE
ORDER BY d.PATH;

SHOW VARIABLES LIKE 'innodb_page_size';
SHOW VARIABLES LIKE 'innodb_file_per_table';
SHOW VARIABLES LIKE 'innodb_undo_tablespaces';
"
```

**预期观察**：`dblab/users`、`dblab/orders` 等各自有独立的 SPACE，PATH 形如 `dblab/users.ibd`（Windows 下实际是 `.\dblab\users.ibd`）；另有 `innodb_undo_001`/`innodb_undo_002`（undo 表空间，8.0 起已改用这个命名）、`innodb_temporary`（临时表空间）和 `mysql`/`sys/sys_config` 的表空间条目。`innodb_page_size` 为 16384，`innodb_file_per_table` 为 ON。

**证明的结论**：独立表空间 + 16KB 页 + 独立 undo 表空间确实成立；DROP TABLE 能立即释放磁盘的前提是 file_per_table=ON。

### 组 2：观察行的物理体积与索引膨胀

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SHOW TABLE STATUS FROM dblab\G

SELECT table_name,
       ROUND(data_length/1024/1024, 2)  AS data_mb,
       ROUND(index_length/1024/1024, 2) AS index_mb,
       ROUND(data_length/GREATEST(table_rows,1)) AS avg_row_bytes
FROM information_schema.TABLES
WHERE table_schema='dblab'
ORDER BY data_length DESC;
"
```

**预期观察**：`orders` 100 万行、Data_length 约 **55MB**（实测 `data_mb=55.59`）；Index_length 约 **105MB**（实测 `index_mb=104.80`）——**索引比数据还大**（`idx_user_created`、`idx_status_created`、`idx_product` 三个二级索引，每个条目都要带上主键值）。`users` 的 `avg_row_bytes` 明显小于理论行宽（实测 `AVG_ROW_LENGTH=87`），因为 NULL 值不占数据空间、变长字段按实际长度存储。

**证明的结论**：行是变长存储的；二级索引是真实占用空间的，且索引膨胀是 InnoDB 的常态（"索引比数据还大"在 100 万行级别就会发生：本环境 `orders` 的索引体积是数据体积的约 1.9 倍）。

### 组 3：页分裂与碎片

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT name, count, status FROM information_schema.INNODB_METRICS WHERE name LIKE '%split%';

SELECT name, count FROM information_schema.INNODB_METRICS WHERE name LIKE '%page%' AND subsystem='page';

SHOW VARIABLES LIKE 'innodb_fill_factor';
SHOW VARIABLES LIKE 'innodb_adaptive_hash_index';
SHOW VARIABLES LIKE 'innodb_doublewrite';
SHOW VARIABLES LIKE 'innodb_change_buffer_max_size';
SHOW VARIABLES LIKE 'innodb_old_blocks_pct';
"
```

**预期观察**：与 "split" 相关的指标**只有 `index_page_splits` 一个**，而且**默认 `status='disabled'`、`count=0`**——页分裂计数器默认是关掉的，要 `UPDATE information_schema.INNODB_METRICS SET status='enabled'` 之后才开始统计（这是管理员写操作，本实验只观察、不修改）。`innodb_fill_factor` 为 100，`innodb_doublewrite` 为 ON，`innodb_change_buffer_max_size` 为 25，`innodb_old_blocks_pct` 为 37。

**证明的结论**：页分裂是随机插入的必然结果，因此自增主键能显著降低分裂与碎片；**但要注意页分裂计数不是默认开启的观测点**——面试里说"用 `INNODB_METRICS` 观察页分裂"，前提是先确认 `index_page_splits` 的 `status` 是 `enabled`；Double Write、Change Buffer、midpoint LRU 的默认参数与设计一致。

### 组 4：缓冲池命中率与 LRU 行为

```powershell
# 本机实例的 mysql.exe 不在 PATH，必须用全路径；bash 的 `| grep -Ei` 在 PowerShell 下要换成 Select-String
$mysql = 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe'

& $mysql --host=127.0.0.1 --port=3307 --user=root --password=root123456 --database=dblab --execute="
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW VARIABLES LIKE 'innodb_buffer_pool_instances';
SHOW VARIABLES LIKE 'innodb_old_blocks_time';

-- information_schema 里没有 INNODB_FILE_PER_TABLE 这张表，用 INNODB_TABLESPACES + INNODB_DATAFILES 看物理文件
SELECT ts.SPACE, ts.NAME AS tablespace, d.PATH, ts.ROW_FORMAT, ts.PAGE_SIZE, ts.FILE_SIZE
FROM information_schema.INNODB_TABLESPACES ts
JOIN information_schema.INNODB_DATAFILES d ON d.SPACE = ts.SPACE
WHERE ts.NAME LIKE 'dblab/%'
ORDER BY ts.SPACE;

-- 行宽/体积信息要从 information_schema.TABLES 的 DATA_LENGTH / INDEX_LENGTH / AVG_ROW_LENGTH 取
SELECT TABLE_NAME, DATA_LENGTH, INDEX_LENGTH, AVG_ROW_LENGTH
FROM information_schema.TABLES
WHERE TABLE_SCHEMA='dblab' AND TABLE_NAME='users';
"

# SHOW ENGINE INNODB STATUS 的输出过滤（等价于 bash 的 | grep -Ei）
& $mysql --host=127.0.0.1 --port=3307 --user=root --password=root123456 --database=dblab --execute="SHOW ENGINE INNODB STATUS\G" |
  Select-String -Pattern "buffer pool|row_format|page size|log sequence|checkpoint"

# 错误日志/慢日志也在本机目录里，同样用 Select-String 过滤
Get-Content .runtime\mysql\error.log | Select-String -Pattern "InnoDB|redo|ERROR"
Get-Content .runtime\mysql\slow.log | Select-String -Pattern "Query_time"
```

**预期观察**：Buffer Pool 为 512M（本机实例由 `scripts/local/mysql-master.cnf` 显式设为 512M；注意本机跑的是 MySQL **9.2**，而 `docker-compose.yml` 里的镜像仍是 8.0，两套环境不要混为一谈）；`SHOW ENGINE INNODB STATUS` 中 "Buffer pool hit rate" 接近 100%（20 万行数据完全装得下 512M），并输出 "Row format" 与 "Page size" 段。日志文件路径也在本机：慢日志是 `G:/Sumire/sqlforge/.runtime/mysql/slow.log`、错误日志是 `G:/Sumire/sqlforge/.runtime/mysql/error.log`（**不是** Docker 里的 `/var/log/mysql/slow.log`）。

**证明的结论**：Buffer Pool 命中率是判断"是否该加内存"的第一指标；本实验集数据量小，命中率天然高。真实生产中命中率低于 99% 且 `Innodb_buffer_pool_reads` 持续上涨才说明内存不足。

### 组 5：行格式与实际行宽

> ⚠️ 本组会**创建** `rowfmt_demo` 表（共享实验环境，会留下残留对象）。**实验结束前务必执行「组 7：清理实验残留」段**。

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
CREATE TABLE IF NOT EXISTS rowfmt_demo (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  a VARCHAR(64) NOT NULL,
  b VARCHAR(2000) NULL,
  c INT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC;

INSERT INTO rowfmt_demo (a, b, c) VALUES ('x', REPEAT('y', 1900), NULL);
INSERT INTO rowfmt_demo (a, b, c) VALUES ('z', NULL, 7);

SELECT id, LENGTH(b) AS b_len, c FROM rowfmt_demo ORDER BY id;

SELECT TABLE_NAME, ROW_FORMAT, AVG_ROW_LENGTH
FROM information_schema.TABLES
WHERE TABLE_SCHEMA='dblab' AND TABLE_NAME='rowfmt_demo';
"
```

**预期观察**：第二行的 `b` 为 NULL，`c` 为 7（NULL 列不占实际数据空间，但占列定义位）；`ROW_FORMAT` 显示 Dynamic；**`AVG_ROW_LENGTH` 约 985 字节**（两条记录的平均：第 1 条 ≈1900 + 开销 ≈1930 字节，第 2 条 ≈40 字节）。

**关键纠正**：**1900 字节根本不会触发溢出**。DYNAMIC 行格式把变长字段挪到溢出页的阈值是**页的 1/4（16KB 页 = 4096 字节）**；行内字段超过这个量才会被整体挪走、行内只留 20 字节指针（Compact 行格式则是"前 768 字节留页内 + 20 字节指针"的规则）。所以本组这两行都完整躺在页内，**行内指针机制根本没被触发**。要真正看到溢出，变长字段必须做到 **> 4096 字节**：

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
INSERT INTO rowfmt_demo (a, b, c) VALUES ('w', REPEAT('y', 5000), NULL);
SELECT id, LENGTH(b) AS b_len FROM rowfmt_demo ORDER BY id;
"
```

（`b` 是 `VARCHAR(2000)` + utf8mb4，最多可存 8000 字节，5000 字节放得下。）这一行才会真正溢出，行内只保留 20 字节指针。

**证明的结论**：变长列 + NULL 的存储代价是"按需分配"；但真正把行推出页面的是**单行超过 4096 字节（页的 1/4）**这个阈值，而不是"某个字段比较长"。一旦溢出就要多一次溢出页的随机 IO——因此大字段应该独立成表，而不是塞进主表。

### 组 6：临时表与 undo 表空间

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
SELECT NAME, SPACE, ROW_FORMAT FROM information_schema.INNODB_TABLESPACES
WHERE NAME LIKE '%undo%' OR NAME LIKE '%temporary%';

SHOW VARIABLES LIKE 'innodb_undo_directory';
SHOW VARIABLES LIKE 'innodb_temp_data_file_path';

SELECT * FROM information_schema.INNODB_METRICS
WHERE name IN ('trx_rseg_history_len','buffer_pool_reads','buffer_pool_read_requests');
"
```

**预期观察**：存在 `innodb_undo_001`、`innodb_undo_002` 两个 undo 表空间（**注意 8.0 起 undo 表空间的 `NAME` 已经不是 `undo_001`/`undo_002`，而是 `innodb_undo_001`/`innodb_undo_002`**——所以按 `NAME LIKE 'undo%'` 过滤会一条都查不到，必须用 `%undo%`）和一个 `innodb_temporary` 临时表空间；`trx_rseg_history_len` 是一个较小的数字（本环境无长事务）。

**证明的结论**：undo 是独立表空间；`trx_rseg_history_len`（历史链表长度）是判断长事务与 undo 膨胀的第一指标，持续上涨说明有长事务或 purge 线程跟不上。

### 组 7：清理实验残留

组 5 会创建 `rowfmt_demo` 表。**共享实验环境里必须清理**，否则残留表会干扰后续的表空间、行宽与 `INNODB_TABLESPACES` 统计。

```bash
mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab -e "
DROP TABLE IF EXISTS rowfmt_demo;

SELECT TABLE_NAME FROM information_schema.TABLES
WHERE TABLE_SCHEMA='dblab' AND TABLE_NAME='rowfmt_demo';
"
```

**预期观察**：最后一条查询返回 0 行（表已删除）。执行后 `information_schema.INNODB_TABLESPACES` 里的 `dblab/rowfmt_demo` 也会随之消失。

**证明的结论**：实验环境的可重复性靠"用完就还原"保证；`DROP TABLE` 在 `file_per_table=ON` 下会立即删除 `.ibd` 文件、释放磁盘空间（见 1.9 节）。

## 5. 面试追问链

**Q: InnoDB 为什么用 B+ 树而不是 B 树或红黑树？**

B 树的问题在于**非叶节点也存数据**，导致单个节点能放的键更少、树更高，IO 次数增加。红黑树是二叉的，100 万行深度约 20，一次查找 20 次页访问，完全不可接受。B+ 树把**全部数据都放在叶子节点**，非叶节点只存键和子页指针（16KB 页可以放上千个键），所以 100 万行的树高只有 3~4 层。此外 B+ 树的叶子节点用双向链表串联，天然支持范围扫描，而 B 树需要中序遍历才能拿到有序序列。

**Q: 16KB 这个数字是怎么选出来的？**

权衡三件事：磁盘顺序吞吐（页越大越省 IO）、页内二分查找成本（页越大查找越慢，页目录槽位和比较次数增加）、以及页内并发锁的粒度（页是加锁单位，页太大会让不相干的行互相阻塞）。16KB 是官方推荐默认值，机械盘时代尤其合理；SSD 时代可以调大到 32KB/64KB，但必须在初始化时定死，且需要评估页缓存与刷盘行为。**注意 `innodb_page_size` 不能动态修改**，这是常见陷阱。

**Q: Double Write 会不会导致写入性能下降？会不会和 redo log 重复？**

会下降，典型是写 IO 翻倍级别的开销（每个脏页多写一份副本）。但它和 redo log 解决的是**不同层面**的问题：redo log 是**物理**日志（记录页的物理修改），保证的是「已提交事务的持久性」；Double Write 解决的是「页撕裂」这种**介质级故障**。redo log 本身无法修复一个撕裂的页，因为 torn page 里的内容可能不完整，redo 只能重放页修改而不能重建页结构。两者是互补的。

**Q: Change Buffer 什么时候反而是负优化？**

当读远多于写时，Change Buffer 里的数据迟迟不被合并，浪费内存；更糟的情况是：**写入之后紧接着要读这个范围**，此时本来直接读页一次就够，却因为变更在 Change Buffer 里，需要先合并（多一次 IO + 加 latch）。官方也明确说明：写多读少才划算。另外，如果二级索引是唯一的，Change Buffer 根本不适用。

**Q: AHI 为什么不是默认打开或者被很多 DBA 关掉？**

它在内存中、非持久化，对哈希前缀的选择不敏感于业务分布（用索引键前缀哈希，分布差时收益低），最关键的是**锁竞争**：哈希页分裂需要拆分 latch（split latch），在极高并发下这个 latch 成为全局热点，QPS 反而比纯 B+ 树更低。排查手段是看 `SHOW ENGINE INNODB STATUS` 的 SEMAPHORES 段是否出现 `adaptive hash index latch` 大量等待。

**Q: 什么是页合并？为什么碎片化严重时 `OPTIMIZE TABLE` 有用？**

当相邻页的填充率都低于 `MERGE_THRESHOLD`（50%），InnoDB 会把两页合并并释放一页。但**页合并的前提是两页物理相邻**，随机插入造成的碎片在物理上分散，合并机会很少，这正是碎片难以自动回收的原因。`OPTIMIZE TABLE` 的本质是按主键顺序重建整张表（8.0 支持 `ALGORITHM=INPLACE` 的在线重建），把数据压紧，从而释放空间。

**Q: 隐式转换为什么会让索引失效（索引章节还会再问）？**

因为比较发生在**值域**上：字符串列与数字比较时，MySQL 会把字符串转成数字（这叫 implicit conversion），于是索引中存的字符串键与转换后的数字无法直接比较，只能逐行取出来转换。Collation 不一致同理（连接两侧的字符集/排序规则不同，无法用同一套比较规则走索引）。根治办法不是"加索引"，而是**统一字段类型和字符集**。

**Q: 为什么说 InnoDB 的行锁其实锁在索引上？**

InnoDB 的行锁是加在**索引记录**上的（`record_lock`、`gap_lock`、`next_key_lock`）。因此：
1. 没有索引的列上的 UPDATE 相当于全表加锁（实际是扫过的每行都上锁）；
2. 二级索引上先锁二级索引记录，再锁对应的聚簇索引记录，**加锁顺序是索引组织顺序**——这正是死锁最常见的成因；
3. 所以"给 WHERE 条件加合适的索引"不只是性能优化，也是并发正确性优化。

## 6. 推导 / 手写题

### 题 1：给定表结构，推导 B+ 树高度与单页容量

**题目**：`users` 表 20 万行，行宽约 80 字节，主键 BIGINT（8 字节）。InnoDB 默认页 16KB。非叶节点中每个键是「主键 8 字节 + 子页号 6 字节（FIL_PAGE_PAGE_NO 为 4 字节 + 页内指针 2 字节，实际开销约 6 字节）」，加上 56 字节页头 + 38 字节 FIL 头 + 8 字节页尾，页目录约 16 字节。

要求：估算叶子层需要几个页、非叶层需要几个页、整棵树的高度；再估算 `idx_city_age`（city VARCHAR(32) + age TINYINT）二级索引的页数。

> **解题思路**
>
> 1. 叶子页容量：可用空间 ≈ 16384 - 38(FIL) - 56(页头) - 26(Infimum+Supremum) - 页目录 ≈ 16200 字节。每条记录 ≈ 80（用户行）+ 27（三个隐藏列 6+6+7 + 记录头 5 + 变长长度列表 2 + NULL 列表 1 ≈ 21~28）≈ 110 字节 → 约 147 条/页。
> 2. 20 万行 / 147 ≈ 1361 个叶子页。
> 3. 非叶节点：每条键 14 字节 + 记录头开销 ≈ 16 字节 → 16200/16 ≈ 1000 条/页 → 1361 / 1000 ≈ 2 个页。
> 4. 根节点 1 个 → **树高 3 层**（根 + 非叶 + 叶子）。100 万行的 `orders` 叶子页约 **7692** 个（估算：100 万 ÷ ~130 行/页），非叶层 1~2 个，仍是 3 层。
> 5. `idx_city_age` 二级索引：键是 (city, age, 主键 id)，约 32+1+8 = 41 字节 + 开销 ≈ 48 字节 → 约 337 条/页 → 20 万 / 337 ≈ 594 个页。
> 6. **结论**：叶子页数决定了 IO 次数，而叶子页数 = 行数 / 每页行数。**要让每页行数变多，就要让行变短**（行宽直接决定 IO 成本，这是分表/冷热分离的第一依据）。

### 题 2：手写「页分裂」判断与碎片度估算

**题目**：给出一个 16KB 页，已存放 140 条记录（每条 110 字节），现在要插入一条 120 字节的记录。问：
1. 是否触发页分裂？
2. 如果触发，分裂后两页各有多少条记录？
3. 如何用 `information_schema` 里的指标估算一张表的碎片率？

> **解题思路**
>
> 1. 页内已用 ≈ 140 × 110 = 15400 字节，加上页头/页目录/Infimum+Supremum ≈ 16128 字节，剩余约 256 字节，**放不下 120 字节 + 变长长度列表/记录头/隐藏列后的实际开销（≈ 148 字节）**，触发分裂。
> 2. 分裂点固定在原页的 15/16 处 ≈ 15400 × 15/16 ≈ 14437 字节 → 原页保留 ≈ 131 条记录，新页迁入 ≈ 9 条记录。**注意新页只有 9 条，页利用率极低**——这是随机插入造成空间膨胀的直接机制。
> 3. 碎片率估算：`Data_length / (table_rows × avg_row_length)` 得到的是填充密度；更实用的做法是对比 `Data_length` 与理论最小值 `ceil(table_rows × avg_row_length / 16384) × 16384`，比值 > 1.5 说明碎片明显；再配合 `information_schema.INNODB_METRICS` 中 `index_page_splits` 的增量看分裂频率（**注意该指标默认 `status='disabled'`，必须先 `UPDATE information_schema.INNODB_METRICS SET status='enabled'` 才会开始计数**）。

## 7. 易错点与错题位

| 易错点 | 面试常错说法 | 正确说法 | 我的错题记录(留空) |
|---|---|---|---|
| 页大小可动态调整 | "`innodb_page_size` 随时可以改" | 只能在实例初始化（`mysqld --initialize`）前指定，建库后不可改 | |
| B+ 树与 B 树 | "B+ 树是 B 树的变种，只是叶子节点带数据" | B+ 树的**非叶子节点不存数据**，只存键和子指针，因此树更矮；叶子节点用链表相连支持范围扫描 | |
| 隐藏列 | "每行都有 DB_ROW_ID" | 只有**没有主键且没有 NOT NULL 唯一索引**时才生成 DB_ROW_ID；DB_TRX_ID 与 DB_ROLL_PTR 始终存在 | |
| Double Write 与 Redo | "有 redo log 就不需要 Double Write" | redo 保证已提交事务持久化；Double Write 解决页撕裂，两者职责不同、互补 | |
| Change Buffer 适用范围 | "Change Buffer 能加速所有写入" | 只用于**非唯一二级索引**的变更；聚簇索引和唯一索引都不可用 | |
| LRU | "新读入的页放在 LRU 链表头部" | 放在 old 区（3/8 处），满足时间条件才晋升到 young 区，防止扫描污染缓存 | |
| 页分裂 | "页分裂是 50/50 对半拆" | 分裂点在 **15/16** 处，新页只带走 1/16，原页保留大部分 | |
| 表空间释放 | "DROP TABLE 后磁盘空间还占着" | `file_per_table=ON` 时 `.ibd` 文件被删除，磁盘立即释放；OFF 时空间只在表空间内部复用 | |
| 行锁加在什么上 | "行锁加在行上" | 加在**索引记录**上（记录锁/间隙锁/临键锁）；无索引的 UPDATE 实际是全表加锁 | |
| 溢出页 | "长 VARCHAR 会让页变小" | 超过阈值后整列放溢出页，行内留 20 字节指针，会带来额外随机 IO | |
| Buffer Pool 命中率 | "命中率 100% 说明内存充足" | 还要看 `Innodb_buffer_pool_reads` 的**增长速率**；数据量小于 Buffer Pool 时命中率天然高，无诊断价值 | |
| 段与区 | "段是磁盘上的连续块" | 段是**逻辑概念**（若干区的集合），区才是物理连续分配的单位 | |
| 页目录 | "页目录记录每条记录的偏移" | 页目录是**稀疏目录**，每 4~8 条记录一个槽，槽指向该组最后一条记录 | |
| NULL 存储 | "NULL 值不占空间所以省空间" | NULL 值本身不存数据（只在 NULL 列表占 1 bit），但仍占列定义位，且**索引中 NULL 参与排序** | |
