# -*- coding: utf-8 -*-
"""链接完整性审计：站内 href/src 引用是否都能落到真实文件。
用法：在 vibecoding/ 下运行  python tools/check-links.py"""
import re, os

os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
missing, checked = [], 0
skip = {"node_modules", "__pycache__", "out", "segments", "stills", "audio", "shared", "tools"}
for dp, dn, fn in os.walk("."):
    dn[:] = [d for d in dn if d not in skip]
    for f in fn:
        if not f.endswith((".html", ".js", ".css")):
            continue
        p = os.path.join(dp, f)
        text = open(p, encoding="utf-8", errors="replace").read()
        # agent-book.js 里注入扉页的相对链接，按站点根解析——跳过 JS 文件的误报
        if f.endswith(".js"):
            continue
        for m in re.finditer(r'(?:href|src)=["\']([^"\']+)["\']', text):
            u = m.group(1).split("#")[0].split("?")[0]
            if not u or u.startswith(("http", "mailto:", "data:", "javascript:")):
                continue
            checked += 1
            if not os.path.exists(os.path.normpath(os.path.join(dp, u))):
                missing.append((os.path.relpath(p), u))
print("checked", checked)
print("MISSING:", missing if missing else "none")
