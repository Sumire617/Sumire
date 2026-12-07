# -*- coding: utf-8 -*-
"""裸色值审计：CSS/页面里不该再出现 var()/color-mix() 之外的硬编码 hex。
用法：在 vibecoding/ 下运行  python tools/check-bare-hex.py"""
import re, glob, os

os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

def strip_calls(s):
    out, i = [], 0
    while i < len(s):
        m = re.match(r"(var|color-mix)\(", s[i:])
        if m:
            depth, j = 1, i + m.end()
            while j < len(s) and depth:
                if s[j] == "(":
                    depth += 1
                elif s[j] == ")":
                    depth -= 1
                j += 1
            i = j
        else:
            out.append(s[i]); i += 1
    return "".join(out)

bad = 0
for p in sorted(glob.glob("agent/*.html")) + ["index.html", "projects/index.html",
        "assets/site.css", "assets/doc.css", "assets/taste.css", "assets/agent-book.css",
        "assets/tokens.css", "assets/theme.css"]:
    inroot = False
    for i, line in enumerate(open(p, encoding="utf-8"), 1):
        t = line.strip()
        if ":root" in t:
            inroot = True
        if inroot and "}" in t and "--" not in t:
            inroot = False
        if re.match(r"\s*--[a-z0-9-]+\s*:", t):
            continue  # 自定义属性定义行允许字面量（tokens/theme 的默认值）
        hits = [h for h in re.findall(r"#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b", strip_calls(line)) if h.lower() != "#fff"]
        if hits:
            bad += len(hits)
            print(os.path.basename(p), i, hits, "|", t[:80])
print("total bare:", bad)
