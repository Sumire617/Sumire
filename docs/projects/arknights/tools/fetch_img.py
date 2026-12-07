# -*- coding: utf-8 -*-
"""卫戍协议攻略站图片抓取 v2：
图床 media.prts.wiki 不拦脚本请求，且 MediaWiki 原图路径可由 md5(文件名) 直接推导，
无需 API。头像=「头像_{名}.png」，盟约图标与领袖按候选名探测。可重复运行（跳过已存在）。
"""
import hashlib, os, time, urllib.request, urllib.parse

ROOT = r"G:\Sumire\vibecoding\projects\arknights"
MEDIA = "https://media.prts.wiki/"
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"}

def url_for(filename):
    h = hashlib.md5(filename.encode("utf-8")).hexdigest()
    q = urllib.parse.quote(filename)
    return MEDIA + h[0] + "/" + h[:2] + "/" + q

def fetch(filename, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 500:
        return "cached"
    req = urllib.request.Request(url_for(filename), headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            data = r.read()
        if len(data) < 300:
            return "empty"
        with open(dest, "wb") as f:
            f.write(data)
        return "ok"
    except Exception:
        return "miss"

def try_candidates(cands, dest):
    for fn in cands:
        r = fetch(fn, dest)
        if r in ("ok", "cached"):
            return fn, r
        time.sleep(0.05)
    return None, "miss"

src = open(os.path.join(ROOT, "assets", "data.js"), encoding="utf-8").read()
names = []
for n in re.findall(r'\{n:"([^"]+)"', src) if (re := __import__("re")) else []:
    if n not in names:
        names.append(n)
print("干员数:", len(names))

# ---------- 1. 干员头像 ----------
ok, miss = 0, []
for i, n in enumerate(names):
    dest = os.path.join(ROOT, "assets", "img", "avatar", n + ".png")
    fn, r = try_candidates(["头像_" + n + ".png", n + ".png"], dest)
    if fn:
        ok += 1
        if r == "ok":
            print("[%d/%d] OK %s <- %s" % (i + 1, len(names), n, fn))
    else:
        miss.append(n)
        print("[%d/%d] MISS %s" % (i + 1, len(names), n))
    time.sleep(0.08)
print("头像: %d 成功 / %d 缺失 %s" % (ok, len(miss), miss))

# ---------- 2. 盟约图标 ----------
CORES = ["炎", "萨尔贡", "维多利亚", "谢拉格", "阿戈尔", "叙拉古",
         "卡西米尔", "乌萨斯", "伊比利亚", "莱塔尼亚", "拉特兰"]
MINORS = ["精准", "迅捷", "灵巧", "奇迹", "远见", "投资人", "突袭", "不屈",
          "坚守", "助力", "协防干员", "聚合", "奥术", "独行", "绝技", "调和"]
got, miss2 = [], []
for i, n in enumerate(CORES + MINORS):
    dest = os.path.join(ROOT, "assets", "img", "pact", n + ".png")
    cands = ["卫戍协议_盟约_" + n + ".png", "盟约_" + n + ".png", "卫戍协议_" + n + ".png"]
    fn, r = try_candidates(cands, dest)
    if fn:
        got.append(n)
        print("盟约实图 OK %s <- %s" % (n, fn))
    else:
        miss2.append(n)
    time.sleep(0.08)
print("盟约图标: %d 实图 / %d 用SVG %s" % (len(got), len(miss2), miss2))

# ---------- 3. 领袖头像（假想敌页） ----------
BOSSES = ["假想敌：胄", "假想敌：铳", "假想敌：管", "盐风主教昆图斯",
          "阿利斯泰尔，帝国余晖", "“萨米的意志”", "假想敌：械", "假想敌：茧",
          "假想敌：鳍", "矩兽"]
got3, miss3 = [], []
for i, n in enumerate(BOSSES):
    dest = os.path.join(ROOT, "assets", "img", "boss", n + ".png")
    base = n.replace("：", "_")
    cands = [n + ".png", "头像_" + n + ".png", base + ".png",
             "敌人_" + n + ".png", "敌人_" + base + ".png"]
    fn, r = try_candidates(cands, dest)
    if fn:
        got3.append(n)
        print("领袖 OK %s <- %s" % (n, fn))
    else:
        miss3.append(n)
    time.sleep(0.08)
print("领袖: %d 成功 / %d 缺失 %s" % (len(got3), len(miss3), miss3))
