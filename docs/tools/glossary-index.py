# -*- coding: utf-8 -*-
"""术语表互链索引（可重复运行）：
1. 解析 Glossary.html 的 .grow 词条（词/英文名/主出处）
2. 扫描 17 章正文文本，计算每个词条实际出现的章节
3. 词条 .p 扩为「主出处 + 另见章节」，并加锚点 id
4. 每章尾部注入「本章术语」块，跳到术语表锚点

用法：在 vibecoding/ 下运行  python tools/glossary-index.py
"""
import re, glob, os, html, json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AG = os.path.join(ROOT, "agent")
GLOSSARY = os.path.join(AG, "Glossary.html")

# ---- 章节清单来自 book-data.js（单一数据源）----
bd = open(os.path.join(ROOT, "assets", "book-data.js"), encoding="utf-8").read()
chapters = []
for m in re.finditer(r"\{ no:'([^']+)',\s*title:'([^']+)',\s*file:'([^']+)'", bd):
    chapters.append({"no": m.group(1), "title": m.group(2), "file": m.group(3)})
chap_by_file = {c["file"].split("/")[-1]: c for c in chapters}
disp_no = lambda n: n.lstrip("0") or "0"

def strip_noise(s):
    s = re.sub(r"<script\b.*?</script>", " ", s, flags=re.S | re.I)
    s = re.sub(r"<style\b.*?</style>", " ", s, flags=re.S | re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s)
    return s

# ---- 章节正文文本 ----
chap_text = {}
for c in chapters:
    f = os.path.join(AG, c["file"].split("/")[-1])
    chap_text[c["file"]] = strip_noise(open(f, encoding="utf-8").read())

# ---- 解析词条 ----
g = open(GLOSSARY, encoding="utf-8").read()
blocks = []
pos = 0
pat = re.compile(r'<div class="grow"( id="t\d+")?>')
while True:
    m = pat.search(g, pos)
    if not m:
        break
    i = m.start()
    ppos = g.find('<div class="p">', i)
    close_p = g.find("</div>", ppos) + len("</div>")     # 闭合 .p
    close_g = g.find("</div>", close_p) + len("</div>")  # 闭合 .grow
    blocks.append((i, close_g))
    pos = close_g
assert blocks, "未找到词条"

parsed = []
for n, (i, j) in enumerate(blocks, 1):
    blk = g[i:j]
    zh = re.search(r'<div class="t">([^<]+)', blk)
    en = re.search(r'<span class="en">([^<]+)', blk)
    pr = re.search(r'<div class="p"><a href="([^"]+)">([^<]*)</a>', blk)
    zh = zh.group(1).strip() if zh else ""
    en = en.group(1).strip() if en else ""
    pfile, pno = (pr.group(1), pr.group(2)) if pr else ("", "")
    parsed.append({"i": i, "j": j, "zh": zh, "en": en, "pfile": pfile, "pno": pno, "id": "t%02d" % n})

# ---- 计算 词条 → 出现章节 ----
report = []
for t in parsed:
    variants = set()
    if len(t["zh"]) >= 2:
        variants.add(t["zh"])
        for part in re.split(r"\s*/\s*", t["zh"]):
            if len(part.strip()) >= 2:
                variants.add(part.strip())
    en = t["en"].strip().lower()
    if len(en) >= 3:
        variants.add(en)
    found = []
    for c in chapters:
        f = c["file"]
        if f == "agent/Glossary.html":
            continue
        text = chap_text[f]
        if any(v.lower() in text.lower() for v in variants):
            found.append(c)
    t["found"] = found
    extra = [c for c in found if c["file"].split("/")[-1] != t["pfile"].split("/")[-1]]
    t["extra"] = extra
    report.append((t["zh"], t["pfile"].split("/")[-1], [c["no"] for c in extra]))

# ---- 回写词条块：锚点 id + .p 扩展（幂等：先清旧锚点与旧另见）----
out, last = [], 0
for t in parsed:
    out.append(g[last:t["i"]])
    blk = g[t["i"]:t["j"]]
    blk = re.sub(r'<div class="grow"( id="t\d+")?>', '<div class="grow" id="%s">' % t["id"], blk, count=1)
    if t["pfile"]:
        pm = re.search(r'<div class="p">(.*?)</div>', blk, re.S)
        primary = re.search(r'<a href="[^"]+">[^<]*</a>', pm.group(1))
        primary = primary.group(0) if primary else ""
        alsos = " · ".join('<a class="also" href="%s" title="%s">%s</a>' %
                           (c["file"].split("/")[-1], c["title"], disp_no(c["no"])) for c in t["extra"])
        blk = blk[:pm.start(1)] + primary + (" · " + alsos if alsos else "") + blk[pm.end(1):]
    out.append(blk)
    last = t["j"]
out.append(g[last:])
g2 = "".join(out)
# 二次链接的样式
if ".grow .p a.also" not in g2:
    g2 = g2.replace(".grow .p { text-align:center; }",
                    ".grow .p { text-align:center; }\n  .grow .p a.also { opacity:.55; }")
open(GLOSSARY, "w", encoding="utf-8", newline="").write(g2)

# ---- 章节尾部注入「本章术语」----
GLOSS_LABEL = "Glossary.html"
for c in chapters:
    f = os.path.join(AG, c["file"].split("/")[-1])
    s = open(f, encoding="utf-8").read()
    if 'data-gloss-injected' in s:
        s = re.sub(r'<div class="gloss-terms"[^>]*data-gloss-injected[^>]*>.*?</div>\n?', "", s, flags=re.S)
    mine = [t for t in parsed if any(ch["file"] == c["file"] for ch in t["found"])]
    if not mine:
        continue
    links = " · ".join('<a href="%s#%s" title="%s">%s</a>' %
                       (GLOSS_LABEL, t["id"], t["zh"], t["zh"]) for t in mine)
    block = ('<div class="gloss-terms" data-gloss-injected style="margin:26px 0 8px;padding-top:12px;'
             'border-top:1px dashed var(--border, #30363d);font-size:12.5px;color:var(--dim, #8b949e)">'
             '本章术语　' + links + "</div>\n")
    anchor = s.find('<script src="../assets/book-data.js">')
    if anchor < 0:
        anchor = s.find("</body>")
    s = s[:anchor] + block + s[anchor:]
    open(f, "w", encoding="utf-8", newline="").write(s)

print("词条 %d 个；另见链接 %d 个；涉及词条的章节 %d 页" %
      (len(parsed), sum(len(t["extra"]) for t in parsed),
       sum(1 for c in chapters if any(any(ch["file"] == c["file"] for ch in t["found"]) for t in parsed))))
for zh, pf, ex in report:
    if ex:
        print("  %-14s 主:%-20s 另见:%s" % (zh, pf, " ".join(ex)))
