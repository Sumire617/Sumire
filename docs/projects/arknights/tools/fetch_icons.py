# -*- coding: utf-8 -*-
"""按已确认的 PRTS 文件名抓取盟约图标与领袖头像（media CDN 可直连）"""
import hashlib, os, time, urllib.request, urllib.parse

ROOT = r"G:\Sumire\vibecoding\projects\arknights"
MEDIA = "https://media.prts.wiki/"
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"}

CODE = {"炎": "yan", "萨尔贡": "sargon", "维多利亚": "victoria", "谢拉格": "kjerag",
        "阿戈尔": "egir", "叙拉古": "siracusa", "卡西米尔": "kazimierz",
        "乌萨斯": "ursus", "伊比利亚": "iberia", "莱塔尼亚": "lethania",
        "精准": "preci", "迅捷": "swift", "灵巧": "skillful", "坚守": "stead",
        "助力": "deput", "远见": "visi", "奇迹": "mira", "投资人": "invest",
        "突袭": "raid", "不屈": "indom", "调和": "mani", "协防干员": "empty",
        "独行": "solo", "绝技": "sunt", "聚合": "doc", "奥术": "arcane"}
BOSSES = ["假想敌：胄", "假想敌：铳", "假想敌：管", "盐风主教昆图斯",
          "阿利斯泰尔，帝国余晖", "“萨米的意志”", "假想敌：械", "假想敌：茧",
          "假想敌：鳍", "矩兽"]

def url_for(filename):
    h = hashlib.md5(filename.encode("utf-8")).hexdigest()
    return MEDIA + h[0] + "/" + h[:2] + "/" + urllib.parse.quote(filename)

def fetch(url, dest):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=25) as r:
        data = r.read()
    if len(data) < 300:
        raise ValueError("too small")
    with open(dest, "wb") as f:
        f.write(data)

ok, miss = 0, []
for name, code in CODE.items():
    dest = os.path.join(ROOT, "assets", "img", "pact", name + ".png")
    if os.path.exists(dest):
        ok += 1
        continue
    fn = "卫戍协议：盟约_icon_" + code + "Ship.png"
    try:
        fetch(url_for(fn), dest)
        ok += 1
        print("OK %s <- %s" % (name, fn))
    except Exception as e:
        miss.append(name)
        print("MISS %s (%s)" % (name, e))
    time.sleep(0.1)
print("盟约图标: %d ok / %d miss %s" % (ok, len(miss), miss))

ok2, miss2 = 0, []
for name in BOSSES:
    dest = os.path.join(ROOT, "assets", "img", "boss", name + ".png")
    if os.path.exists(dest):
        ok2 += 1
        continue
    fn = "头像_敌人_" + name + ".png"
    try:
        fetch(url_for(fn), dest)
        ok2 += 1
        print("OK %s" % name)
    except Exception as e:
        miss2.append(name)
        print("MISS %s (%s)" % (name, e))
    time.sleep(0.1)
print("领袖头像: %d ok / %d miss %s" % (ok2, len(miss2), miss2))
