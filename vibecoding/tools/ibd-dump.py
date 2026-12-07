# -*- coding: utf-8 -*-
"""解析 InnoDB .ibd 文件的页结构，导出 JSON 供 vibecoding 站点展示。

只读 .ibd：不连数据库、不写 .ibd。所有常量都对着 MySQL 8.0 源码 + 本机 9.2 实测校准过。

页内布局（16KB 页）：
  0    -37   FIL header      校验和(0) / 页号(4) / 前驱(8) / 后继(12) / LSN(16)
                          页类型(24) / flush LSN(26) / space id(34)
  38   -93   PAGE header     n_dir_slots(38) heap_top(40) n_heap(42) free(44) garbage(46)
                          last_insert(48) direction(50) n_direction(52) n_recs(54)
                          max_trx_id(56) level(64) index_id(66)
                          74-83  PAGE_BTR_SEG_LEAF  叶子段段头（space4 page_no4 inode_off2）
                          84-93  PAGE_BTR_SEG_TOP   非叶段段头
  94         PAGE_DATA       infimum 记录头起点
  99         PAGE_NEW_INFIMUM   infimum 记录 origin（页目录槽指向它）
  112        PAGE_NEW_SUPREMUM  supremum 记录 origin
  120        PAGE_NEW_SUPREMUM_END = 用户记录区起点
  120  -heap_top             用户记录区（行）
  页尾 -8    FIL trailer
  页尾 -8-2*n_dir_slots      page directory 槽数组

页 0 额外是 FSP header（从偏移 38 开始）：space_id(38) size(46) free_limit(50) flags(54)。
页 2 是 INODE 页：段 inode 数组，每 192 字节一个，用 magic 97937874 标记。

所有多字节整数均为大端（big-endian）—— 实测确认，小端会读出垃圾值。
新式（COMPACT/DYNAMIC）记录头 5 字节，位于记录 origin 之前：
  origin-5  n_owned(低4位) + info_bits(高4位)
  origin-4  heap_no 高 8 位
  origin-3  heap_no 低 5 位(<<3) + status(低3位)
  origin-2  下一个记录 origin 的相对偏移（2 字节，mod 65536，可负）
  origin-6  NULL 位图（>=1 个可空列时存在），再往前是变长字段长度数组
  origin+0  字段数据：按字段顺序排布，定长/变长混排
"""
import json
import os
import struct
import sys

PAGE_SIZE = 16384
FIL_TRAILER_SIZE = 8
EXTENT_SIZE = 64  # 1MB / 16KB

# ---- FIL header ----
FIL_OFF_SPACE_OR_CHKSUM = 0
FIL_OFF_OFFSET = 4
FIL_OFF_PREV = 8
FIL_OFF_NEXT = 12
FIL_OFF_LSN = 16
FIL_OFF_TYPE = 24
FIL_OFF_FILE_FLUSH_LSN = 26
FIL_OFF_SPACE_ID = 34          # 8.0 起这里是 space id
FIL_HEADER_SIZE = 38

# ---- PAGE header ----
PAGE_OFF_N_DIR_SLOTS = 38
PAGE_OFF_HEAP_TOP = 40
PAGE_OFF_N_HEAP = 42
PAGE_OFF_FREE = 44
PAGE_OFF_GARBAGE = 46
PAGE_OFF_LAST_INSERT = 48
PAGE_OFF_DIRECTION = 50
PAGE_OFF_N_DIRECTION = 52
PAGE_OFF_N_RECS = 54
PAGE_OFF_MAX_TRX_ID = 56
PAGE_OFF_LEVEL = 64
PAGE_OFF_INDEX_ID = 66
PAGE_OFF_BTR_SEG_LEAF = 74
PAGE_OFF_BTR_SEG_TOP = 84

# ---- FSP header（页 0，从偏移 38 开始）----
FSP_OFF_SPACE_ID = 38
FSP_OFF_SIZE = 46
FSP_OFF_FREE_LIMIT = 50
FSP_OFF_SPACE_FLAGS = 54

# ---- 段 inode（INODE 页）----
FSEG_MAGIC_N_VALUE = 97937874
FSEG_INODE_SIZE = 192
FSEG_ID = 0
FSEG_NOT_FULL_N_USED = 8
FSEG_FREE = 12
FSEG_MAGIC_N = 60

FIL_PAGE_TYPE = {
    0: "ALLOCATED",
    1: "UNUSED",
    2: "UNDO_LOG",
    3: "INODE",
    4: "IBUF_FREE_LIST",
    5: "IBUF_BITMAP",
    6: "SYS",
    7: "TRX_SYS",
    8: "FSP_HDR",
    9: "XDES",
    10: "BLOB",
    11: "ZBLOB",
    12: "ZBLOB2",
    13: "UNKNOWN",
    # LOB 系列按 MySQL 9.2 的 fil0fil.h：22=INDEX 23=DATA 24=FIRST
    22: "LOB_INDEX",
    23: "LOB_DATA",
    24: "LOB_FIRST",
    25: "ZLOB_FIRST",
    26: "ZLOB_DATA",
    27: "ZLOB_INDEX",
    17853: "SDI",
    17854: "RTREE",
    17855: "INDEX",
}

PAGE_DATA = 94
INFIMUM_HDR_OFF = 94
INFIMUM_ORIGIN = 99
SUPREMUM_HDR_OFF = 107
SUPREMUM_ORIGIN = 112
SUPREMUM_END = 120
HEAP_START = 120

REC_N_NEW_EXTRA_BYTES = 5
REC_STATUS = {0: "ORDINARY", 1: "NODE_PTR", 2: "INFIMUM", 3: "SUPREMUM"}

FSP_FLAGS = [
    (0, 1, "POST_ANTELOPE"), (1, 4, "ZIP_SSIZE"), (5, 1, "ATOMIC_BLOBS"),
    (6, 4, "PAGE_SSIZE"), (10, 1, "DATA_DIR"), (11, 1, "SHARED"),
    (12, 1, "TEMPORARY"), (13, 1, "ENCRYPTION"), (14, 1, "SDI"),
]

# ---- 实验库表结构 ----
# 记录里的字段顺序 = PK 列 → DB_TRX_ID → DB_ROLL_PTR → 其余列（表定义顺序）
SCHEMAS = {
    "t_small": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "name", "type": "varchar", "max": 32, "nullable": False},
            {"name": "score", "type": "decimal", "precision": 10, "scale": 2, "nullable": True},
            {"name": "note", "type": "varchar", "max": 100, "nullable": True},
        ],
    },
    "t_rows": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "grp", "type": "tinyint", "nullable": False},
            {"name": "amount", "type": "int", "nullable": False},
            {"name": "label", "type": "varchar", "max": 80, "nullable": False},
        ],
    },
    "t_c": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "v", "type": "varchar", "max": 10, "nullable": True},
        ],
    },
    "t_b": {"pk": ["id"], "cols": [{"name": "id", "type": "int", "nullable": False}]},
    "t_d": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "a", "type": "int", "nullable": True},
            {"name": "b", "type": "int", "nullable": True},
            {"name": "c", "type": "int", "nullable": True},
        ],
    },
    "t_e": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "v", "type": "int", "nullable": True},
        ],
    },
    "t_f": {"pk": ["id"], "cols": [{"name": "id", "type": "int", "nullable": False}]},
    "t_a": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "v", "type": "varchar", "max": 20, "nullable": True},
        ],
    },
    "t_neg": {
        "pk": ["id"],
        "cols": [
            {"name": "id", "type": "int", "nullable": False},
            {"name": "s", "type": "decimal", "precision": 10, "scale": 2, "nullable": False},
        ],
    },
}

FIXED_WIDTH = {"tinyint": 1, "smallint": 2, "mediumint": 3, "int": 4, "bigint": 8}


def u16(b, o):
    return struct.unpack_from(">H", b, o)[0]


def u32(b, o):
    return struct.unpack_from(">I", b, o)[0]


def u64(b, o):
    return struct.unpack_from(">Q", b, o)[0]


def read_int(page, off, width):
    """大端读 width 字节（width 可以是 5、9 这种非 2 的幂）。"""
    v = 0
    for i in range(width):
        v = (v << 8) | page[off + i]
    return v


def sign_flip(raw, width):
    """InnoDB 把有符号整数的符号位翻转后按大端存，便于 memcmp 比较。"""
    return raw ^ (1 << (width * 8 - 1))


def parse_fil_header(page):
    t = u16(page, FIL_OFF_TYPE)
    return {
        "space_or_chksum": u32(page, FIL_OFF_SPACE_OR_CHKSUM),
        "page_no": u32(page, FIL_OFF_OFFSET),
        "prev_page": u32(page, FIL_OFF_PREV),
        "next_page": u32(page, FIL_OFF_NEXT),
        "lsn": u64(page, FIL_OFF_LSN),
        "page_type": t,
        "page_type_name": FIL_PAGE_TYPE.get(t, "UNKNOWN"),
        "file_flush_lsn": u64(page, FIL_OFF_FILE_FLUSH_LSN),
        "space_id": u32(page, FIL_OFF_SPACE_ID),
    }


def parse_page_header(page):
    raw_heap = u16(page, PAGE_OFF_N_HEAP)
    return {
        "n_dir_slots": u16(page, PAGE_OFF_N_DIR_SLOTS),
        "heap_top": u16(page, PAGE_OFF_HEAP_TOP),
        "n_heap_raw": raw_heap,
        "n_heap": raw_heap & 0x7FFF,
        "n_heap_compact_flag": raw_heap & 0x8000,
        "free": u16(page, PAGE_OFF_FREE),
        "garbage": u16(page, PAGE_OFF_GARBAGE),
        "last_insert": u16(page, PAGE_OFF_LAST_INSERT),
        "direction": u16(page, PAGE_OFF_DIRECTION),
        "n_direction": u16(page, PAGE_OFF_N_DIRECTION),
        "n_recs": u16(page, PAGE_OFF_N_RECS),
        "max_trx_id": u64(page, PAGE_OFF_MAX_TRX_ID),
        "level": u16(page, PAGE_OFF_LEVEL),
        "index_id": u64(page, PAGE_OFF_INDEX_ID),
    }


def probe_page_header(page):
    """看 offset 38..94 这 56 字节在当前页上是不是 PAGE header。

    PAGE header 是索引页专有的 —— 里面每一个字段（N_DIR_SLOTS / HEAP_TOP /
    GARBAGE / MAX_TRX_ID / LEVEL / INDEX_ID）都在描述「一堆 COMPACT 记录 +
    一棵 B+ 树」，对 FSP_HDR / INODE / LOB_* 这些页型没有意义。

    所以这里给两类事实：
      · 原始 56 字节 + 是否全零（全零 = 这页根本没有 PAGE header）
      · 对索引型页（INDEX / SDI）把字段解出来
    """
    seg = page[PAGE_OFF_N_DIR_SLOTS:PAGE_OFF_N_DIR_SLOTS + 56]
    t = u16(page, FIL_OFF_TYPE)
    out = {
        "fil_type": t,
        "hex": seg.hex(" "),
        "zero": all(b == 0 for b in seg),
    }
    if t in (17855, 17853):          # INDEX / SDI —— SDI 本身就是一棵索引
        ph = parse_page_header(page)
        out["n_dir_slots"] = ph["n_dir_slots"]
        out["heap_top"] = ph["heap_top"]
        out["n_heap"] = ph["n_heap"]
        out["n_recs"] = ph["n_recs"]
        out["level"] = ph["level"]
    return out


def parse_seg_header(page, off):
    """页内段头 10 字节：space(4) + page_no(4) + inode_offset(2)。
    page_no = 段 inode 所在页（file-per-table 里就是第 2 页 INODE），
    inode_offset = 段 inode 在该页内的字节偏移。"""
    return {
        "offset": off,
        "space": u32(page, off),
        "page_no": u32(page, off + 4),
        "inode_offset": u16(page, off + 8),
    }


def parse_fsp_header(page):
    flags = u32(page, FSP_OFF_SPACE_FLAGS)
    decoded = []
    for pos, width, name in FSP_FLAGS:
        val = (flags >> pos) & ((1 << width) - 1)
        if val:
            decoded.append("%s=%d" % (name, val))
    return {
        "space_id": u32(page, FSP_OFF_SPACE_ID),
        "size_pages": u32(page, FSP_OFF_SIZE),
        "free_limit": u32(page, FSP_OFF_FREE_LIMIT),
        "flags": flags,
        "flags_decoded": decoded,
        "fil_checksum": u32(page, FIL_OFF_SPACE_OR_CHKSUM),
    }


def parse_seg_inodes(page):
    """INODE 页里的段 inode 数组：用 magic 97937874 定位。"""
    magic = FSEG_MAGIC_N_VALUE.to_bytes(4, "big")
    out = []
    i = page.find(magic)
    while i != -1:
        start = i - FSEG_MAGIC_N
        out.append({
            "seg_id": int.from_bytes(page[start + FSEG_ID:start + FSEG_ID + 8], "big"),
            "inode_offset": start,
            "magic_at": i,
            "not_full_n_used": u32(page, start + FSEG_NOT_FULL_N_USED),
        })
        i = page.find(magic, i + 1)
    return out


def parse_page_directory(page, n_slots):
    """页目录在页尾（FIL trailer 之前），每槽 2 字节大端。
    按地址升序读：第一个是 supremum，最后一个是 infimum，
    中间的槽指向「拥有者」记录（n_owned>=4）的 origin。"""
    if n_slots <= 0:
        return {"start": 0, "slots": []}
    start = PAGE_SIZE - FIL_TRAILER_SIZE - n_slots * 2
    slots = [u16(page, start + i * 2) for i in range(n_slots)]
    return {"start": start, "slots": slots}


def rec_header(page, origin):
    """解 5 字节新式记录头。"""
    h = page[origin - REC_N_NEW_EXTRA_BYTES:origin]
    nxt = (h[3] << 8) | h[4]
    return {
        "n_owned": h[0] & 0x0F,
        "info_bits": h[0] & 0xF0,
        "heap_no": (((h[1] << 8) | h[2]) & 0xFFF8) >> 3,
        "status": h[2] & 0x07,
        "next_raw": nxt,
        "next_signed": nxt - 65536 if nxt >= 32768 else nxt,
        "hex": h.hex(),
    }


def field_order(schema):
    cols = schema["cols"]
    pk = schema["pk"]
    by_name = {c["name"]: c for c in cols}
    ordered = [by_name[n] for n in pk]
    ordered += [{"name": "DB_TRX_ID", "type": "hidden_trx"},
                {"name": "DB_ROLL_PTR", "type": "hidden_roll"}]
    ordered += [c for c in cols if c["name"] not in pk]
    return ordered


def record_fields(schema, page, origin, is_node_ptr=False):
    """解一条记录的字段。

    物理排布（自低地址向高地址）：
        [变长长度数组][NULL 位图][5 字节记录头][字段数据：定长/变长混排，按字段顺序]
    两处反直觉的地方（实测钉死）：
      1. 变长长度数组里，**第一个**变长字段的长度字节在数组的**最高地址**，往后依次降低；
      2. NULL 位图的**第一个**可空列对应最高地址字节的 bit0，第 9 个可空列落到下一个（更低）字节。
    非叶节点记录没有隐藏列，末尾多一个 4 字节子页号。
    """
    ordered = field_order(schema)
    if is_node_ptr:
        # 非叶节点记录 = 键列 + 4 字节子页号（没有隐藏列，也没有非键列）
        pk = schema["pk"]
        by_name = {c["name"]: c for c in schema["cols"]}
        ordered = [by_name[n] for n in pk]
        ordered += [{"name": "child_page_no", "type": "child"}]

    nullable = [c for c in ordered if c.get("nullable")]
    n_null = len(nullable)
    null_bytes = (n_null + 7) // 8
    nulls_off = origin - REC_N_NEW_EXTRA_BYTES - 1
    lens_off = nulls_off - null_bytes

    is_null = {}
    for i, c in enumerate(nullable):
        byte_off = nulls_off - (i // 8)
        is_null[c["name"]] = bool(page[byte_off] & (1 << (i % 8)))

    varlen_fields = [c for c in ordered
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
    for c in ordered:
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
            values.append({"name": name, "value": u32(page, off), "offset": off, "bytes": 4})
            off += 4
        elif c["type"] == "decimal":
            # MySQL 的二进制十进制：整数部分按 4 字节一组（每组 9 位十进制），
            # 小数部分按每字节 2 位十进制存。整数部分符号位翻转；
            # 负数整体存 10 的补码（每个部分都是 -(x+1)）。
            prec, scale = c.get("precision", 10), c.get("scale", 0)
            intg_digits = prec - scale
            intg_bytes = ((intg_digits + 8) // 9) * 4
            frac_bytes = (scale + 1) // 2
            raw_intg = read_int(page, off, intg_bytes)
            sign_bit = 1 << (intg_bytes * 8 - 1)
            negative = not (raw_intg & sign_bit)
            intg_val = raw_intg ^ sign_bit
            if intg_bytes == 4:
                intg_signed = intg_val - (1 << 32) if intg_val > (1 << 31) - 1 else intg_val
            else:
                intg_signed = intg_val
            raw_frac = read_int(page, off + intg_bytes, frac_bytes) if frac_bytes else 0
            if negative:
                if frac_bytes == 1:
                    frac_signed = raw_frac - 256 if raw_frac > 127 else raw_frac
                else:
                    frac_signed = raw_frac - (1 << (frac_bytes * 8)) \
                        if raw_frac > (1 << (frac_bytes * 8 - 1)) - 1 else raw_frac
                intg_mag = -intg_signed - 1
                frac_mag = -frac_signed - 1
            else:
                intg_mag = intg_signed
                frac_mag = raw_frac
            val = (intg_mag + frac_mag / (10 ** scale)) if scale else intg_mag
            if negative:
                val = -val
            values.append({"name": name, "value": val, "offset": off,
                           "bytes": intg_bytes + frac_bytes,
                           "hex": page[off:off + intg_bytes + frac_bytes].hex()})
            off += intg_bytes + frac_bytes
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
            width = FIXED_WIDTH[c["type"]]
            raw = read_int(page, off, width)
            val = sign_flip(raw, width)
            if c["type"] == "tinyint":
                val = val - 256 if val > 127 else val
            elif c["type"] == "smallint":
                val = val - 65536 if val > 32767 else val
            elif c["type"] == "int":
                val = val - (1 << 32) if val > (1 << 31) - 1 else val
            elif c["type"] == "bigint":
                val = val - (1 << 64) if val > (1 << 63) - 1 else val
            values.append({"name": name, "value": val, "offset": off, "bytes": width,
                           "hex": page[off:off + width].hex()})
            off += width

    rec_start = lens_off - len(varlen_fields) + 1
    return {
        "fields": values,
        "nulls_offset": nulls_off if n_null else None,
        "null_bytes": null_bytes,
        "lens_offset": lens_off if varlen_fields else None,
        "lens_count": len(varlen_fields),
        "record_start": rec_start,
        "data_start": origin,
        "data_end": off,
        "record_bytes": off - rec_start,
    }


def decode_records(page, schema, limit=None, node_ptr=False):
    """沿 next 链从 infimum 走一遍，按 heap_no 顺序解字段。"""
    out = []
    origin = INFIMUM_ORIGIN
    seen = set()
    while True:
        if origin in seen or origin < PAGE_DATA or origin >= PAGE_SIZE:
            break
        seen.add(origin)
        hdr = rec_header(page, origin)
        if hdr["status"] == 3:      # supremum
            break
        if hdr["status"] in (0, 1):  # ORDINARY / NODE_PTR
            body = record_fields(schema, page, origin, is_node_ptr=node_ptr)
            out.append({
                "origin": origin,
                "heap_no": hdr["heap_no"],
                "n_owned": hdr["n_owned"],
                "status": REC_STATUS.get(hdr["status"], "?"),
                "next_raw": hdr["next_raw"],
                "next_signed": hdr["next_signed"],
                "header_hex": hdr["hex"],
                "nulls_offset": body["nulls_offset"],
                "null_bytes": body["null_bytes"],
                "lens_offset": body["lens_offset"],
                "lens_count": body["lens_count"],
                "record_start": body["record_start"],
                "data_start": body["data_start"],
                "data_end": body["data_end"],
                "record_bytes": body["record_bytes"],
                "fields": body["fields"],
                "raw": page[origin - REC_N_NEW_EXTRA_BYTES:body["data_end"]].hex(),
            })
            if limit and len(out) >= limit:
                break
        nxt = hdr["next_signed"]
        if nxt == 0:
            break
        origin = (origin + nxt) % 65536
    return out


def parse_index_page(page, page_no, schema=None, limit=None):
    fil = parse_fil_header(page)
    ph = parse_page_header(page)
    pdir = parse_page_directory(page, ph["n_dir_slots"])
    is_leaf = ph["level"] == 0
    out = {
        "page_no": page_no,
        "fil": fil,
        "page_header": ph,
        "level": ph["level"],
        "n_recs": ph["n_recs"],
        "is_leaf": is_leaf,
        "free_list_len": ph["n_heap"] - ph["n_recs"] - 2,
        "seg_leaf": parse_seg_header(page, PAGE_OFF_BTR_SEG_LEAF),
        "seg_top": parse_seg_header(page, PAGE_OFF_BTR_SEG_TOP),
        "page_directory": pdir,
        "heap": {
            "start": HEAP_START,
            "end": ph["heap_top"],
            "used": ph["heap_top"] - HEAP_START,
            "free_bytes": PAGE_SIZE - ph["heap_top"],
            "infimum_origin": INFIMUM_ORIGIN,
            "supremum_origin": SUPREMUM_ORIGIN,
        },
        "regions": [
            {"name": "FIL header", "start": 0, "end": 37},
            {"name": "PAGE header", "start": 38, "end": 93},
            {"name": "infimum 记录头", "start": INFIMUM_HDR_OFF, "end": 98},
            {"name": "infimum 数据", "start": INFIMUM_ORIGIN, "end": 106},
            {"name": "supremum 记录头", "start": SUPREMUM_HDR_OFF, "end": 111},
            {"name": "supremum 数据", "start": SUPREMUM_ORIGIN, "end": 119},
            {"name": "用户记录区（行）", "start": HEAP_START, "end": ph["heap_top"] - 1},
            {"name": "空闲空间", "start": ph["heap_top"], "end": pdir["start"] - 1},
            {"name": "page directory 槽", "start": pdir["start"], "end": PAGE_SIZE - 9},
            {"name": "FIL trailer", "start": PAGE_SIZE - 8, "end": PAGE_SIZE - 1},
        ],
    }
    if schema:
        out["records"] = decode_records(page, schema, limit=limit, node_ptr=not is_leaf)
    return out


def hexdump(page, start, length, width=16):
    lines = []
    for off in range(start, min(start + length, PAGE_SIZE), width):
        chunk = page[off:off + width]
        hexpart = " ".join("%02x" % b for b in chunk)
        text = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        lines.append("%05d  %-*s |%s|" % (off, width * 3 - 1, hexpart, text))
    return lines


def dump_table(path, schema, max_detail_records=6):
    name = os.path.basename(path)
    size = os.path.getsize(path)
    n_pages = size // PAGE_SIZE
    by_type = {}
    pages = []
    fsp = None
    seg_inodes = []
    with open(path, "rb") as f:
        for pno in range(n_pages):
            raw = f.read(PAGE_SIZE)
            if len(raw) < PAGE_SIZE:
                break
            fil = parse_fil_header(raw)
            t = fil["page_type_name"]
            by_type[t] = by_type.get(t, 0) + 1
            if pno == 0 and t == "FSP_HDR":
                fsp = parse_fsp_header(raw)
            if pno == 2 and t == "INODE":
                seg_inodes = parse_seg_inodes(raw)
            pages.append({"page_no": pno, "kind": t, "hdr": probe_page_header(raw)})
    detail = {}
    hexdump_lines = []
    with open(path, "rb") as f:
        for pno in range(n_pages):
            f.seek(pno * PAGE_SIZE)
            raw = f.read(PAGE_SIZE)
            if len(raw) < PAGE_SIZE:
                break
            fil = parse_fil_header(raw)
            if fil["page_type"] != 17855:
                continue
            ph = parse_page_header(raw)
            key = "root" if ph["level"] > 0 else "leaf"
            if key == "leaf" and "leaf" in detail:
                continue
            info = parse_index_page(raw, pno, schema,
                                    limit=max_detail_records if key == "leaf" else 8)
            detail[key] = info
            head_end = min(ph["heap_top"], 96 + 288)
            info["hexdump"] = hexdump(raw, 0, head_end)
            info["hexdump_tail"] = hexdump(raw, PAGE_SIZE - 48, 48)
            if "root" in detail and "leaf" in detail:
                break
    return {
        "name": name,
        "size": size,
        "pages": n_pages,
        "extents": (n_pages + EXTENT_SIZE - 1) // EXTENT_SIZE,
        "space_id": fsp["space_id"] if fsp else None,
        "fsp": fsp,
        "by_type": by_type,
        "seg_inodes": seg_inodes,
        "pages_list": pages[:8],
        "detail": detail,
    }


def main():
    if len(sys.argv) < 2:
        print("usage: ibd-dump.py <file.ibd> | --lab <dir> [out.json]")
        return 1
    if sys.argv[1] == "--lab":
        lab = sys.argv[2]
        out_path = sys.argv[3] if len(sys.argv) > 3 else None
        data = {"meta": {"page_size": PAGE_SIZE, "extent_pages": EXTENT_SIZE,
                         "extent_bytes": PAGE_SIZE * EXTENT_SIZE,
                         "mysql": "9.2.0", "generated_from": lab},
                "tables": {}}
        for tbl, schema in SCHEMAS.items():
            p = os.path.join(lab, tbl + ".ibd")
            if os.path.exists(p):
                data["tables"][tbl] = dump_table(p, schema)
        if out_path:
            with open(out_path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
            print("wrote", out_path)
            for k, v in data["tables"].items():
                print(" ", k, v["pages"], "pages", v["extents"], "extents",
                      "space", v["space_id"], v["by_type"])
        else:
            print(json.dumps(data, ensure_ascii=False, indent=1))
        return 0

    path = sys.argv[1]
    schema = SCHEMAS.get(os.path.basename(path)[:-4])
    print(json.dumps(dump_table(path, schema), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
