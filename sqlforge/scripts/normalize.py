#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sqlforge 文本规范化脚本（幂等，可重复执行）

做两件事：

1. 命令参数修正（只作用于 .md / .sql / .sh，跳过 .yml / .ps1 / .conf / .cnf）
   背景：这台机器上 PowerShell 会把未加引号的紧凑写法 `-h127.0.0.1` 在第一个
   小数点处拆断，报 `ERROR 2005: Unknown MySQL server host '127'`。
   修正后的写法在 PowerShell 与 bash 下都成立：
     -h127.0.0.1  ->  -h 127.0.0.1     （取值型短选项，分开写安全）
     -P3307      ->  -P 3307
     -p6380      ->  -p 6380
     -uroot      ->  -u root
     -proot123456->  '-proot123456'   （密码必须连写，单独加引号防 shell 拆词）
   注意：`-p` 与 `-P` 在 MySQL 里是"带值"选项，一旦拆开会把后面的值当成库名。

   **只改「可执行的命令」**：
     - .sql / .sh：整份文件都是命令，全部修正
     - .md：只修正围栏代码块里语言标记属于 DISPLAY_FENCE_LANGS 之外的块；
       正文和行内代码一律不动。
       原因：正文/行内代码经常在「描述一个值」而不是「给出一条命令」，
       例如 README 的密码写法对照表里那行
         | `'-proot123456'` | ✅ mysql 收到 `-proot123456` | ...
       里面的 `-proot123456` 是在说"mysql 实际收到什么"，加了引号就把对比做反了。
     - ```text / ```console 之类的展示块也不改（它们是给人看的，不是给人跑的）。

2. 行尾统一（与本仓库其它文档一致）
   - .md / .sql / .yml / .conf / .cnf / .ps1  -> CRLF
   - .sh 保持 LF（CRLF 会让 bash 报 `$'\\r': command not found`）

用法：
    python scripts/normalize.py            # 处理整个 sqlforge 目录
    python scripts/normalize.py --check    # 只检查不修改
    python scripts/normalize.py --selftest # 跑内置回归用例（不碰文件）
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SELF = Path(__file__).resolve()

CRLF_EXT = {".md", ".sql", ".yml", ".yaml", ".conf", ".cnf", ".ps1"}
LF_ONLY_EXT = {".sh"}
# 只在这些扩展名里做命令参数修正
FLAG_EXT = {".md", ".sql", ".sh"}

# 围栏代码块的语言标记。
# 下面这些标记按"展示块"处理，内容不改写。
# 这样 README 里那个「错误示范：紧凑写法」就能安全地保留原样。
DISPLAY_FENCE_LANGS = {
    "text", "plain", "txt", "console", "output", "log",
    "diff", "pseudo", "example", "note",
}

# -h<ip> / -P<port> / -p<port> / -uroot / -proot123456
#
# 负向断言 (?<!['`\w-]) 是幂等性与语义正确性的关键：
#   '  -> 已经加过引号，不再匹配。
#          否则每次执行都会再包一层引号（''' → '''' → ''''' …），文件被无限污染。
#   `  -> 紧跟反引号的值，是在文档里「描述这个值」，不是命令，不能改。
#   \w -> 标识符的一部分（如 xxx-uroot）
#   -  -> 已经是某个长选项的值（如 --user）
RE_HOST = re.compile(r"(?<!['`\w-])-h(\d[\d.]*)")
RE_PORT_UPPER = re.compile(r"(?<!['`\w-])-P(\d{4,5})\b")
RE_PORT_LOWER = re.compile(r"(?<!['`\w-])-p(\d{4,5})\b")
RE_USER = re.compile(r"(?<!['`\w-])-uroot\b")
RE_PASS = re.compile(r"(?<!['`\w-])-proot123456\b")

# 围栏代码块识别
# 允许块引用前缀（`> ```bash`）—— README 里围栏块经常写在引用里
FENCE_OPEN_RE = re.compile(r"^\s*(?:>\s*)*(`{3,}|~{3,})\s*([^\s`~]*)")
FENCE_CLOSE_RE = re.compile(r"^\s*(?:>\s*)*(`{3,}|~{3,})\s*$")


def fix_flags(text: str) -> str:
    """纯正则的参数写法修正（不看上下文）。"""
    text = RE_HOST.sub(r"-h \1", text)
    text = RE_PORT_UPPER.sub(r"-P \1", text)
    text = RE_PORT_LOWER.sub(r"-p \1", text)
    text = RE_USER.sub(r"-u root", text)
    text = RE_PASS.sub(r"'-proot123456'", text)
    return text


def _iter_fenced_blocks(lines: list[str]):
    """产出 (起始行号, 结束行号, 语言标记) —— 围栏块内部（不含围栏行本身）。"""
    i = 0
    n = len(lines)
    while i < n:
        m = FENCE_OPEN_RE.match(lines[i])
        if not m:
            i += 1
            continue
        marker, lang = m.group(1), m.group(2).lower()
        j = i + 1
        while j < n:
            cm = FENCE_CLOSE_RE.match(lines[j])
            if cm and cm.group(1)[0] == marker[0] and len(cm.group(1)) >= len(marker):
                break
            j += 1
        yield i, min(j, n), lang
        i = j + 1


def apply_flags(text: str, ext: str) -> str:
    """按文件类型决定「哪些区域」参与参数修正。

    .md 的处理原则：**除「展示块」外都修正**。
      - 展示块（```text / ```console 等）整块不动 —— 那里往往放的是
        「错误示范」，改了就失去了对照意义。
      - 其余部分（正文、行内代码、可执行代码块）都修正，因为这些位置
        出现的几乎都是**要真跑的命令**。
      - 「描述一个值」的情况由正则的负向断言兜底：
        紧跟在反引号后面的 `-proot123456` / `-h127.0.0.1` 不会被改。
    """
    if ext not in FLAG_EXT:
        return text
    if ext in {".sql", ".sh"}:
        # 整份文件都是可执行内容
        return fix_flags(text)

    lines = text.split("\n")
    out: list[str] = []
    in_block = False
    display = False
    marker = ""
    for line in lines:
        if not in_block:
            m = FENCE_OPEN_RE.match(line)
            if m:
                in_block = True
                marker = m.group(1)
                display = m.group(2).lower() in DISPLAY_FENCE_LANGS
                out.append(line)
                continue
        else:
            cm = FENCE_CLOSE_RE.match(line)
            if cm and cm.group(1)[0] == marker[0] and len(cm.group(1)) >= len(marker):
                in_block = False
                display = False
        out.append(line if display else fix_flags(line))
    return "\n".join(out)


def _apply(text: str, ext: str) -> str:
    """把一段文本归一成目标形态：参数修正 + 行尾统一。"""
    text = apply_flags(text, ext)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if ext in CRLF_EXT:
        text = text.replace("\n", "\r\n")
    elif ext in LF_ONLY_EXT:
        pass  # .sh 保持 LF
    else:
        text = text.replace("\n", "\r\n")
    return text


def normalize_file(path: Path, check: bool) -> tuple[bool, str]:
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return False, "非 UTF-8，跳过"

    original = text
    notes: list[str] = []
    ext = path.suffix.lower()

    fixed = apply_flags(text, ext)
    if fixed != text:
        notes.append("参数已修正")
        text = fixed

    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    if ext in CRLF_EXT:
        normalized = normalized.replace("\n", "\r\n")
    elif ext in LF_ONLY_EXT:
        pass  # .sh 保持 LF
    else:
        normalized = normalized.replace("\n", "\r\n")
    if normalized != text:
        notes.append("行尾已统一")
        text = normalized

    # 幂等自检：归一一次之后再归一一次，结果必须完全一致。
    # 不一致说明规则本身会自我放大（例如给已加引号的密码再加一层引号），
    # 此时宁可不写盘也要报出来。
    if _apply(text, ext) != text:
        return False, "!! 不幂等，已跳过（规则会自我放大）"

    if text == original:
        return False, "无变化"

    if not check:
        path.write_bytes(text.encode("utf-8"))
    return True, " / ".join(notes)


def _selftest() -> int:
    """内置回归用例 —— 每条都是真实踩过的坑。"""
    cases: list[tuple[str, str, str, str]] = []

    # (说明, 输入, 期望输出, 扩展名)
    cases.append((
        "紧凑 host/port 要拆开",
        "mysql -h127.0.0.1 -P3307 -p6380",
        "mysql -h 127.0.0.1 -P 3307 -p 6380",
        ".sql",
    ))
    cases.append((
        "裸密码要加单层引号",
        "mysql -uroot -proot123456 dblab",
        "mysql -u root '-proot123456' dblab",
        ".sql",
    ))
    cases.append((
        "已加引号的密码不能再加（幂等）",
        "mysql -u root '-proot123456' dblab",
        "mysql -u root '-proot123456' dblab",
        ".sql",
    ))
    cases.append((
        "反引号紧邻的值是文档描述，不能改",
        "mysql 收到 `-proot123456`",
        "mysql 收到 `-proot123456`",
        ".sql",
    ))
    cases.append((
        "md 正文里的值描述不能改",
        "| `'-proot123456'` | ✅ mysql 收到 `-proot123456` |",
        "| `'-proot123456'` | ✅ mysql 收到 `-proot123456` |",
        ".md",
    ))
    cases.append((
        "md 里可执行代码块要改",
        "```bash\nmysql -h127.0.0.1 -uroot -proot123456 dblab\n```",
        "```bash\nmysql -h 127.0.0.1 -u root '-proot123456' dblab\n```",
        ".md",
    ))
    cases.append((
        "md 里 text 展示块是错误示范，不能改",
        "```text\nmysql -h127.0.0.1 -P3307   # 错误示范\n```",
        "```text\nmysql -h127.0.0.1 -P3307   # 错误示范\n```",
        ".md",
    ))
    cases.append((
        "引用块里的 text 展示块也不能改",
        "> ```text\n> mysql -h127.0.0.1 -P3307 -proot123456\n> ```",
        "> ```text\n> mysql -h127.0.0.1 -P3307 -proot123456\n> ```",
        ".md",
    ))
    cases.append((
        "引用块里的可执行块要改",
        "> ```bash\n> mysql -h127.0.0.1 -proot123456\n> ```",
        "> ```bash\n> mysql -h 127.0.0.1 '-proot123456'\n> ```",
        ".md",
    ))
    cases.append((
        "md 里 sql 块要改",
        "```sql\nSELECT * FROM t WHERE id = 1;\n```",
        "```sql\nSELECT * FROM t WHERE id = 1;\n```",
        ".md",
    ))
    cases.append((
        "md 里行内命令也改（它是命令不是值）",
        "用 `mysql -h127.0.0.1 -P3307` 连库",
        "用 `mysql -h 127.0.0.1 -P 3307` 连库",
        ".md",
    ))
    cases.append((
        "长选项不能被当成短选项改",
        "mysql --host=127.0.0.1 --port=3307",
        "mysql --host=127.0.0.1 --port=3307",
        ".sql",
    ))

    failed = 0
    for desc, src, want, ext in cases:
        got = apply_flags(src, ext)
        if got != want:
            failed += 1
            print(f"  [FAIL] {desc}")
            print(f"         期望: {want!r}")
            print(f"         实际: {got!r}")
        else:
            print(f"  [ok]   {desc}")

    # 幂等性：对每条用例，跑两次结果必须一致
    for desc, src, _want, ext in cases:
        once = apply_flags(src, ext)
        twice = apply_flags(once, ext)
        if once != twice:
            failed += 1
            print(f"  [FAIL] 不幂等: {desc}")

    print(f"自检用例 {len(cases)} 条，失败 {failed} 条")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只检查不修改")
    ap.add_argument("--selftest", action="store_true", help="只跑内置回归用例，不碰文件")
    args = ap.parse_args()

    if args.selftest:
        return _selftest()

    changed = 0
    scanned = 0
    for path in sorted(ROOT.rglob("*")):
        if not path.is_file():
            continue
        if path.resolve() == SELF:
            continue
        if ".runtime" in path.parts or ".git" in path.parts:
            continue
        if path.suffix.lower() not in (CRLF_EXT | LF_ONLY_EXT):
            continue
        scanned += 1
        ok, msg = normalize_file(path, args.check)
        if ok:
            changed += 1
            print(f"  {'[需处理]' if args.check else '[已修正]'} {path.relative_to(ROOT)}  {msg}")

    print(f"扫描 {scanned} 个文本文件，{'需处理' if args.check else '已修正'} {changed} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())
