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

2. 行尾统一（与本仓库其它文档一致）
   - .md / .sql / .yml / .conf / .cnf / .ps1  -> CRLF
   - .sh 保持 LF（CRLF 会让 bash 报 `$'\\r': command not found`）

用法：
    python scripts/normalize.py            # 处理整个 sqlforge 目录
    python scripts/normalize.py --check    # 只检查不修改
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

# -h<ip> / -P<port> / -p<port> / -uroot / -proot123456
#
# 负向断言 (?<!['\w-]) 是幂等性的关键：
#   已经写成 '''-proot123456''' 的内容前面紧挨着单引号，不再匹配，
#   否则每次执行都会再包一层引号（''' → '''' → ''''' …），文件被无限污染。
#   -h / -P / -p 后面紧跟数字，和引号无关，不需要负向断言。
RE_HOST = re.compile(r"-h(\d[\d.]*)")
RE_PORT_UPPER = re.compile(r"-P(\d{4,5})\b")
RE_PORT_LOWER = re.compile(r"-p(\d{4,5})\b")
RE_USER = re.compile(r"(?<!['\w-])-uroot\b")
RE_PASS = re.compile(r"(?<!['\w-])-proot123456\b")


def fix_flags(text: str) -> str:
    text = RE_HOST.sub(r"-h \1", text)
    text = RE_PORT_UPPER.sub(r"-P \1", text)
    text = RE_PORT_LOWER.sub(r"-p \1", text)
    text = RE_USER.sub(r"-u root", text)
    text = RE_PASS.sub(r"'-proot123456'", text)
    return text


def _apply(text: str, ext: str) -> str:
    """把一段文本归一成目标形态：参数修正 + 行尾统一。"""
    if ext in FLAG_EXT:
        text = fix_flags(text)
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

    fixed = fix_flags(text) if ext in FLAG_EXT else text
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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="只检查不修改")
    args = ap.parse_args()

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
