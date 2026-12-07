-- 实验台扩容：为 02/03/04/05/06/07/08/09/10 章准备真实对象。
-- 用法：MYSQL_PWD=root123456 mysql.exe --default-character-set=utf8mb4 --protocol=TCP -h 127.0.0.1 -P 3307 -u root < tools/lab-setup.sql
-- 可重复执行（幂等）。

USE innodb_lab;

-- ---------- 02 B+ 树：够深的树 ----------
-- 目的：t_rows 只有 210 个叶页 → 树只有 2 层（root + leaf）。
-- 内部页一条记录 = 13 字节（4 键 + 4 子页号 + 5 记录头），一个内部页能挂约 1000 个叶页，
-- 所以要造出 3 层树，必须让叶页数 > 1000，即行数 > ~13 万。
DROP TABLE IF EXISTS t_deep;
CREATE TABLE t_deep (
  id     INT NOT NULL,
  grp    TINYINT NOT NULL,
  amount INT NOT NULL,
  label  VARCHAR(80) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 用行复制灌数，比递归 CTE 快得多
INSERT INTO t_deep SELECT id,          grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  100000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  200000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  300000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  400000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  500000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  600000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  700000, grp, amount, label FROM t_rows;
INSERT INTO t_deep SELECT id +  800000, grp, amount, label FROM t_rows;

-- ---------- 03 二级索引：覆盖索引 ----------
-- t_index 已有 PK(id) + idx_email(email)。
-- 再加一个 (city,email) 复合索引，用来演示「覆盖索引」：查 city 不用回表。
-- 先删后加，保证脚本可重复执行。
ALTER TABLE t_index DROP INDEX idx_city_email;
ALTER TABLE t_index ADD KEY idx_city_email (city, email);

-- ---------- 06 锁：稀疏主键才有间隙 ----------
-- t_lock 是连续 id（1..49），更新不存在的 id 会落在最后一个间隙（supremum），
-- 演示不了「中间的间隙」。t_gap 只有 10/20/30，(10,20) 是一段真正的间隙。
DROP TABLE IF EXISTS t_gap;
CREATE TABLE t_gap (
  id INT NOT NULL,
  v  INT NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO t_gap VALUES (10,1),(20,2),(30,3);

-- ---------- 08 大字段：overflow ----------
-- body 是 TEXT。InnoDB 放不进页里的部分进独立的 LOB 表空间，
-- 页里只留一个 20 字节的外部字段。
DROP TABLE IF EXISTS t_overflow;
CREATE TABLE t_overflow (
  id   INT NOT NULL,
  head VARCHAR(20) NOT NULL,
  body TEXT,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 一行短的（纯本地）、一行 2000 字符（本地放得下）、一行 30000 字符（必须溢出）
INSERT INTO t_overflow (id, head, body) VALUES
  (1, 'short',  '这是一行短文本，完全装得进 16 KB 的页里。'),
  (2, 'medium', REPEAT('M',2000)),
  (3, 'huge',   REPEAT('H',30000));

-- ---------- 10 分区表 ----------
-- RANGE 分区按 id 分三段。每个分区一个独立 .ibd 文件 —— 用来看「分区是文件级」。
DROP TABLE IF EXISTS t_part;
CREATE TABLE t_part (
  id  INT NOT NULL,
  gmt VARCHAR(10) NOT NULL,
  amt INT NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
PARTITION BY RANGE (id) (
  PARTITION p0 VALUES LESS THAN (1000),
  PARTITION p1 VALUES LESS THAN (2000),
  PARTITION p2 VALUES LESS THAN MAXVALUE
);

INSERT INTO t_part (id, gmt, amt)
SELECT id, '2026-12-07', amount FROM t_rows WHERE id < 2500;

-- ---------- 04 MVCC：留一张干净的表做快照对比 ----------
DROP TABLE IF EXISTS t_mvcc;
CREATE TABLE t_mvcc (
  id INT NOT NULL,
  v  VARCHAR(40) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO t_mvcc (id, v) VALUES (1, 'v0'), (2, 'v0'), (3, 'v0');

-- ---------- 06 锁：故意造一批"热点行" ----------
DROP TABLE IF EXISTS t_lock;
CREATE TABLE t_lock (
  id  INT NOT NULL,
  v   INT NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO t_lock (id, v) SELECT id, amount FROM t_rows WHERE id < 50;

ANALYZE TABLE t_deep, t_index, t_overflow, t_part, t_mvcc, t_lock, t_gap;

SELECT 'lab-setup done' AS status;
