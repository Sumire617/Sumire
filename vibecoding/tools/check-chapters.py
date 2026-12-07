# -*- coding: utf-8 -*-
"""静态预检所有 MySQL 章节：JS 语法 + id 引用 + 数据字段名。

数据字段名这一项是关键 —— agent 写页面时如果引用了数据文件里没有的字段，
浏览器不会报错，只会让那一块渲染成空白。静态就能查出来。

用法:
    python tools/check-chapters.py
"""
import glob
import json
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

# 数据文件里的全局变量名 → 对应文件
DATA_FILES = {
    "MYSQL_LAB": "mysql/data/innodb-lab.js",
    "MYSQL_LAB2": "mysql/data/innodb-lab2.js",
    "MYSQL_TREE": "mysql/data/innodb-tree.js",
}


def load_data():
    """把三份数据文件合并成一个「所有合法字段路径」的集合。"""
    paths = set()
    for var, path in DATA_FILES.items():
        src = open(path, encoding="utf-8").read()
        obj = json.loads(src[src.index("{"):src.rindex(";")])
        paths |= walk(obj, var)
    return paths


def walk(obj, prefix, depth=0):
    """递归收集 obj 里所有可访问的路径，如 MYSQL_TREE.deep.levels[].page。"""
    out = set()
    if depth > 6:
        return out
    if isinstance(obj, dict):
        for k, v in obj.items():
            out.add(prefix + "." + k)
            out |= walk(v, prefix + "." + k, depth + 1)
    elif isinstance(obj, list):
        if obj:
            out |= walk(obj[0], prefix + "[]", depth + 1)
    return out


def main():
    files = sorted(glob.glob("mysql/*.html"))
    if len(sys.argv) > 1:
        files = [f for f in files if any(a in f for a in sys.argv[1:])]

    paths = load_data()
    bad_total = 0

    for f in files:
        problems = []
        src = open(f, encoding="utf-8").read()

        # --- JS 语法 ---
        blocks = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", src, re.S)
        js = "\n".join(blocks)
        if js.strip():
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False,
                                             encoding="utf-8") as t:
                t.write(js)
                tmp = t.name
            r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
            os.unlink(tmp)
            if r.returncode != 0:
                problems.append("JS 语法错误: " + r.stderr.strip().split("\n")[0:3][0])

        # --- id 引用 ---
        ids = set(re.findall(r'\bid="([^"]+)"', src))
        used = set(re.findall(r"\$\(['\"]([^'\"]+)['\"]\)", js))
        used |= set(re.findall(r'getElementById\([\'"]([^\'"]+)[\'"]\)', js))
        missing = sorted(used - ids)
        if missing:
            problems.append("引用了不存在的 id: " + ", ".join(missing))

        # --- 数据字段名 ---
        # 找形如 VAR.a.b.c 的访问
        bad_fields = set()
        for m in re.finditer(r"\b(MYSQL_LAB2?|MYSQL_TREE)((?:\.[A-Za-z_$][\w$]*)+)", js):
            prefix = m.group(1) + m.group(2)
            # 逐级回退，找到最长合法前缀
            ok = False
            parts = prefix.split(".")
            for i in range(len(parts), 0, -1):
                cand = ".".join(parts[:i])
                if cand in paths:
                    ok = True
                    break
            if not ok:
                bad_fields.add(prefix)
        # 过滤掉明显是变量拼接的（如 MYSQL_LAB.tables[k]）
        bad_fields = {b for b in bad_fields if "[" not in b}
        if bad_fields:
            problems.append("数据字段可能不存在: " + ", ".join(sorted(bad_fields)[:8]))

        # --- 结构检查 ---
        is_index = os.path.basename(f) == "index.html"
        if not is_index:
            if "mysql-book.css" not in src:
                problems.append("没引用共享样式 mysql-book.css")
        if "book-data.js" not in src or "book-shell.js" not in src:
            problems.append("没引用阅读壳")
        if src.find("book-data.js") > src.find("book-shell.js"):
            problems.append("book-data.js 排在 book-shell.js 后面")

        # --- el() 的第三个参数是 textContent，别拿来塞 HTML ---
        # 这类错误静态查不出（浏览器不会报错，只会把标签当文本显示），
        # 但这里能查出来：el('table', null, out) 里的 out 是 <tr> 开头的 HTML。
        # 注意只匹配「恰好三个参数」的形式，避免把 el('button', 'x' + (i===cur)) 误判。
        for m in re.finditer(
                r"el\(\s*'([a-z]+)'\s*,\s*(?:null|'[^']*')\s*,\s*([A-Za-z_$][\w$]*)\s*\)", js):
            var = m.group(2)
            # 找到这个变量是怎么拼出来的：如果它含 '<' 拼接，就是 HTML
            assigns = re.findall(r"(?:var\s+%s\s*=|%s\s*\+?=)\s*([^;]{0,80})" % (var, var), js)
            joined = " ".join(assigns)
            if "'<" in joined or '"<' in joined or "`<" in joined:
                problems.append(
                    "el('%s', null, %s) 把 HTML 当文本塞了（第三个参数是 textContent）"
                    % (m.group(1), var))
        # 数据脚本必须在 book-data 之前
        for var, path in DATA_FILES.items():
            m = re.search(r'<script src="([^"]*%s)"' % re.escape(os.path.basename(path)), src)
            if m and src.find(m.group(0)) > src.find("book-data.js"):
                problems.append("%s 排在 book-data.js 后面" % os.path.basename(path))

        if problems:
            bad_total += 1
            print("FAIL %s" % f)
            for p in problems:
                print("     - %s" % p)
        else:
            print(" OK  %-34s (%d 行, %d 字节)" % (f, src.count("\n") + 1, len(src)))

    print("\n%d/%d 有问题" % (bad_total, len(files)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
