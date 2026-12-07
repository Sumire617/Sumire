# -*- coding: utf-8 -*-
"""从活着的 MySQL 里抓运行时证据，生成站点用的 mysql/data/innodb-lab2.js。

覆盖：缓冲池 / undo / redo / 锁 / 优化器 / 分区 / MVCC / 关键变量。
所有结果都是现场跑出来的，页面上的每个数字都能在这里找到出处。

用法:
    python tools/lab-runtime.py mysql/data/innodb-lab2.js
"""
import json
import os
import re
import sys
import threading
import time

import pymysql

HOST = "127.0.0.1"
PORT = 3307
USER = "root"
PWD = "root123456"
DB = "innodb_lab"
DATADIR = r"G:\Sumire\sqlforge\.runtime\mysql\data"


def conn(db=DB, autocommit=True):
    return pymysql.connect(host=HOST, port=PORT, user=USER, password=PWD,
                           database=db, charset="utf8mb4", autocommit=autocommit)


def q(sql, db=DB):
    """跑一条 SQL，返回 ((表头, 行列表), "")。失败返回 (None, 错误文本)。"""
    c = None
    try:
        c = conn(db)
        with c.cursor() as cur:
            cur.execute(sql)
            head = [d[0] for d in cur.description] if cur.description else []
            rows = [list(r) for r in cur.fetchall()] if cur.description else []
        return (head, rows), ""
    except Exception as e:  # noqa: BLE001
        return None, str(e)
    finally:
        if c:
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass


def table(name, sql, db=DB):
    """跑一条 SQL，存成 {columns:[...], rows:[[...]]}。失败就记下错误。"""
    r, err = q(sql, db)
    if r is None:
        return {"error": err}
    head, rows = r
    return {"columns": head, "rows": rows}


def note(x):
    """把 Decimal / bytes 之类转成能进 JSON 的东西。"""
    if isinstance(x, (bytes, bytearray)):
        return x.hex(" ")
    if isinstance(x, (int, float, str)) or x is None:
        return x
    return str(x)


# ============================================================
# 锁
# ============================================================

LOCK_SQL = """
  SELECT OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
  FROM performance_schema.data_locks
  WHERE OBJECT_SCHEMA = 'innodb_lab'
  ORDER BY LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
"""


def _lock_snapshot(scn, session_sql, label, expect):
    """在一个会话里跑 session_sql，然后抓这一刻的 data_locks。"""
    res = {"label": label, "expect": expect, "locks": None, "error": None}
    c = None
    try:
        c = conn(autocommit=True)
        cur = c.cursor()
        for stmt in [s.strip() for s in session_sql.split(";") if s.strip()]:
            cur.execute(stmt)
        res["locks"] = table("locks", LOCK_SQL)
        try:
            cur.execute("ROLLBACK")
        except Exception:  # noqa: BLE001
            pass
    except Exception as e:  # noqa: BLE001
        res["error"] = str(e)
    finally:
        if c:
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
    return res


def capture_locks():
    """四种锁形态 + 一次真实的锁等待。"""
    res = {
        "scenarios": [],
        "wait": {},
        "note": "LOCK_DATA 是被锁住的那条记录；间隙锁的 LOCK_DATA 指向间隙右边那条记录。",
    }
    res["scenarios"].append(_lock_snapshot(
        "record",
        "BEGIN; UPDATE t_gap SET v = v + 1 WHERE id = 20",
        "唯一索引等值命中 → 行锁",
        "锁住 id=20 这一条记录本身，不碰前后间隙。"))
    res["scenarios"].append(_lock_snapshot(
        "gap",
        "BEGIN; UPDATE t_gap SET v = v + 1 WHERE id = 15",
        "不存在的键 → 间隙锁",
        "id=15 落在 (10,20) 这段间隙里，锁住整段间隙防止插入。"))
    res["scenarios"].append(_lock_snapshot(
        "next_key",
        "BEGIN; SELECT * FROM t_gap WHERE id BETWEEN 10 AND 30 FOR UPDATE",
        "范围扫描 → next-key 锁",
        "区间内每条记录 + 每个间隙一起锁住。"))
    res["scenarios"].append(_lock_snapshot(
        "lock_share",
        "BEGIN; SELECT * FROM t_gap WHERE id = 20 FOR SHARE",
        "共享锁",
        "S 锁，多个读者可并存，写者要等。"))

    # ---- 真实的锁等待：A 锁住，A 不放，B 排队 ----
    ca = cb = None
    try:
        ca = conn(autocommit=True)
        cb = conn(autocommit=True)
        cda = ca.cursor()
        cdb = cb.cursor()
        cda.execute("BEGIN")
        cda.execute("UPDATE t_lock SET v = v + 1 WHERE id = 1")

        err = []

        def waiter():
            try:
                cdb.execute("SET SESSION innodb_lock_wait_timeout = 30")
                cdb.execute("BEGIN")
                cdb.execute("UPDATE t_lock SET v = v + 1 WHERE id = 1")
            except Exception as e:  # noqa: BLE001
                err.append(str(e))

        th = threading.Thread(target=waiter)
        th.start()
        time.sleep(1.5)

        res["wait"] = {
            "scenario": "会话 A：UPDATE t_lock WHERE id=1（拿到 X 锁，不提交）\n"
                        "会话 B：UPDATE t_lock WHERE id=1（等待）",
            "locks": table("locks", LOCK_SQL),
            "waits": table("waits", """
              SELECT REQUESTING_ENGINE_TRANSACTION_ID AS req_trx,
                     REQUESTING_THREAD_ID              AS req_thread,
                     BLOCKING_ENGINE_TRANSACTION_ID   AS blk_trx,
                     BLOCKING_THREAD_ID               AS blk_thread
              FROM performance_schema.data_lock_waits
            """),
            "trx": table("trx", """
              SELECT trx_id, trx_state, trx_mysql_thread_id, trx_wait_started,
                     trx_rows_locked, trx_rows_modified, trx_query
              FROM INFORMATION_SCHEMA.INNODB_TRX
            """),
        }
        cda.execute("COMMIT")
        th.join(timeout=35)
        if err:
            res["wait"]["waiter_result"] = err[0]
    except Exception as e:  # noqa: BLE001
        res["wait"]["error"] = str(e)
    finally:
        for c in (ca, cb):
            if c:
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass
    return res


# ============================================================
# MVCC
# ============================================================

def capture_mvcc():
    """快照读：另一个会话提交之后，本会话还能不能看见旧值。"""
    res = {
        "scenario": "会话 A：BEGIN + SELECT（建立快照）\n"
                    "会话 B：UPDATE（自动提交）\n"
                    "会话 A：再 SELECT → 仍是旧值\n"
                    "会话 A：COMMIT 后再 SELECT → 新值",
        "isolation": None, "before": None, "other_session_sees": None,
        "after": None, "after_commit": None, "trx": None,
    }
    ca = cb = None
    try:
        ca = conn(autocommit=True)
        cb = conn(autocommit=True)
        cda = ca.cursor()
        cdb = cb.cursor()
        cdb.execute("SELECT @@transaction_isolation")
        res["isolation"] = cdb.fetchone()[0]

        cda.execute("BEGIN")
        cda.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["before"] = [list(r) for r in cda.fetchall()]

        cdb.execute("UPDATE t_mvcc SET v = 'v1-committed' WHERE id = 1")
        cdb.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["other_session_sees"] = [list(r) for r in cdb.fetchall()]

        cda.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["after"] = [list(r) for r in cda.fetchall()]

        cda.execute("COMMIT")
        cda.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["after_commit"] = [list(r) for r in cda.fetchall()]

        res["trx"] = table("trx", """
          SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id,
                 trx_isolation_level, trx_rows_modified, trx_query
          FROM INFORMATION_SCHEMA.INNODB_TRX
        """)

        # 还原数据，免得影响后面抓取
        cdb.execute("UPDATE t_mvcc SET v = 'v0' WHERE id = 1")
    except Exception as e:  # noqa: BLE001
        res["error"] = str(e)
    finally:
        for c in (ca, cb):
            if c:
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass
    return res


# ============================================================
# 优化器
# ============================================================

def capture_optimizer():
    res = {"queries": []}
    cases = [
        ("主键点查", "SELECT * FROM t_index WHERE id = 1234"),
        ("二级索引查全行（要回表）", "SELECT * FROM t_index WHERE email = 'user00001234@example.com'"),
        ("二级索引查单列（覆盖索引，不回表）", "SELECT email FROM t_index WHERE email = 'user00001234@example.com'"),
        ("复合索引只用到前缀", "SELECT * FROM t_index WHERE city = 'city7'"),
        ("复合索引用到完整前缀", "SELECT * FROM t_index WHERE city = 'city7' AND email = 'user00000070@example.com'"),
        ("主键范围扫描", "SELECT * FROM t_index WHERE id BETWEEN 500 AND 900"),
        ("深树上的主键范围", "SELECT COUNT(*) FROM t_deep WHERE id BETWEEN 100000 AND 110000"),
        ("有索引但列没被用上", "SELECT * FROM t_index WHERE city = 'city7' AND email LIKE 'user0000%'"),
        ("函数包住索引列", "SELECT * FROM t_index WHERE UPPER(email) = 'USER00001234@EXAMPLE.COM'"),
    ]
    for title, sql in cases:
        item = {"title": title, "sql": sql}
        r, err = q("EXPLAIN FORMAT=JSON " + sql)
        if r is None:
            item["error"] = err
        else:
            item["explain_json"] = r[1][0][0] if r[1] and r[1][0] else ""
        r2, err2 = q("EXPLAIN " + sql)
        if r2 is not None:
            item["explain"] = {"columns": r2[0], "rows": [[note(v) for v in row] for row in r2[1]]}
        else:
            item["explain_error"] = err2
        res["queries"].append(item)

    res["index_stats"] = table("idx_stats", """
      SELECT TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, CARDINALITY,
             NULLABLE, INDEX_TYPE, IS_VISIBLE
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA='innodb_lab'
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
    """)
    res["index_size"] = table("idx_size", """
      SELECT TABLE_NAME, INDEX_NAME,
             STAT_VALUE * @@innodb_page_size AS size_bytes
      FROM mysql.innodb_index_stats
      WHERE stat_name='size' AND table_name LIKE 't\_%'
      ORDER BY TABLE_NAME, INDEX_NAME
    """)
    res["table_card"] = table("tbl_card", """
      SELECT TABLE_NAME, TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, AVG_ROW_LENGTH,
             ENGINE
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA='innodb_lab' ORDER BY TABLE_NAME
    """)
    return res


# ============================================================
# 主流程
# ============================================================

def capture_variables():
    """逐个取变量 —— 9.2 里有些变量名已经没了，缺一个不该拖垮整张表。"""
    names = [
        ("version", "@@version"),
        ("page_size", "@@innodb_page_size"),
        ("file_per_table", "@@innodb_file_per_table"),
        ("buffer_pool_size", "@@innodb_buffer_pool_size"),
        ("buffer_pool_instances", "@@innodb_buffer_pool_instances"),
        ("buffer_pool_chunk_size", "@@innodb_buffer_pool_chunk_size"),
        ("redo_log_capacity", "@@innodb_redo_log_capacity"),
        ("log_file_size", "@@innodb_log_file_size"),
        ("log_buffer_size", "@@innodb_log_buffer_size"),
        ("flush_log_at_trx_commit", "@@innodb_flush_log_at_trx_commit"),
        ("doublewrite", "@@innodb_doublewrite"),
        ("old_blocks_pct", "@@innodb_old_blocks_pct"),
        ("old_blocks_time", "@@innodb_old_blocks_time"),
        ("purge_threads", "@@innodb_purge_threads"),
        ("read_io_threads", "@@innodb_read_io_threads"),
        ("write_io_threads", "@@innodb_write_io_threads"),
        ("lock_wait_timeout", "@@innodb_lock_wait_timeout"),
        ("transaction_isolation", "@@transaction_isolation"),
        ("stats_sample_pages", "@@innodb_stats_persistent_sample_pages"),
        ("change_buffering", "@@innodb_change_buffering"),
    ]
    c = conn()
    vals = {}
    missing = []
    try:
        cur = c.cursor()
        for label, expr in names:
            try:
                cur.execute("SELECT " + expr)
                row = cur.fetchone()
                vals[label] = note(row[0]) if row else None
            except Exception as e:  # noqa: BLE001
                missing.append("%s (%s)" % (label, str(e)[:60]))
                vals[label] = None
    finally:
        c.close()
    vals["page_size_kb"] = (vals.get("page_size") or 0) // 1024
    return {"values": vals, "missing": missing}


def capture_buffer_pool():
    out = {}
    out["stats"] = table("bp_stats", """
      SELECT DATABASE_PAGES, FREE_BUFFERS, HIT_RATE, LRU_IO_CURRENT, LRU_IO_TOTAL,
             MODIFIED_DATABASE_PAGES, NOT_YOUNG_MAKE_PER_THOUSAND_GETS,
             NUMBER_PAGES_CREATED
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_POOL_STATS
    """)
    out["by_type"] = table("bptype", """
      SELECT PAGE_TYPE, COUNT(*) AS n
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_PAGE
      GROUP BY PAGE_TYPE ORDER BY n DESC
    """)
    out["pages"] = table("bpp", """
      SELECT POOL_ID, BLOCK_ID, SPACE, PAGE_NUMBER, PAGE_TYPE, PAGE_STATE,
             TABLE_NAME, INDEX_NAME, NUMBER_RECORDS, DATA_SIZE,
             IS_OLD, IS_STALE, FIX_COUNT, FREE_PAGE_CLOCK, ACCESS_TIME
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_PAGE
      WHERE TABLE_NAME LIKE '`innodb_lab`.`%'
      ORDER BY TABLE_NAME, PAGE_NUMBER
      LIMIT 300
    """)
    out["dirty"] = table("dirty", """
      SELECT TABLE_NAME, INDEX_NAME, COUNT(*) AS n, SUM(NUMBER_RECORDS) AS recs,
             SUM(DATA_SIZE) AS bytes
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_PAGE
      WHERE TABLE_NAME LIKE '`innodb_lab`.`%'
      GROUP BY TABLE_NAME, INDEX_NAME ORDER BY n DESC
    """)
    out["lru"] = table("lru", """
      SELECT PAGE_TYPE, IS_OLD, COUNT(*) AS n
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_PAGE_LRU
      GROUP BY PAGE_TYPE, IS_OLD ORDER BY n DESC
    """)
    return out


def capture_undo():
    out = {}
    out["spaces"] = table("undo_spaces", """
      SELECT SPACE, NAME, SPACE_TYPE, ROW_FORMAT, PAGE_SIZE, FILE_SIZE,
             ALLOCATED_SIZE, AUTOEXTEND_SIZE
      FROM INFORMATION_SCHEMA.INNODB_TABLESPACES
      WHERE SPACE_TYPE = 'Undo'
    """)
    out["trx"] = table("undo_trx", """
      SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_query,
             trx_isolation_level, trx_rows_locked, trx_rows_modified,
             trx_lock_memory_bytes
      FROM INFORMATION_SCHEMA.INNODB_TRX
    """)
    out["metrics"] = table("undo_metrics", """
      SELECT NAME, SUBSYSTEM, COUNT, MAX_COUNT, MIN_COUNT, AVG_COUNT, COMMENT
      FROM INFORMATION_SCHEMA.INNODB_METRICS
      WHERE NAME LIKE '%undo%' OR NAME LIKE '%history%' OR NAME LIKE '%rseg%'
         OR NAME LIKE 'trx_%'
      ORDER BY NAME
    """)
    # undo 里的页：缓冲池里能看到 UNDO_LOG 页
    out["pages"] = table("undo_pages", """
      SELECT PAGE_TYPE, IS_OLD, COUNT(*) AS n
      FROM INFORMATION_SCHEMA.INNODB_BUFFER_PAGE
      WHERE PAGE_TYPE = 'UNDO_LOG'
      GROUP BY PAGE_TYPE, IS_OLD
    """)

    # ---- 造一个真实的「长事务」，看 undo 历史列表怎么涨 ----
    # 长事务不提交 → purge 不能清掉它的旧版本 → history list length 变长
    res = {"scenario": "会话 A：BEGIN + UPDATE（不提交）\n"
                       "→ A 看不到自己的旧版本（自己读自己的写）\n"
                       "→ B 能看到旧版本（因为 A 没提交）\n"
                       "→ history list length 变长",
           "a_reads": None, "b_reads": None, "history_before": None,
           "history_after": None, "trx_during": None}
    ca = cb = None
    try:
        ca = conn(autocommit=True)
        cb = conn(autocommit=True)
        cda = ca.cursor()
        cdb = cb.cursor()

        r, _ = q("SHOW ENGINE INNODB STATUS", db=None)
        if r and r[1]:
            v = r[1][0][r[0].index("Status")]
            m = re.search(r"History list length (\d+)", v)
            if m:
                res["history_before"] = int(m.group(1))

        cda.execute("BEGIN")
        cda.execute("UPDATE t_mvcc SET v = 'v1-long-trx' WHERE id = 1")
        cda.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["a_reads"] = [list(r) for r in cda.fetchall()]

        cdb.execute("SELECT id, v FROM t_mvcc WHERE id = 1")
        res["b_reads"] = [list(r) for r in cdb.fetchall()]

        res["trx_during"] = table("trx_during", """
          SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id,
                 trx_rows_modified, trx_query
          FROM INFORMATION_SCHEMA.INNODB_TRX
        """)

        r, _ = q("SHOW ENGINE INNODB STATUS", db=None)
        if r and r[1]:
            v = r[1][0][r[0].index("Status")]
            m = re.search(r"History list length (\d+)", v)
            if m:
                res["history_after"] = int(m.group(1))

        cda.execute("ROLLBACK")
    except Exception as e:  # noqa: BLE001
        res["error"] = str(e)
    finally:
        for c in (ca, cb):
            if c:
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass
    out["long_trx"] = res
    return out


def _split_status_sections(v):
    """把 SHOW ENGINE INNODB STATUS 按段拆开。

    9.2 的段头是单横线（------------\nLOG\n------------），
    8.0 是三横线（--- LOG ---）。两种都认。
    """
    secs = {}
    pat = re.compile(r"^-{3,}\n(.+?)\n-{3,}$", re.M)
    marks = list(pat.finditer(v))
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(v)
        secs[m.group(1).strip()] = v[m.end():end].strip()
    return secs


def capture_redo():
    out = {}
    out["log_status"] = table("log_status", """
      SELECT SERVER_UUID, LOCAL, REPLICATION, STORAGE_ENGINES
      FROM performance_schema.log_status
    """)
    r, err = q("SHOW ENGINE INNODB STATUS", db=None)
    if r is not None and r[1]:
        try:
            v = r[1][0][r[0].index("Status")]
            secs = _split_status_sections(v)
            out["sections"] = sorted(secs.keys())
            out["log_section"] = secs.get("LOG", "")
            out["transactions_section"] = secs.get("TRANSACTIONS", "")
            out["file_io_section"] = secs.get("FILE I/O", "")
            out["buffer_pool_section"] = secs.get("BUFFER POOL AND MEMORY", "")
            out["full"] = v
        except Exception as e:  # noqa: BLE001
            out["error"] = str(e)
    else:
        out["error"] = err

    # 磁盘上的 redo 文件 + 512 字节块头
    redo_dir = os.path.join(DATADIR, "#innodb_redo")
    blocks = []
    files = []
    if os.path.isdir(redo_dir):
        for nm in sorted(n for n in os.listdir(redo_dir) if n.startswith("#ib_redo")):
            p = os.path.join(redo_dir, nm)
            files.append({"file": nm, "size": os.path.getsize(p)})
    for d in files[:2]:
        p = os.path.join(redo_dir, d["file"])
        try:
            with open(p, "rb") as f:
                head = f.read(512)
        except Exception as e:  # noqa: BLE001
            blocks.append({"file": d["file"], "error": str(e)})
            continue
        item = {
            "file": d["file"], "size": d["size"],
            "header_hex": head[:64].hex(" "),
            "header_ascii": "".join(chr(b) if 32 <= b < 127 else "." for b in head[:64]),
        }
        if len(head) >= 24:
            item["magic"] = head[:4].hex()
            item["lsn"] = int.from_bytes(head[4:12], "little")
            item["checkpoint_no"] = int.from_bytes(head[12:16], "little")
            item["data_size"] = int.from_bytes(head[16:20], "little")
        blocks.append(item)
    out["files"] = files
    out["blocks"] = blocks

    out["metrics"] = table("redo_metrics", """
      SELECT NAME, SUBSYSTEM, COUNT, MAX_COUNT, AVG_COUNT, COMMENT
      FROM INFORMATION_SCHEMA.INNODB_METRICS
      WHERE NAME LIKE '%log%' OR NAME LIKE '%redo%' OR NAME LIKE '%checkpoint%'
      ORDER BY NAME
    """)

    # ---- LSN 随事务推进 ----
    def lsn_now():
        r, _ = q("SHOW ENGINE INNODB STATUS", db=None)
        if not r or not r[1]:
            return None
        v = r[1][0][r[0].index("Status")]
        m = re.search(r"Log sequence number\s+(\d+)", v)
        return int(m.group(1)) if m else None

    steps = [{"step": "起点", "lsn": lsn_now()}]
    c = None
    try:
        c = conn(autocommit=True)
        cur = c.cursor()
        for i in range(3):
            cur.execute("INSERT INTO t_mvcc (id, v) VALUES (%s, %s)", (100 + i, "redo-probe"))
            steps.append({"step": "第 %d 次 INSERT 后" % (i + 1), "lsn": lsn_now()})
        cur.execute("DELETE FROM t_mvcc WHERE id >= 100")
        steps.append({"step": "DELETE 后", "lsn": lsn_now()})
    except Exception as e:  # noqa: BLE001
        steps.append({"step": "错误", "lsn": None, "error": str(e)})
    finally:
        if c:
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
    out["lsn_steps"] = steps
    return out


def capture_partitions():
    out = {}
    out["info"] = table("partitions", """
      SELECT TABLE_NAME, PARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION,
             PARTITION_DESCRIPTION, PARTITION_ORDINAL_POSITION, TABLE_ROWS,
             DATA_LENGTH, INDEX_LENGTH
      FROM INFORMATION_SCHEMA.PARTITIONS
      WHERE TABLE_SCHEMA='innodb_lab' AND PARTITION_NAME IS NOT NULL
      ORDER BY TABLE_NAME, PARTITION_ORDINAL_POSITION
    """)
    files = []
    # MySQL 9.2 的分区 .ibd 直接躺在 schema 目录下，文件名是 <表名>#p#<分区>.ibd，
    # 没有 t_part/ 子目录。
    d = os.path.join(DATADIR, DB)
    if os.path.isdir(d):
        for nm in sorted(os.listdir(d)):
            if not nm.startswith("t_part#p#") or not nm.endswith(".ibd"):
                continue
            p = os.path.join(d, nm)
            files.append({"file": nm, "size": os.path.getsize(p),
                          "pages": os.path.getsize(p) // 16384})
    out["files"] = files
    return out


def main():
    out = {}
    out["meta"] = {
        "mysql": "9.2.0",
        "host": "%s:%s" % (HOST, PORT),
        "db": DB,
        "datadir": DATADIR,
        "captured_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    out["variables"] = capture_variables()
    out["buffer_pool"] = capture_buffer_pool()
    out["undo"] = capture_undo()
    out["redo"] = capture_redo()
    out["locks"] = capture_locks()
    out["optimizer"] = capture_optimizer()
    out["partitions"] = capture_partitions()
    out["mvcc"] = capture_mvcc()

    dst = sys.argv[1] if len(sys.argv) > 1 else \
        os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     "mysql", "data", "innodb-lab2.js")
    body = json.dumps(out, ensure_ascii=False, separators=(",", ":"),
                      default=lambda o: str(o))
    with open(dst, "w", encoding="utf-8") as f:
        f.write("/* 由 tools/lab-runtime.py 自动生成，请勿手改。\n")
        f.write("   数据来源：MySQL 9.2.0 @ 127.0.0.1:3307，库 innodb_lab 的现场查询结果。\n")
        f.write("   重新生成：python tools/lab-runtime.py mysql/data/innodb-lab2.js */\n")
        f.write("window.MYSQL_LAB2 = ")
        f.write(body)
        f.write(";\n")
    print("wrote", dst, os.path.getsize(dst), "bytes")
    bad = 0
    for k, v in out.items():
        if isinstance(v, dict):
            for kk, vv in v.items():
                if isinstance(vv, dict) and "error" in vv:
                    print("  !! error in %s.%s: %s" % (k, kk, vv["error"][:160]))
                    bad += 1
    print("errors:", bad)
    return 0


if __name__ == "__main__":
    sys.exit(main())
