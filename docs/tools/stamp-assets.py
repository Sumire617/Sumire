# -*- coding: utf-8 -*-
"""给所有 HTML 里的本地资源引用加版本戳 ?v=N。

问题：改了 assets/book-data.js 之后，浏览器仍从磁盘缓存拿旧的，
页面看着「注册了 10 章」但壳里只有 1 章 —— 很难查。

做法：维护一个版本号（默认取 book-data.js 的 mtime），批量把
    <script src="../assets/book-data.js">
    <link href="../assets/xxx.css">
改成
    <script src="../assets/book-data.js?v=20261207161500">

用法:
    python tools/stamp-assets.py           # 打戳
    python tools/stamp-assets.py --dry     # 只看会改哪些
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 需要打戳的资源（相对路径的结尾匹配）
TRACKED = [
    "assets/book-data.js",
    "assets/book-shell.js",
    "assets/agent-book.css",
    "assets/python-book.css",
    "assets/mysql-book.css",
    "assets/tokens.css",
    "assets/theme.css",
    "assets/theme.js",
    "assets/site.css",
    "assets/taste.css",
    "assets/favicon.svg",
    "data/innodb-lab.js",
    "data/innodb-lab2.js",
    "data/innodb-tree.js",
]

# 匹配 src="..." / href="..." 里含这些路径的引用
PAT = re.compile(r"""((?:src|href)=["'])([^"']*?)(["'])""")


def version():
    """版本号 = 所有被引用资源里最新的 mtime。

    只看 book-data.js 不够 —— 改了 CSS 或数据文件，版本号不变，
    浏览器照样拿旧的缓存。
    """
    import time
    newest = 0.0
    for t in TRACKED:
        p = os.path.join(ROOT, t)
        if os.path.exists(p):
            newest = max(newest, os.path.getmtime(p))
    # data/ 下的文件在 mysql/ 子目录，单独扫
    d = os.path.join(ROOT, "mysql", "data")
    if os.path.isdir(d):
        for nm in os.listdir(d):
            newest = max(newest, os.path.getmtime(os.path.join(d, nm)))
    return time.strftime("%Y%m%d%H%M%S", time.localtime(newest))


def main():
    dry = "--dry" in sys.argv
    ver = version()
    changed = 0
    files = 0
    for dp, dn, fn in os.walk(ROOT):
        dn[:] = [d for d in dn if d not in {"node_modules", "__pycache__", ".git",
                                            ".playwright-mcp", "tools"}]
        for f in fn:
            if not f.endswith(".html"):
                continue
            p = os.path.join(dp, f)
            src = open(p, encoding="utf-8").read()

            def fix(m):
                pre, url, post = m.group(1), m.group(2), m.group(3)
                if url.startswith(("http", "data:", "#", "mailto:", "//")):
                    return m.group(0)
                base = url.split("?")[0]
                if not any(base.endswith(t) for t in TRACKED):
                    return m.group(0)
                # 已有版本戳 → 替换成新版本（不是跳过）
                return pre + base + "?v=" + ver + post

            new = PAT.sub(fix, src)
            if new != src:
                files += 1
                if not dry:
                    open(p, "w", encoding="utf-8").write(new)
                    changed += 1
                print(("would change " if dry else "stamped ") +
                      os.path.relpath(p, ROOT))
    print("version:", ver, "| files changed:", changed if not dry else files)
    return 0


if __name__ == "__main__":
    sys.exit(main())
