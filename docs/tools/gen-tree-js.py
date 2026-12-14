# -*- coding: utf-8 -*-
"""从 .ibd 字节里扒出 B+ 树 / 页 / 记录三层证据，生成 mysql/data/innodb-tree.js。

给 02(B+树) / 03(二级索引与回表) / 07(Buffer Pool) / 08(大字段) / 10(分区) 章供料。
每个数字都是从磁盘字节里读出来的，页面上的说法都能在这里找到出处。

用法:
    python tools/gen-tree-js.py mysql/data/innodb-tree.js
"""
import json
import os
import sys
import importlib.util

HERE = os.path.dirname(os.path.abspath(__file__))
DATADIR = r"G:\Sumire\sqlforge\.runtime\mysql\data"
DB = "innodb_lab"


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, filename))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ibd_dump = _load("ibd_dump", "ibd-dump.py")
tree = _load("ibd_tree", "ibd-tree.py")


def ibd_path(table):
    return os.path.join(DATADIR, DB, table + ".ibd")


def hexdump(b, width=16):
    out = []
    for i in range(0, len(b), width):
        chunk = b[i:i + width]
        hx = " ".join("%02x" % c for c in chunk)
        asc = "".join(chr(c) if 32 <= c < 127 else "." for c in chunk)
        out.append("%04x  %-*s  |%s|" % (i, width * 3 - 1, hx, asc))
    return out


def page_slices(page):
    """把一个页按 InnoDB 的物理分区切开，返回各段的字节与偏移。"""
    return {
        "fil_header": {"offset": 0, "size": 38, "hex": page[0:38].hex(" ")},
        "page_header": {"offset": 38, "size": 56, "hex": page[38:94].hex(" ")},
        "infimum": {"offset": 94, "size": 26, "hex": page[94:120].hex(" ")},
        "heap": {"offset": 120, "size": 0, "hex": ""},
        "page_dir": {"offset": 0, "size": 0, "hex": ""},
        "fil_trailer": {"offset": 16376, "size": 8, "hex": page[16376:16384].hex(" ")},
    }


def decode_fields(page, origin, cols):
    """按给定的列清单解一条记录。

    ibd_dump.record_fields 会自动塞进聚簇索引的隐藏列（DB_TRX_ID / DB_ROLL_PTR），
    二级索引没有这两列 —— 所以这里自己解一遍，只认传进来的列。

    物理排布（低地址 → 高地址）：
        [变长长度数组][NULL 位图][5 字节记录头][字段数据]
    变长长度数组里第一个变长字段的长度字节在**最高地址**。
    """
    nullable = [c for c in cols if c.get("nullable")]
    null_bytes = (len(nullable) + 7) // 8
    nulls_off = origin - 6
    lens_off = nulls_off - null_bytes

    is_null = {}
    for i, c in enumerate(nullable):
        byte_off = nulls_off - (i // 8)
        is_null[c["name"]] = bool(page[byte_off] & (1 << (i % 8)))

    varlen_fields = [c for c in cols
                     if c["type"] == "varchar" and not is_null.get(c["name"])]
    lens = {}
    p = lens_off
    for c in varlen_fields:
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
    values = []
    for c in cols:
        name = c["name"]
        if is_null.get(name):
            values.append({"name": name, "value": None, "offset": None, "bytes": 0})
            continue
        if c["type"] == "hidden_trx":
            values.append({"name": name, "value": page[off:off + 6].hex(),
                           "offset": off, "bytes": 6})
            off += 6
        elif c["type"] == "hidden_roll":
            values.append({"name": name, "value": page[off:off + 7].hex(),
                           "offset": off, "bytes": 7})
            off += 7
        elif c["type"] == "child":
            values.append({"name": name, "value": ibd_dump.u32(page, off),
                           "offset": off, "bytes": 4})
            off += 4
        elif c["type"] == "varchar":
            n = lens[name]
            raw = page[off:off + n]
            try:
                txt = raw.decode("utf-8")
            except UnicodeDecodeError:
                txt = raw.hex()
            values.append({"name": name, "value": txt, "offset": off, "bytes": n,
                           "hex": raw.hex()})
            off += n
        else:
            width = ibd_dump.FIXED_WIDTH[c["type"]]
            raw = ibd_dump.read_int(page, off, width)
            val = ibd_dump.sign_flip(raw, width)
            if c["type"] == "int":
                val = val - (1 << 32) if val > (1 << 31) - 1 else val
            values.append({"name": name, "value": val, "offset": off, "bytes": width,
                           "hex": page[off:off + width].hex()})
            off += width

    rec_start = lens_off - len(varlen_fields) + 1
    return {
        "fields": values,
        "nulls_offset": nulls_off if null_bytes else None,
        "null_bytes": null_bytes,
        "lens_offset": lens_off if varlen_fields else None,
        "lens_count": len(varlen_fields),
        "record_start": rec_start,
        "data_start": origin,
        "data_end": off,
        "record_bytes": off - rec_start,
    }


def leaf_record_dump(path, page_no, limit=3, cols=None, node_ptr=False):
    """把一个叶页里前几条记录按字节拆开：记录头 / 长度数组 / NULL 位图 / 字段数据。

    给了 cols（明确的列清单）就顺带把每个字段的值、偏移、字节数解出来。
    node_ptr=True 时收的是内部节点的记录（status = 1，NODE_PTR）。
    """
    raw = tree.read_page(path, page_no)
    ph = ibd_dump.parse_page_header(raw)
    pdir = ibd_dump.parse_page_directory(raw, ph["n_dir_slots"])
    out = []
    want = 1 if node_ptr else 0
    # infimum 记录在 origin 99，它的 next 才是第一条用户记录
    inf = ibd_dump.rec_header(raw, 99)
    origin = (99 + inf["next_signed"]) % 65536 if inf["next_signed"] else None
    for _ in range(limit):
        if origin is None:
            break
        hdr = ibd_dump.rec_header(raw, origin)
        if hdr["status"] != want:
            break
        rec = {
            "origin": origin,
            "status": hdr["status"],
            "header_hex": hdr["hex"],
            "next_signed": hdr["next_signed"],
            "info_bits": hdr["info_bits"],
            "n_owned": hdr["n_owned"],
            "heap_no": hdr["heap_no"],
        }
        # 记录往前长：5 字节头之上还有 NULL 位图 + 变长长度数组。
        # 从 origin 往上取 40 字节，把这一小段原样交出去，页面上自己标。
        rec["prefix_hex"] = raw[max(0, origin - 40):origin].hex(" ")
        rec["prefix_start"] = max(0, origin - 40)
        if cols:
            try:
                rec["decoded"] = decode_fields(raw, origin, cols)
            except Exception as e:  # noqa: BLE001
                rec["decode_error"] = str(e)
        out.append(rec)
        nxt = hdr["next_signed"]
        if nxt == 0:
            break
        origin = (origin + nxt) % 65536
    return {
        "page_no": page_no,
        "page_header": ibd_dump.parse_page_header(raw),
        "page_dir": pdir,
        "records": out,
        "heap_start": 120,
        "dir_start": pdir["start"],
    }


def node_pointers(path, page_no):
    """内部页的全部「分隔键 → 子页号」，按记录链顺序读出来。

    页面上的「查找演示」要能对任意主键走完三层，只靠前 3 条样本不够。
    """
    raw = tree.read_page(path, page_no)
    cols = [{"name": "id", "type": "int", "nullable": False},
            {"name": "child_page_no", "type": "child"}]
    inf = ibd_dump.rec_header(raw, 99)
    origin = (99 + inf["next_signed"]) % 65536 if inf["next_signed"] else None
    out = []
    while origin is not None:
        hdr = ibd_dump.rec_header(raw, origin)
        if hdr["status"] != 1:      # 1 = NODE_PTR，只收内部记录
            break
        dec = decode_fields(raw, origin, cols)
        vals = {f["name"]: f["value"] for f in dec["fields"]}
        out.append([vals["id"], vals["child_page_no"]])
        nxt = hdr["next_signed"]
        if not nxt:
            break
        origin = (origin + nxt) % 65536
    return out


def build_deep():
    """t_deep：真实的三层 B+ 树。"""
    path = ibd_path("t_deep")
    d = tree.dump(path, "t_deep")
    t = d["trees"][0]
    levels = t["levels"]
    # 扇出 = 内部页平均挂几个子页
    fanout = None
    if len(levels) >= 2:
        fanout = round(levels[1]["records"] / levels[1]["pages"], 1)

    # 找一个「刚分裂过」的叶页：垃圾字节多 → 旧记录被挪走后留下的
    split_leaf = None
    for lc in t["leaf_chain"]:
        if lc["garbage"] > 0 and lc["n_recs"] < 200:
            split_leaf = lc
            break

    root_page = t["root"]["page_no"]
    raw = tree.read_page(path, root_page)
    ph = ibd_dump.parse_page_header(raw)

    # 根页的内部记录：键列 + 4 字节子页号
    node_cols = [{"name": "id", "type": "int", "nullable": False}]
    root_records = leaf_record_dump(path, root_page, 4, cols=node_cols + [
        {"name": "child_page_no", "type": "child"}], node_ptr=True)

    # 二层内部页（非根）：同样结构
    l1 = [l for l in levels if l["level"] == 1]
    l1_rec = None
    if l1:
        l1_page = l1[0]["page_nos"][0]
        l1_rec = leaf_record_dump(path, l1_page, 3, cols=node_cols + [
            {"name": "child_page_no", "type": "child"}], node_ptr=True)

    # 全部内部页的完整指针表：任意主键都能一层层走到叶页
    node_index = {}
    if l1:
        for pn in l1[0]["page_nos"]:
            node_index[str(pn)] = node_pointers(path, pn)

    # 叶页索引：[页号, 最小键, 最大键, 记录数, 填充率]
    leaf_index = [[lc["page_no"], lc["key_first"][0], lc["key_last"][0],
                   lc["n_recs"], lc["fill_pct"]] for lc in t["leaf_chain"]]

    return {
        "file": "t_deep.ibd",
        "size": d["size"],
        "pages": d["pages"],
        "by_type": d["by_type"],
        "levels": levels,
        "depth": len(levels),
        "fanout": fanout,
        "root": {
            "page_no": root_page,
            "level": t["root"]["level"],
            "n_recs": t["root"]["n_recs"],
            "fill_pct": t["root"]["fill_pct"],
            "pointers": t["root"]["pointers"],
            "page_header": ph,
            "records": root_records["records"],
        },
        "level1": {
            "page_no": l1[0]["page_nos"][0] if l1 else None,
            "records": l1_rec["records"] if l1_rec else None,
            "page_header": l1_rec["page_header"] if l1_rec else None,
        },
        "node_index": node_index,
        "leaf_index": leaf_index,
        "leaf_count": t["leaf_count"],
        "leaf_samples": t["leaf_chain"][:6],
        "leaf_last": t["leaf_chain"][-1],
        "split_leaf": split_leaf,
        "split_direction": t["split_direction"],
        "fill_hist": fill_hist(t["leaf_chain"]),
    }


def fill_hist(chain):
    """把叶页的填充率分档，看插入是「顺序灌满」还是「留一半」。"""
    buckets = {"<50%": 0, "50-70%": 0, "70-85%": 0, "85-95%": 0, ">=95%": 0}
    for lc in chain:
        f = lc["fill_pct"]
        if f < 50:
            buckets["<50%"] += 1
        elif f < 70:
            buckets["50-70%"] += 1
        elif f < 85:
            buckets["70-85%"] += 1
        elif f < 95:
            buckets["85-95%"] += 1
        else:
            buckets[">=95%"] += 1
    return buckets


def build_index():
    """t_index：三个索引（聚簇 + 两个二级），用来看回表。"""
    path = ibd_path("t_index")
    d = tree.dump(path, "t_index")
    schema = tree.SCHEMAS_EXT["t_index"]
    by_name = {c["name"]: c for c in schema["cols"]}
    trees = []
    for t in d["trees"]:
        leaf = t["leaf_chain"][0]
        if t["clustered"]:
            # 聚簇叶子记录 = [PK][DB_TRX_ID][DB_ROLL_PTR][其余列]
            cols = ([by_name[n] for n in t["key_cols"]] +
                    [{"name": "DB_TRX_ID", "type": "hidden_trx"},
                     {"name": "DB_ROLL_PTR", "type": "hidden_roll"}] +
                    [by_name[c["name"]] for c in schema["cols"]
                     if c["name"] not in t["key_cols"]])
        else:
            # 二级索引叶子记录 = [索引列][主键列]，没有隐藏列
            cols = ([by_name[n] for n in t["key_cols"]] +
                    [by_name[n] for n in t["pk_appended"]])
        recs = leaf_record_dump(path, leaf["page_no"], 2, cols=cols)
        trees.append({
            "name": t["name"],
            "index_id": t["index_id"],
            "clustered": t["clustered"],
            "key_cols": t["key_cols"],
            "pk_appended": t["pk_appended"],
            "levels": t["levels"],
            "leaf_count": t["leaf_count"],
            "leaf_first": leaf,
            "leaf_samples": t["leaf_chain"][:4],
            "root": t["root"],
            "records": recs["records"],
            "page_header": recs["page_header"],
            "page_dir": recs["page_dir"],
            "split_direction": t["split_direction"],
        })
    return {
        "file": "t_index.ibd",
        "size": d["size"],
        "pages": d["pages"],
        "by_type": d["by_type"],
        "trees": trees,
    }


def build_overflow():
    """t_overflow：大字段怎么跑出页外。"""
    path = ibd_path("t_overflow")
    d = tree.dump(path, "t_overflow")
    pages, by_type = tree.scan_pages(path)
    # 页类型 → 名字。
    # LOB 系列的编号以 MySQL 9.2 的 storage/innobase/include/fil0fil.h 为准：
    #   22=LOB_INDEX  23=LOB_DATA  24=LOB_FIRST
    # （注意 23/24 容易写反，写反了会把链头页和数据页说成相反的东西。）
    TYPE_NAMES = {
        0: "ALLOCATED", 1: "UNUSED", 2: "UNDO_LOG", 3: "INODE",
        4: "IBUF_FREE_LIST", 5: "IBUF_BITMAP", 6: "SYS", 7: "TRX_SYS",
        8: "FSP_HDR", 9: "XDES", 10: "BLOB", 11: "ZBLOB", 12: "ZBLOB2",
        22: "LOB_INDEX", 23: "LOB_DATA", 24: "LOB_FIRST",
        25: "ZLOB_FIRST", 26: "ZLOB_DATA", 27: "ZLOB_INDEX",
        17853: "SDI", 17854: "RTREE", 17855: "INDEX",
    }
    detail = []
    for p in pages:
        raw = tree.read_page(path, p["page_no"])
        fil = ibd_dump.parse_fil_header(raw)
        item = {
            "page_no": p["page_no"],
            "type_code": fil["page_type"],
            "type_name": TYPE_NAMES.get(fil["page_type"], "UNKNOWN"),
            "prev": fil["prev_page"],
            "next": fil["next_page"],
            "lsn": fil["lsn"],
        }
        if fil["page_type"] == 17855:
            ph = ibd_dump.parse_page_header(raw)
            item["n_recs"] = ph["n_recs"]
            item["heap_top"] = ph["heap_top"]
            item["index_id"] = ph["index_id"]
            item["level"] = ph["level"]
        detail.append(item)

    t = d["trees"][0]
    leaf = t["leaf_chain"][0]
    return {
        "file": "t_overflow.ibd",
        "size": d["size"],
        "pages": d["pages"],
        "by_type": d["by_type"],
        "page_list": detail,
        "leaf": leaf,
        "root": t["root"],
        "levels": t["levels"],
    }


def build_part():
    """t_part：分区表 → 三个独立 .ibd。"""
    d_dir = os.path.join(DATADIR, DB)
    parts = []
    for nm in sorted(os.listdir(d_dir)):
        if nm.startswith("t_part#p#") and nm.endswith(".ibd"):
            p = os.path.join(d_dir, nm)
            part = nm[len("t_part#p#"):-len(".ibd")]
            dump = tree.dump(p, "t_part")
            t = dump["trees"][0]
            parts.append({
                "partition": part,
                "file": nm,
                "size": os.path.getsize(p),
                "pages": dump["pages"],
                "by_type": dump["by_type"],
                "leaf_count": t["leaf_count"],
                "levels": t["levels"],
                "leaf_first": t["leaf_chain"][0] if t["leaf_chain"] else None,
                "index_id": t["index_id"],
            })
    return {"dir": d_dir, "parts": parts}


def build_small():
    """t_rows：小表，做「一棵树只有一个叶页」的对照。"""
    path = ibd_path("t_rows")
    d = tree.dump(path, "t_rows")
    t = d["trees"][0]
    return {
        "file": "t_rows.ibd",
        "size": d["size"],
        "pages": d["pages"],
        "levels": t["levels"],
        "leaf_count": t["leaf_count"],
        "root": t["root"],
        "leaf_first": t["leaf_chain"][0] if t["leaf_chain"] else None,
    }


def main():
    out = {
        "meta": {
            "datadir": DATADIR,
            "db": DB,
            "page_size": 16384,
        },
        "deep": build_deep(),
        "index": build_index(),
        "overflow": build_overflow(),
        "part": build_part(),
        "small": build_small(),
    }
    dst = sys.argv[1] if len(sys.argv) > 1 else \
        os.path.join(os.path.dirname(HERE), "mysql", "data", "innodb-tree.js")
    body = json.dumps(out, ensure_ascii=False, separators=(",", ":"), default=str)
    with open(dst, "w", encoding="utf-8") as f:
        f.write("/* 由 tools/gen-tree-js.py 自动生成，请勿手改。\n")
        f.write("   数据来源：直接解析 .ibd 字节（tools/ibd-tree.py + tools/ibd-dump.py）。\n")
        f.write("   重新生成：python tools/gen-tree-js.py mysql/data/innodb-tree.js */\n")
        f.write("window.MYSQL_TREE = ")
        f.write(body)
        f.write(";\n")
    print("wrote", dst, os.path.getsize(dst), "bytes")
    for k in ("deep", "index", "overflow", "part", "small"):
        print("  %-9s ok" % k)
    return 0


if __name__ == "__main__":
    sys.exit(main())
