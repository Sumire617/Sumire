# -*- coding: utf-8 -*-
"""统一数据源：工程原页 DOCS 数组并入 book-data.js（章节条目挂 hub 字段）。"""
import re, json, os

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

bd_path = "assets/book-data.js"
ix_path = "agent/index.html"

# ---- 1) 解析现有 book-data 章节骨架 ----
bd = open(bd_path, encoding="utf-8").read()
if 'hub:{' in bd or '"hub":' in bd:
    print("book-data.js 已含 hub 字段——本脚本是一次性迁移工具，跳过。")
    raise SystemExit(0)
chapters = re.findall(r"\{\s*no:'([^']+)',\s*title:'([^']+)',\s*file:'([^']+)'(?:,\s*(group:'[^']+'))?(,\s*ancillary:true)?\s*\}", bd)
site_nav = re.search(r"siteNav: \[(.*?)\]", bd, re.S).group(1)
print("book chapters:", len(chapters))

# ---- 2) 解析工程原页 DOCS ----
ix = open(ix_path, encoding="utf-8").read()
m = re.search(r"const DOCS = (\[.*?\]);", ix, re.S)
assert m, "DOCS 数组未找到"
docs = json.loads(m.group(1))
print("hub docs:", len(docs), "| keys:", sorted(docs[0].keys()))
by_file = {d["file"]: d for d in docs}

# ---- 3) 生成新 book-data.js ----
lines = ["window.BOOK = {", "  chapters: ["]
matched = 0
for no, title, file_, group, anc in chapters:
    base = os.path.basename(file_)
    d = by_file.get(base)
    parts = ["no:'%s'" % no, "title:'%s'" % title, "file:'%s'" % file_]
    if group:
        parts.append("group:'%s'" % group.split("'")[1])
    if anc:
        parts.append("ancillary:true")
    if d:
        matched += 1
        hub = {k: d[k] for k in ("kind", "title", "lead", "sections", "kv") if d.get(k) is not None}
        parts.append("hub:" + json.dumps(hub, ensure_ascii=False, separators=(",", ":")))
    lines.append("    { " + ", ".join(parts) + " },")
lines.append("  ],")
lines.append("  siteNav: [" + site_nav + "]")
lines.append("};")
new_bd = "\n".join(lines) + "\n"
open(bd_path, "w", encoding="utf-8", newline="").write(new_bd)
print("hub fields merged into chapters:", matched)

# ---- 4) 工程原页：DOCS 改为从 BOOK 派生 ----
derived = (
    "const DOCS = (window.BOOK && window.BOOK.chapters ? window.BOOK.chapters : [])\n"
    "  .filter(function (c) { return c.hub; })\n"
    "  .map(function (c) { return Object.assign({ file: c.file.split('/').pop(), no: c.no }, c.hub); });"
)
ix = ix[:m.start()] + derived + ix[m.end():]

# book-data.js 需在主脚本前加载
if 'book-data.js' not in ix:
    ix = ix.replace('<script src="../assets/agent-book.js">',
                    '<script src="../assets/book-data.js"></script>\n<script src="../assets/agent-book.js">', 1)
if '<script src="../assets/book-data.js">' not in ix.split("</head>")[0]:
    ix = ix.replace("<script src=\"../assets/theme.js\"></script>",
                    "<script src=\"../assets/theme.js\"></script>\n<script src=\"../assets/book-data.js\"></script>", 1)

open(ix_path, "w", encoding="utf-8", newline="").write(ix)

import subprocess
print("index.html DOCS 派生化完成；book-data.js", os.path.getsize(bd_path), "B")
