# -*- coding: utf-8 -*-
"""从 .ibd 字节里把 B+ 树整棵扒出来。

用途：给 02/03/08 章提供「真实树形」证据 —— 几层、每层几个节点、
扇出、每个叶页装了多少行、装满了多少、页是怎么串起来的、往哪边分裂。

用法:
    python tools/ibd-tree.py <file.ibd> <table-name>          # 打印 JSON
    python tools/ibd-tree.py --probe <file.ibd>                # 只看 index_id 分组
"""
import json
import os
import sys
import importlib.util

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# ibd-dump.py 文件名带连字符，常规 import 用不了，按路径加载
_spec = importlib.util.spec_from_file_location(
    "ibd_dump", os.path.join(os.path.dirname(os.path.abspath(__file__)), "ibd-dump.py"))
ibd_dump = importlib.util.module_from_spec(_spec)
sys.modules["ibd_dump"] = ibd_dump
_spec.loader.exec_module(ibd_dump)
globals().update({k: v for k, v in vars(ibd_dump).items() if not k.startswith("__")})

# ---- 每个表的索引清单（列顺序 = 索引里的列顺序）----
# clustered=True 表示聚簇索引（叶子页存整行）
# pk = 该索引的记录尾部带上的主键列（回表要用的）
INDEXES = {
    "t_deep": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_index": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
        {"name": "idx_email", "clustered": False, "cols": ["email"], "pk": ["id"]},
        {"name": "idx_city_email", "clustered": False, "cols": ["city", "email"], "pk": ["id"]},
    ],
    "t_rows": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_part": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_overflow": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_mvcc": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_lock": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
    "t_small": [
        {"name": "PRIMARY", "clustered": True, "cols": ["id"], "pk": []},
    ],
}

# 叶子页 / 内部页的页类型
PAGE_INDEX = 17855
PAGE_OVERFLOW = 17853

# 新增实验表的列定义（ibd-dump.py 的 SCHEMAS 里没有它们，
# 因为那套 SCHEMAS 喂给第 01 章的数据文件，不想把新表混进去）
SCHEMAS_EXT = {
    "t_deep": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "grp", "type": "tinyint", "nullable": False},
            {"name": "amount", "type": "int", "nullable": False},
            {"name": "label", "type": "varchar", "max": 80, "nullable": False},
        ],
    },
    "t_index": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "email", "type": "varchar", "max": 64, "nullable": False},
            {"name": "city", "type": "varchar", "max": 20, "nullable": False},
        ],
    },
    "t_part": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "gmt", "type": "varchar", "max": 10, "nullable": False},
            {"name": "amt", "type": "int", "nullable": False},
        ],
    },
    "t_overflow": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "head", "type": "varchar", "max": 20, "nullable": False},
            {"name": "body", "type": "text", "nullable": True},
        ],
    },
    "t_mvcc": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "v", "type": "varchar", "max": 40, "nullable": False},
        ],
    },
    "t_lock": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "v", "type": "int", "nullable": False},
        ],
    },
}


def scan_pages(path):
    """扫一遍 .ibd，把每页的摘要抽出来。"""
    size = os.path.getsize(path)
    n_pages = size // PAGE_SIZE
    pages = []
    by_type = {}
    with open(path, "rb") as f:
        for pno in range(n_pages):
            raw = f.read(PAGE_SIZE)
            if len(raw) < PAGE_SIZE:
                break
            fil = parse_fil_header(raw)
            t = fil["page_type_name"]
            by_type[t] = by_type.get(t, 0) + 1
            rec = {"page_no": pno, "type": t}
            if fil["page_type"] == PAGE_INDEX:
                ph = parse_page_header(raw)
                pdir = parse_page_directory(raw, ph["n_dir_slots"])
                rec.update({
                    "level": ph["level"],
                    "index_id": ph["index_id"],
                    "n_recs": ph["n_recs"],
                    "heap_top": ph["heap_top"],
                    "n_heap": ph["n_heap"],
                    "free": ph["free"],
                    "garbage": ph["garbage"],
                    "last_insert": ph["last_insert"],
                    "direction": ph["direction"],
                    "n_direction": ph["n_direction"],
                    "max_trx_id": ph["max_trx_id"],
                    "prev_page": fil["prev_page"],
                    "next_page": fil["next_page"],
                    "dir_start": pdir["start"],
                })
            pages.append(rec)
    return pages, by_type


def fill_pct(rec):
    """页的「堆区利用率」：真正装记录的空间占可用空间的比例。"""
    usable = rec["dir_start"] - HEAP_START
    if usable <= 0:
        return 0.0
    used = rec["heap_top"] - HEAP_START
    return round(used * 100.0 / usable, 1)


def read_page(path, pno):
    with open(path, "rb") as f:
        f.seek(pno * PAGE_SIZE)
        return f.read(PAGE_SIZE)


def node_ptrs(page, rec, key_cols):
    """内部页记录 = 键列 + 4 字节子页号。返回 [(key_values, child_page_no), ...]。"""
    out = []
    origin = 99  # infimum origin
    seen = 0
    while True:
        hdr = rec_header(page, origin)
        if hdr["status"] == 1:      # NODE_PTR
            vals, end = read_key_cols(page, origin, key_cols)
            child = u32(page, end)
            out.append((vals, child))
        elif hdr["status"] == 0:    # 普通记录出现在内部页 = 走到头了
            break
        nxt = hdr["next_signed"]
        if nxt == 0 or seen > 100000:
            break
        origin = (origin + nxt) % 65536
        seen += 1
    return out


def leaf_keys(page, rec, key_cols):
    """叶页首尾记录的键值（沿 next 链走，取第一条和最后一条）。

    注意：链的顺序是**键序**，不是物理存储序 —— 新记录永远追加到 heap_top，
    但链表插入位置按键排。所以链首 = 本页最小键。
    """
    origin = 99
    first = None
    last = None
    seen = 0
    while True:
        hdr = rec_header(page, origin)
        if hdr["status"] == 0:      # ORDINARY
            vals, _ = read_key_cols(page, origin, key_cols)
            if first is None:
                first = vals
            last = vals
        nxt = hdr["next_signed"]
        if nxt == 0 or seen > 100000:
            break
        origin = (origin + nxt) % 65536
        seen += 1
    return first, last


def read_key_cols(page, origin, key_cols):
    """读记录开头的几个键列的值，返回 (values, 数据区结束偏移)。

    只支持本实验台用到的类型：int（定长）、varchar（变长）。
    变长字段的长度字节在 NULL 位图之下的长度数组里，第一个变长字段的
    长度字节位于数组最高地址。
    """
    null_bytes = 0
    nulls_off = origin - REC_N_NEW_EXTRA_BYTES - 1
    lens_off = nulls_off - null_bytes
    varlen = [c for c in key_cols if c["type"] == "varchar"]
    lens = {}
    p = lens_off
    for c in varlen:
        if c["max"] <= 255:
            lens[c["name"]] = page[p]
            p -= 1
        else:
            b0 = page[p]
            if b0 & 0x80:
                lens[c["name"]] = ((b0 & 0x7F) << 8) | page[p - 1]
                p -= 2
            else:
                lens[c["name"]] = b0
                p -= 1
    off = origin
    vals = []
    for c in key_cols:
        if c["type"] == "int":
            raw = int.from_bytes(page[off:off + 4], "big") ^ 0x80000000
            vals.append(raw - 0x100000000 if raw >= 0x80000000 else raw)
            off += 4
        elif c["type"] == "varchar":
            n = lens[c["name"]]
            vals.append(page[off:off + n].decode("utf8", "replace"))
            off += n
        else:
            vals.append(None)
            break
    return vals, off


def col_defs(table, names):
    """从 ibd-dump 的 SCHEMAS（或本文件的 SCHEMAS_EXT）里取出列定义。"""
    schema = ibd_dump.SCHEMAS.get(table) or SCHEMAS_EXT.get(table)
    if not schema:
        return []
    by_name = {c["name"]: c for c in schema["cols"]}
    out = []
    for n in names:
        if n in by_name:
            out.append(by_name[n])
        else:
            out.append({"name": n, "type": "int", "nullable": False})
    return out


def build_index(index_id, idx_pages, path, meta, table):
    """一棵 B+ 树 = 一个 index_id 的所有页。"""
    key_cols = col_defs(table, meta["cols"])
    # 内部节点的记录 = 索引列 + 主键列（若主键不在索引列里）+ 4 字节子页号
    pk_cols = col_defs(table, meta.get("pk", []))
    node_cols = key_cols + [c for c in pk_cols if c["name"] not in
                             [k["name"] for k in key_cols]]
    levels = {}
    for p in idx_pages:
        lv = levels.setdefault(p["level"], {"level": p["level"], "pages": 0, "records": 0,
                                            "children": 0, "fills": [], "page_nos": []})
        lv["pages"] += 1
        lv["records"] += p["n_recs"]
        lv["children"] += p["n_direction"]
        lv["fills"].append(fill_pct(p))
        lv["page_nos"].append(p["page_no"])

    for lv in levels.values():
        f = lv["fills"]
        lv["fill_min"] = min(f) if f else 0
        lv["fill_max"] = max(f) if f else 0
        lv["fill_avg"] = round(sum(f) / len(f), 1) if f else 0
        lv["records_per_page_avg"] = round(lv["records"] / lv["pages"], 1) if lv["pages"] else 0
        del lv["fills"]

    # 根 = level 最大的那个页
    top_level = max(levels) if levels else 0
    root_candidates = [p for p in idx_pages if p["level"] == top_level]
    root = None
    if root_candidates:
        rp = root_candidates[0]
        raw = read_page(path, rp["page_no"])
        ptrs = node_ptrs(raw, rp, node_cols)
        root = {
            "page_no": rp["page_no"],
            "level": rp["level"],
            "n_recs": rp["n_recs"],
            "fill_pct": fill_pct(rp),
            "pointers": [{"keys": k, "child": c} for k, c in ptrs],
        }

    # 叶链：FIL header 的 prev/next 就是兄弟链
    leaves = sorted([p for p in idx_pages if p["level"] == 0], key=lambda p: p["page_no"])
    chain = []
    for p in leaves:
        raw = read_page(path, p["page_no"])
        first, last = leaf_keys(raw, p, key_cols)
        chain.append({
            "page_no": p["page_no"],
            "prev": p["prev_page"],
            "next": p["next_page"],
            "n_recs": p["n_recs"],
            "fill_pct": fill_pct(p),
            "heap_top": p["heap_top"],
            "dir_start": p["dir_start"],
            "garbage": p["garbage"],
            "free": p["free"],
            "n_heap": p["n_heap"],
            "direction": p["direction"],
            "n_direction": p["n_direction"],
            "last_insert": p["last_insert"],
            "max_trx_id": p["max_trx_id"],
            "key_first": first,
            "key_last": last,
        })

    # 分裂方向统计：PAGE_DIRECTION = RIGHT 说明最近一次插入把页撑开向右裂
    dirs = {"RIGHT": 0, "LEFT": 0, "SAME_REC": 0, "SAME_PAGE": 0, "NO_DIRECTION": 0}
    for p in idx_pages:
        d = p["direction"]
        dirs[{2: "RIGHT", 1: "LEFT", 3: "SAME_REC", 4: "SAME_PAGE", 0: "NO_DIRECTION"}.get(d, "NO_DIRECTION")] += 1

    return {
        "index_id": index_id,
        "name": meta["name"],
        "clustered": meta.get("clustered", False),
        "key_cols": meta["cols"],
        "pk_appended": meta.get("pk", []),
        "levels": [levels[k] for k in sorted(levels)],
        "root": root,
        "leaf_count": len(leaves),
        "leaf_chain": chain,
        "split_direction": dirs,
        "page_numbers": [p["page_no"] for p in idx_pages],
    }


def dump(path, table):
    pages, by_type = scan_pages(path)
    idx_pages = [p for p in pages if p["type"] == "INDEX"]
    groups = {}
    for p in idx_pages:
        groups.setdefault(p["index_id"], []).append(p)

    metas = INDEXES.get(table, [])
    # index_id → 索引定义：InnoDB 全局按「创建顺序」分配 index_id，
    # 所以一个表内按 index_id 升序 = 索引的声明顺序（PRIMARY 最先建）。
    trees = []
    ordered_groups = sorted(groups.items(), key=lambda kv: kv[0])
    for i, (iid, ps) in enumerate(ordered_groups):
        meta = metas[i] if i < len(metas) else {
            "name": "index_%d" % iid, "clustered": False, "cols": ["id"], "pk": []}
        trees.append(build_index(iid, ps, path, meta, table))

    return {
        "name": os.path.basename(path),
        "table": table,
        "size": os.path.getsize(path),
        "pages": len(pages),
        "by_type": by_type,
        "trees": trees,
    }


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 1
    if args[0] == "--probe":
        path = args[1]
        pages, by_type = scan_pages(path)
        groups = {}
        for p in pages:
            if p["type"] == "INDEX":
                groups.setdefault(p["index_id"], []).append(p)
        print("by_type:", by_type)
        for iid, ps in groups.items():
            lv = {}
            for p in ps:
                lv[p["level"]] = lv.get(p["level"], 0) + 1
            print("index_id=%d pages=%d levels=%s recs=%d" %
                  (iid, len(ps), lv, sum(p["n_recs"] for p in ps)))
        return 0
    path = args[0]
    table = args[1] if len(args) > 1 else os.path.basename(path)[:-4]
    print(json.dumps(dump(path, table), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
