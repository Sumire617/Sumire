# ============================================================================
# sqlforge MySQL 初始化脚本
# 由 scripts/start-local.ps1 自动执行（也可手动 source）
# 幂等：可重复执行，不会重复灌数据
# 重置数据：删除 .runtime 目录后重新执行 start-local.ps1
# 注意：数据生成 100 万行订单，约需 30~90 秒
# ============================================================================

-- ---------------------------------------------------------------------------
-- 复制账号（主从复制实验用）。使用默认认证插件，兼容 MySQL 8.0 / 9.x
-- ---------------------------------------------------------------------------
CREATE USER IF NOT EXISTS 'repl'@'%' IDENTIFIED BY 'repl123456';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'%';
FLUSH PRIVILEGES;

-- ---------------------------------------------------------------------------
-- 实验库（Docker 场景由 MYSQL_DATABASE 创建；本机场景在此显式创建）
-- ---------------------------------------------------------------------------
CREATE DATABASE IF NOT EXISTS dblab DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE dblab;

-- ---------------------------------------------------------------------------
-- 1. 用户表：覆盖 唯一索引 / 联合索引 / 最左前缀 / 回表 / 覆盖索引
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name       VARCHAR(64)     NOT NULL,
  email      VARCHAR(128)    NOT NULL,
  age        TINYINT UNSIGNED NOT NULL DEFAULT 0,
  city       VARCHAR(32)     NOT NULL DEFAULT 'unknown',
  status     TINYINT         NOT NULL DEFAULT 1,
  created_at DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_email (email),
  KEY idx_city_age (city, age),
  KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户主表';

-- ---------------------------------------------------------------------------
-- 2. 订单表：覆盖 覆盖索引 / 索引失效 / 深度分页 / 大表 DDL
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id    BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  amount     DECIMAL(10,2)    NOT NULL DEFAULT 0,
  status     TINYINT          NOT NULL DEFAULT 0,
  created_at DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_user_created (user_id, created_at),
  KEY idx_status_created (status, created_at),
  KEY idx_product (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单主表';

-- ---------------------------------------------------------------------------
-- 3. 商品表：覆盖 范围查询 / 索引下推 / 分组聚合
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS products (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name       VARCHAR(128)    NOT NULL,
  category   VARCHAR(32)     NOT NULL,
  price      DECIMAL(10,2)    NOT NULL DEFAULT 0,
  stock      INT              NOT NULL DEFAULT 0,
  updated_at DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_category_price (category, price)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='商品表';

-- ---------------------------------------------------------------------------
-- 4. 账户表：事务 / 隔离级别 / MVCC / 锁实验
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS account (
  id       BIGINT UNSIGNED NOT NULL,
  name     VARCHAR(32)     NOT NULL,
  balance DECIMAL(12,2)    NOT NULL DEFAULT 0,
  version  INT             NOT NULL DEFAULT 0,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='账户表（转账实验）';

INSERT IGNORE INTO account (id, name, balance) VALUES (1, 'A', 1000.00), (2, 'B', 1000.00);

-- ---------------------------------------------------------------------------
-- 5. 库存表：间隙锁 / 死锁实验
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock (
  id       INT          NOT NULL,
  name     VARCHAR(32)  NOT NULL,
  quantity INT          NOT NULL DEFAULT 0,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='库存表（死锁实验）';

INSERT IGNORE INTO stock (id, name, quantity) VALUES (1, '商品A', 100), (2, '商品B', 100), (3, '商品C', 100);

-- ---------------------------------------------------------------------------
-- 6. 部门 / 员工：JOIN 与索引失效实验
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dept (
  id   INT         NOT NULL,
  name VARCHAR(32) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS employee (
  id      INT          NOT NULL,
  name    VARCHAR(32)  NOT NULL,
  dept_id INT          NOT NULL,
  salary  DECIMAL(10,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_dept (dept_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO dept (id, name) VALUES (1,'研发'),(2,'测试'),(3,'产品');
INSERT IGNORE INTO employee (id, name, dept_id, salary)
  VALUES (1,'张三',1,30000),(2,'李四',1,25000),(3,'王五',2,20000),(4,'赵六',3,18000);

-- ---------------------------------------------------------------------------
-- 7. 消息表：唯一索引与幂等 / 事务回滚实验
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS message_log (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  biz_id      VARCHAR(64)     NOT NULL,
  payload     VARCHAR(255)    NOT NULL,
  status      TINYINT         NOT NULL DEFAULT 0,
  created_at  DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_biz (biz_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='业务消息表（幂等实验）';

-- ---------------------------------------------------------------------------
-- 8. 序列号表：分布式 ID 发号器实验
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS id_generator (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  biz_tag    VARCHAR(32)     NOT NULL,
  max_id     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  step       INT             NOT NULL DEFAULT 1,
  updated_at DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tag (biz_tag)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='号段模式发号器';

INSERT IGNORE INTO id_generator (biz_tag, max_id, step) VALUES ('order', 0, 100);

-- ============================================================================
-- 测试数据生成（幂等：仅当表为空时才灌）
-- ============================================================================
SET SESSION cte_max_recursion_depth = 1000000;

-- 20 万用户：覆盖不同城市、年龄段、状态
SET @users_cnt = (SELECT COUNT(*) FROM users);
INSERT INTO users (name, email, age, city, status, created_at)
WITH RECURSIVE seq(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 200000
)
SELECT
  CONCAT('user_', n),
  CONCAT('user_', n, '@sqlforge.io'),
  18 + (n % 43),
  ELT(1 + (n % 8), '北京','上海','广州','深圳','杭州','成都','武汉','西安'),
  n % 3,
  NOW() - INTERVAL (n % 365) DAY
FROM seq
WHERE @users_cnt = 0;

-- 100 万订单：user_id % 10 = 0 的是热点用户（数据倾斜实验用）
SET @orders_cnt = (SELECT COUNT(*) FROM orders);
INSERT INTO orders (user_id, product_id, amount, status, created_at)
WITH RECURSIVE seq(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000000
)
SELECT
  CASE WHEN n % 10 = 0 THEN (n % 100) + 1 ELSE (n % 200000) + 1 END,
  (n % 5000) + 1,
  ROUND(10 + (n % 100000) / 100, 2),
  n % 5,
  NOW() - INTERVAL (n % 180) DAY
FROM seq
WHERE @orders_cnt = 0;

-- 5000 个商品
SET @products_cnt = (SELECT COUNT(*) FROM products);
INSERT INTO products (name, category, price, stock)
WITH RECURSIVE seq(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5000
)
SELECT
  CONCAT('product_', n),
  ELT(1 + (n % 10), '数码','服饰','食品','家居','运动','美妆','母婴','图书','汽车','宠物'),
  ROUND(1 + (n % 100000) / 100, 2),
  n % 1000
FROM seq
WHERE @products_cnt = 0;

-- 数据分布检查（验证"数据倾斜"与"最左前缀"）
SELECT 'users_by_city' AS stat, city, COUNT(*) AS cnt FROM users GROUP BY city ORDER BY cnt DESC;
SELECT 'orders_by_user_top10' AS stat, user_id, COUNT(*) AS cnt FROM orders GROUP BY user_id ORDER BY cnt DESC LIMIT 10;
