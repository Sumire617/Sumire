# -*- coding: utf-8 -*-
"""把 ibd-dump.py 的 JSON 输出转成站点可用的 mysql/data/innodb-lab.js。

用法:
    python tools/ibd-dump.py --lab <ibd目录> tools/_lab.json
    python tools/gen-lab-js.py tools/_lab.json mysql/data/innodb-lab.js
"""
import json
import os
import sys

LAB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "mysql", "data")
IBD_DIR = "G:/Sumire/sqlforge/.runtime/mysql/data/innodb_lab"

TPL_HEAD = """/* 由 tools/gen-lab-js.py 自动生成，请勿手改。
   数据来源：MySQL 9.2.0 @ 127.0.0.1:3307，库 innodb_lab 的真实 .ibd 文件字节。
   重新生成：python tools/ibd-dump.py --lab "%s" tools/_lab.json
              python tools/gen-lab-js.py tools/_lab.json mysql/data/innodb-lab.js */
""" % IBD_DIR


def main():
    src = sys.argv[1]
    dst = sys.argv[2] if len(sys.argv) > 2 else os.path.join(LAB_DIR, "innodb-lab.js")
    with open(src, encoding="utf-8") as f:
        data = json.load(f)

    data["meta"] = {
        "page_size": 16384,
        "extent_pages": 64,
        "extent_bytes": 1048576,
        "mysql": "9.2.0",
        "generated_from": IBD_DIR,
    }
    # 段 id -> 名称，方便页面直接用
    for t in data["tables"].values():
        for s in t.get("seg_inodes", []):
            s["magic_hex"] = "0x%08x" % 97937874

    body = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    with open(dst, "w", encoding="utf-8", newline="\n") as f:
        f.write(TPL_HEAD)
        f.write("window.MYSQL_LAB = ")
        f.write(body)
        f.write(";\n")
    print("wrote %s (%.1f KB)" % (dst, os.path.getsize(dst) / 1024))


if __name__ == "__main__":
    main()
