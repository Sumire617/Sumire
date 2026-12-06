#!/usr/bin/env bash
# ============================================================================
# 一键搭建 MySQL 主从复制（GTID 自动定位）
# 前置：docker compose up -d 已完成，且主库健康检查通过
# 用法：bash scripts/setup-mysql-replica.sh
# ============================================================================
set -euo pipefail

COMPOSE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> 检查主库健康状态"
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql \
  mysqladmin ping -u root '''-proot123456'''

echo "==> 在从库上配置复制源并启动复制线程"
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql-replica \
  mysql -u root '''-proot123456''' -e "
    STOP REPLICA;
    RESET REPLICA ALL;
    CHANGE REPLICATION SOURCE TO
      SOURCE_HOST     = 'mysql',
      SOURCE_PORT     = 3306,
      SOURCE_USER     = 'repl',
      SOURCE_PASSWORD = 'repl123456',
      SOURCE_AUTO_POSITION = 1;
    START REPLICA;
  "

echo "==> 查看复制状态"
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql-replica \
  mysql -u root '''-proot123456''' -e "SHOW REPLICA STATUS\G" \
  | grep -E "Replica_IO_Running|Replica_SQL_Running|Seconds_Behind_Source|Last_IO_Error|Last_SQL_Error" || true

echo "==> 验证数据同步（主库写入，从库读取）"
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql \
  mysql -u root '''-proot123456''' dblab -e "
    INSERT INTO users (name, email, age, city) VALUES ('repl_test','repl_test@sqlforge.io',20,'北京');
  "
sleep 2
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql-replica \
  mysql -u root '''-proot123456''' dblab -e "
    SELECT id, name, email FROM users WHERE email = 'repl_test@sqlforge.io';
  "

echo "==> 完成。清理测试数据"
docker compose -f "${COMPOSE_DIR}/docker-compose.yml" exec -T mysql \
  mysql -u root '''-proot123456''' dblab -e "
    DELETE FROM users WHERE email = 'repl_test@sqlforge.io';
  "
