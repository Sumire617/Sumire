-- ============================================================================
-- Lab 01 · 索引对比与执行计划
-- 库：dblab    引擎：InnoDB    服务端：MySQL 9.2（本机实例）；Docker 版为 8.0
--
-- 用法：
--   mysql -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab < queries.sql
-- PowerShell：
--   & 'E:\Navicat\mysql\mysql-9.2.0-winx64\bin\mysql.exe' -h 127.0.0.1 -P 3307 -u root '''-proot123456''' dblab < queries.sql
--
-- ⚠️ 本文件含 DROP INDEX / CREATE INDEX 等会改变环境的语句，
--    务必执行文件末尾的「清理段」，否则会污染共享环境。
-- ============================================================================

USE dblab;

-- ===== 步骤 1：摸清地形（索引清单与字段类型） =====
-- 用途：确认哪些列本来就有索引、哪些列故意没有索引（对照组）
SHOW CREATE TABLE users\G
SHOW CREATE TABLE orders\G
SHOW INDEX FROM users;
SHOW INDEX FROM orders;

-- 字段类型速查（决定隐式转换方向）
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = 'dblab'
  AND TABLE_NAME IN ('users', 'orders')
ORDER BY TABLE_NAME, ORDINAL_POSITION;

-- ===== 步骤 2：全表扫描基线（users.age 无索引） =====
-- 用途：记住 type=ALL / key=NULL / rows≈200000 / Using where 的样子
EXPLAIN SELECT id, name, email, age, city, status, created_at
FROM users
WHERE age = 30;

-- ===== 步骤 3：100 万行表建索引前后对比（orders.amount） =====
-- 用途：展示索引把 type 从 ALL 压到 range、rows 数量级下降
EXPLAIN SELECT COUNT(*) FROM orders WHERE amount > 5000;

-- ⚠️ 记得执行清理段（DROP INDEX idx_lab_amount ON orders）
CREATE INDEX idx_lab_amount ON orders (amount);

EXPLAIN SELECT COUNT(*) FROM orders WHERE amount > 5000;

-- ===== 步骤 4：Handler 计数器（真实扫了多少行） =====
-- 用途：用服务器真实计数验证 EXPLAIN 的估算
DROP INDEX idx_lab_amount ON orders;          -- ⚠️ 记得执行清理段

FLUSH STATUS;
SELECT COUNT(*) FROM orders WHERE amount > 5000;
SHOW SESSION STATUS LIKE 'Handler_read%';

CREATE INDEX idx_lab_amount ON orders (amount); -- ⚠️ 记得执行清理段

FLUSH STATUS;
SELECT COUNT(*) FROM orders WHERE amount > 5000;
SHOW SESSION STATUS LIKE 'Handler_read%';

-- ===== 步骤 5：覆盖索引 vs 回表 =====
-- 用途：看 Extra 里 Using index 与 Using where 的区别
-- Q1 覆盖索引：city、age 都在 idx_city_age 内
EXPLAIN SELECT city, age FROM users WHERE city = '北京';

-- Q2 需要回表：name 不在索引内
EXPLAIN SELECT city, age, name FROM users WHERE city = '北京';

-- Q3 回表 + 行上过滤：status 只能拿到行之后再判断
EXPLAIN SELECT city, age, name FROM users WHERE city = '北京' AND status = 1;

-- EXPLAIN ANALYZE 的执行树：9.2 里覆盖索引是 "Covering index lookup on users using idx_city_age"，
-- 回表是 "Index lookup on users using idx_city_age"（没有单独的 Table lookup 层）；
-- EXPLAIN ANALYZE 不输出 Extra 列，Extra 要用普通 EXPLAIN 看。
EXPLAIN ANALYZE SELECT city, age FROM users WHERE city = '北京';
EXPLAIN ANALYZE SELECT city, age, name FROM users WHERE city = '北京';

-- ===== 步骤 6：最左前缀（一）——key_len 告诉你用了几列 =====
-- 用途：验证联合索引 (city,age) 只能从 city 开始用
EXPLAIN SELECT city, age FROM users WHERE city = '北京';        -- key_len≈130
EXPLAIN SELECT city, age FROM users WHERE city = '北京' AND age = 30; -- key_len≈131
-- 9.2 实测：跳过 city 单独查 age 会走 skip scan（type=range, key=idx_city_age,
--          Extra=Using where; Using index for skip scan），不是 key=NULL / type=ALL
EXPLAIN SELECT city, age FROM users WHERE age = 30;
-- 需要回表时 skip scan 失效 → 全表扫描（type=ALL, key=NULL, possible_keys=NULL）
EXPLAIN SELECT name, email FROM users WHERE age = 30;

-- ===== 步骤 7：最左前缀（二）——反序索引做对照 =====
-- 用途：证明「age 走不了索引」是顺序问题，不是列的问题
CREATE INDEX idx_lab_age_city ON users (age, city);  -- ⚠️ 记得执行清理段

EXPLAIN SELECT id FROM users WHERE age = 30;
EXPLAIN SELECT id FROM users WHERE age = 30 AND city = '北京';

DROP INDEX idx_lab_age_city ON users;

-- ===== 步骤 8：索引失效场景 1——对列使用函数 =====
-- 用途：函数包裹索引列 → 失去有序性 → 全表扫描
EXPLAIN SELECT id, city FROM users WHERE DATE(created_at) = '2025-01-01';

-- 正确写法：把函数移到常量一侧，索引列保持裸奔
EXPLAIN SELECT id, city FROM users
WHERE created_at >= '2025-01-01 00:00:00'
  AND created_at <  '2025-01-02 00:00:00';

-- ===== 步骤 9：索引失效场景 2——隐式类型转换 =====
-- 用途：看清「数字常量 vs VARCHAR 列 → 按数值比较，列被转成数字」
-- 数字列 vs 字符串常量：常量被转成列的类型，索引仍然可用
EXPLAIN SELECT id FROM users WHERE id = '1';

-- 字符串列 vs 数字：按数值比较，列被转成数字
-- 9.2 实测：type=index, key=uk_email, key_len=514, Extra=Using where; Using index
--          → 索引没「失效」，但退化成全索引扫描（不是 type=const 的点查）；命中 0 行
EXPLAIN SELECT id FROM users WHERE email = 123;

-- 最狠的证据：所有 email 转成数字都是 0 → 命中全部 200000 行
EXPLAIN SELECT id FROM users WHERE email = 0;
SELECT COUNT(*) AS matched FROM users WHERE email = 0;

-- 字符串列 vs 字符串常量：索引可用；无匹配时实测 Extra=no matching row in const table
EXPLAIN SELECT id FROM users WHERE email = '123';

-- 转换方向的直观证据（'123abc' 取数字前缀 123）
SELECT 'abc' = 0 AS abc_eq_zero, '123' = 123 AS str_eq_num, 123 = '123abc' AS num_eq_prefix;

-- ===== 步骤 10：索引失效场景 3——OR 混用 =====
-- 用途：OR 并非必然失效；但 index merge 也不是「每个分支都有索引就一定用」
-- 本例两个分支都有索引，优化器仍选全表扫描：
--   type=ALL, key=NULL, possible_keys=idx_user_created,idx_status_created, Extra=Using where
EXPLAIN SELECT id FROM orders WHERE user_id = 1 OR status = 2;

-- 有一个分支没有可用索引 → 同样是全表扫描
EXPLAIN SELECT id FROM orders WHERE user_id = 1 OR amount > 5000;

-- 对照：两个分支都走高区分度的唯一索引 → 优化器会选 index_merge
--   type=index_merge, key=uk_email,PRIMARY, Extra=Using union(uk_email,PRIMARY); Using where
EXPLAIN SELECT id FROM users WHERE email = 'user_1@sqlforge.io' OR id = 1;

-- ===== 步骤 11：索引失效场景 4——前导 % =====
-- 用途：前导通配符无法确定 B+ 树起点
EXPLAIN SELECT id FROM users WHERE email LIKE '%@sqlforge.io';

-- 后缀通配符可定位有序区间
EXPLAIN SELECT id FROM users WHERE email LIKE 'user_1@%';

-- 联合索引的等值+范围：user_id 等值、created_at 范围
EXPLAIN SELECT id FROM orders
WHERE product_id = 1 AND user_id = 1 AND created_at > '2025-01-01';

-- ===== 步骤 12：索引失效场景 5——ORDER BY 方向不一致 =====
-- 用途：全同向 / 全反向 可用索引排序；混合方向的 filesort 出现在「无等值条件」时
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC,  age ASC;
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city DESC, age DESC;
-- 9.2 实测：混合方向 + 单列常量 → Backward index scan; Using index（没有 filesort）
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC,  age DESC;
-- 真正触发 filesort：混合方向排序且没有等值条件
--   type=index, key=idx_city_age, Extra=Using index; Using filesort
EXPLAIN SELECT id FROM users ORDER BY city ASC, age DESC;
EXPLAIN SELECT id FROM users ORDER BY age;

-- 单列索引反向扫描（orders.idx_status_created）
EXPLAIN SELECT id FROM orders WHERE status = 1 ORDER BY created_at DESC;

-- MySQL 8.0 支持真正的降序索引（可选扩展实验）
CREATE INDEX idx_lab_city_age_desc ON users (city ASC, age DESC); -- ⚠️ 记得执行清理段
EXPLAIN SELECT id FROM users WHERE city = '北京' ORDER BY city ASC, age DESC;
DROP INDEX idx_lab_city_age_desc ON users;

-- ===== 步骤 13：EXPLAIN ANALYZE——真实耗时对比 =====
-- 用途：看 actual time / rows / loops，区分估算与实际
EXPLAIN ANALYZE SELECT COUNT(*) FROM orders WHERE amount > 5000;
EXPLAIN ANALYZE SELECT COUNT(*) FROM orders
WHERE user_id = 1 AND created_at >= '2025-01-01';

-- 覆盖索引 vs 回表的真实耗时
EXPLAIN ANALYZE SELECT city, age      FROM users WHERE city = '北京';
EXPLAIN ANALYZE SELECT city, age, name FROM users WHERE city = '北京';

-- ============================================================================
-- 清理段（必须执行）
-- ============================================================================

-- 1) 先看还剩哪些实验索引（应只剩 idx_lab_amount；另两个已在步骤里就地删除）
SELECT TABLE_NAME, INDEX_NAME
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = 'dblab' AND INDEX_NAME LIKE 'idx_lab_%';

-- 2) 删除残留的临时索引
--    注意：MySQL 的 DROP INDEX 没有 IF EXISTS，索引不存在时报
--    ERROR 1091 (Can't DROP 'xxx'; check that column/key exists)。
--    批量执行时用 mysql --force < queries.sql 跳过这类报错。
DROP INDEX idx_lab_amount ON orders;
-- 若上面第 1 步查出了别的残留索引，按同样的格式逐条补 DROP：
-- DROP INDEX idx_lab_age_city ON users;
-- DROP INDEX idx_lab_city_age_desc ON users;

-- 3) 校验：应返回 0 行
SELECT TABLE_NAME, INDEX_NAME
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = 'dblab' AND INDEX_NAME LIKE 'idx_lab_%';

-- 4) 校验：原始索引仍在
SHOW INDEX FROM users;
SHOW INDEX FROM orders;

-- 5) 刷新统计信息
ANALYZE TABLE users, orders;
