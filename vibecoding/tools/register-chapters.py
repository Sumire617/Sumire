# -*- coding: utf-8 -*-
"""把 02~10 章登记进 assets/book-data.js。

直接改 book-data.js 太脆（要手写大段 hub 文案）。这个脚本持有一份章节清单，
跑一次就把 book-data.js 的 mysql.chapters 整段重写。

用法:
    python tools/register-chapters.py          # 写入 book-data.js
    python tools/register-chapters.py --check  # 只校验，不写
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOK = os.path.join(ROOT, "assets", "book-data.js")

# no / title / file / lead / kv / sections
CHAPTERS = [
    {
        "no": "02", "title": "B+ 树索引：结构、分裂与合并",
        "file": "mysql/BPlus-Tree.html",
        "lead": "索引不是「一张表」，是一棵 <b>B+ 树</b>。27 万行的真实树有三层：根页 3 条指针，"
                "3 个内部页挂着 1876 个叶页。页满了怎么裂、删多了怎么合，"
                "都留在 <code>.ibd</code> 的字节里 —— 这一页把 garbage 数出来给你看。",
        "kv": "内部记录 13 字节，叶记录 105 字节 —— 所以叶子页胖、内部页瘦",
        "sections": [
            "为什么要一棵树",
            "真实的三层结构",
            "内部节点：一个键 + 一个子页号",
            "叶页链表：范围扫描靠它",
            "分裂：页满了怎么办",
            "合并：删多了会怎样",
            "15/16 规则：为什么不是对半分"
        ]
    },
    {
        "no": "03", "title": "二级索引与回表",
        "file": "mysql/Secondary-Index.html",
        "lead": "二级索引里存的不是整行，而是<b>索引列 + 主键</b>。实测：聚簇叶子记录 53 字节，"
                "带两个隐藏列；二级叶子记录只有 34 字节，一个隐藏列都没有。"
                "所以查全行要再走一趟 —— 这就是<b>回表</b>。",
        "kv": "二级索引不带隐藏列 —— 它只知道自己能回答的问题",
        "sections": [
            "二级索引里到底有什么",
            "回表：一次查询两条路",
            "覆盖索引：什么时候不用回表",
            "索引下推：条件在索引里先算",
            "复合索引的字段顺序",
            "为什么二级索引必须带主键"
        ]
    },
    {
        "no": "04", "title": "事务：undo log 与 MVCC",
        "file": "mysql/Undo-MVCC.html",
        "lead": "改一行不是原地改 —— 是<b>写新版本，把旧版本存进 undo</b>。"
                "读的时候按快照找对应版本，所以读不阻塞写、写不阻塞读。"
                "代价是 undo 会涨，长事务不提交，purge 就清不掉。",
        "kv": "快照读走的是历史版本链，不是当前版本",
        "sections": [
            "改一行到底发生了什么",
            "MVCC 快照：四次读的时间线",
            "三个隐藏列：谁改的、undo 在哪",
            "undo 表空间在磁盘上",
            "长事务：history list 为什么会涨",
            "purge：谁来收拾旧版本"
        ]
    },
    {
        "no": "05", "title": "redo log 与崩溃恢复",
        "file": "mysql/Redo-Log.html",
        "lead": "redo log 不是数据，是<b>流水账</b>：「我对哪个页做了什么」。"
                "崩溃后靠它把没落盘的改动重放一遍。实测 32 个 redo 文件共 64 MB，"
                "块头里能直接读出 <code>MySQL 9.2.0</code> 的版本字符串。",
        "kv": "WAL：数据页可以慢慢刷，redo 必须先落盘",
        "sections": [
            "redo log 记的是什么",
            "八个 LSN 各指什么",
            "LSN 真的会涨",
            "redo 落在哪些文件里",
            "块头：512 字节里有什么",
            "checkpoint 推进了什么",
            "崩溃恢复的两个阶段"
        ]
    },
    {
        "no": "06", "title": "锁：行锁、间隙锁与 next-key",
        "file": "mysql/Locks.html",
        "lead": "同一张表，四条不同的 SQL，锁完全不一样："
                "<code>X,REC_NOT_GAP</code>（只锁行）、<code>X,GAP</code>（只锁间隙）、"
                "<code>X</code>（next-key，行 + 间隙）、<code>S</code>（共享）。"
                "本页每一种都是当场抓出来的真实锁快照。",
        "kv": "加不加索引，锁的范围天差地别",
        "sections": [
            "从表级到记录级",
            "四种场景四种锁",
            "间隙锁：防幻读的那道闸",
            "next-key：记录和间隙一起锁",
            "意向锁：表级和行级不打架",
            "真实的锁等待链",
            "走不走索引，锁的范围完全不同"
        ]
    },
    {
        "no": "07", "title": "Buffer Pool 与页的换入换出",
        "file": "mysql/Buffer-Pool.html",
        "lead": "512 MB 的内存缓存，装着 17577 个页。实测命中分布："
                "INDEX 页 15259 个、UNDO_LOG 页 1899 个，LRU 链表里 6399 个是「老区」的。"
                "全表扫描一次，你的热数据可能就被挤出去了 —— 除非有老区机制。",
        "kv": "为什么 LRU 要分老区和新区",
        "sections": [
            "缓冲池里装的是什么",
            "按页类型看占用",
            "命中率与空闲页",
            "LRU 链表与老区机制",
            "脏页：改了还没落盘",
            "刷盘：checkpoint 与 IO 线程",
            "doublewrite：写崩了怎么救"
        ]
    },
    {
        "no": "08", "title": "大字段：行外存储与 overflow 页",
        "file": "mysql/Overflow-Large-Field.html",
        "lead": "一行塞不进 16 KB 的页怎么办？InnoDB 把大字段拆出去，"
                "记录里只留一个指针。实测 t_overflow.ibd 一共 8 页："
                "1 个索引页装着 3 条记录，另外 2 页专门存大字段本体。",
        "kv": "行内放不下就放外面 —— 页里只留指针",
        "sections": [
            "一行到底能有多大",
            "行内与行外：两种存法",
            "实测：8 个页里 3 个是 LOB 页",
            "LOB 页去了独立的表空间",
            "记录里那个 20 字节的指针",
            "大字段该怎么设计"
        ]
    },
    {
        "no": "09", "title": "优化器与索引选择",
        "file": "mysql/Optimizer.html",
        "lead": "九条 SQL，九份真实的 EXPLAIN。同一张表，"
                "查全行要回表、查单列不用；复合索引只用到前缀时 key_len 会变短；"
                "索引列被函数包住，直接全表扫。优化器凭什么这么选？",
        "kv": "type 这一列从 const 到 ALL，差了十万倍",
        "sections": [
            "优化器在做什么",
            "EXPLAIN 逐列读",
            "九条 SQL 的真实对照",
            "回表 vs 覆盖索引",
            "复合索引的前缀",
            "统计信息从哪来",
            "优化器也会选错"
        ]
    },
    {
        "no": "10", "title": "分区表",
        "file": "mysql/Partitioning.html",
        "lead": "分区是<b>文件级</b>的：p0/p1/p2 三个 RANGE 分区，"
                "就是三个独立的 <code>.ibd</code> 文件、三棵独立的 B+ 树、三个不同的 index_id。"
                "好处是能整块丢弃历史数据，代价是唯一键必须带上分区列。",
        "kv": "分区是文件级 —— 每个分区一棵独立的树",
        "sections": [
            "一张逻辑表，几个物理分区",
            "文件级：三个 .ibd 就是证据",
            "每个分区一棵独立的树",
            "分区裁剪：只碰该碰的分区",
            "RANGE 分区怎么定边界",
            "分区不等于分表"
        ]
    },
]


def js_str(s):
    """转成一个安全的 JS 单引号字符串。"""
    return "'" + s.replace("\\", "\\\\").replace("'", "\\'") + "'"


def render():
    """生成 mysql.chapters 数组的 JS 源码（02~10）。"""
    parts = []
    for c in CHAPTERS:
        secs = ",\n            ".join(js_str(s) for s in c["sections"])
        parts.append(
            "      { no:%s, title:%s, file:%s,\n"
            "        hub:{\n"
            "          lead:%s,\n"
            "          kv:%s,\n"
            "          sections:[\n            %s\n          ]\n"
            "        } }" % (
                js_str(c["no"]), js_str(c["title"]), js_str(c["file"]),
                js_str(c["lead"]), js_str(c["kv"]), secs))
    return ",\n".join(parts)


def main():
    check_only = "--check" in sys.argv
    src = open(BOOK, encoding="utf-8").read()

    # 定位 mysql.chapters 数组的结束位置
    m = re.search(r"(  mysql: \{.*?chapters:\[)(.*?)(\n    \],)", src, re.S)
    if not m:
        print("!! 找不到 mysql.chapters 数组")
        return 1

    body = m.group(2)
    # 保留第 01 章（数组里的第一项）
    first = re.search(r"(\{ no:'01'.*?\n        \} \})", body, re.S)
    if not first:
        print("!! 找不到第 01 章条目")
        return 1

    new_body = "\n      " + first.group(1) + ",\n" + render()
    out = src[:m.start(2)] + new_body + src[m.end(2):]

    if check_only:
        print("would write", len(new_body), "chars")
        return 0
    with open(BOOK, "w", encoding="utf-8") as f:
        f.write(out)
    print("book-data.js 已更新：新增", len(CHAPTERS), "章")
    return 0


if __name__ == "__main__":
    sys.exit(main())
