"""작업 현황(work-board) MCP 서버를 Codex·Antigravity 설정에 등록하거나 뺀다(표준 라이브러리만, Python 3.8+).

python -I config_helper.py install --home <홈> --python <python.exe> --script <work_board_mcp.py>
python -I config_helper.py remove  --home <홈>
- 바꾸기 전 원본은 같은 폴더에 *.before-work-board.bak으로 한 번 남긴다(이미 있으면 그대로 둔다).
- 이름이 같아도 work_board_mcp.py를 가리키지 않는 work-board 등록(다른 프로그램)은 바꾸거나 지우지 않는다.
- 형식이 깨진 설정 파일은 손대지 않는다. 저장은 임시 파일에 쓴 뒤 교체한다.
결과는 한 줄씩 'codex: ...', 'antigravity: ...'로 출력하고, 오류가 있으면 종료 코드 1.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

NAME = "work-board"
OURS = "work_board_mcp.py"
_KEY = r"(?:\"work-board\"|'work-board'|work-board)"
# [mcp_servers.work-board] 와 그 하위 표([mcp_servers.work-board.env] 등), 줄 끝 주석 허용
OUR_TABLE = re.compile(r"^\s*\[\s*mcp_servers\s*\.\s*" + _KEY + r"(?:\s*\.[^\]]*)?\s*\]\s*(?:#.*)?$")
ERRORS = []


def backup(p: Path) -> None:
    b = p.with_name(p.name + ".before-work-board.bak")
    if p.exists() and not b.exists():
        shutil.copy2(p, b)


def save(p: Path, text: str) -> None:
    backup(p)
    fd, tmp = tempfile.mkstemp(prefix=p.name + ".", suffix=".tmp", dir=str(p.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        os.replace(tmp, p)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def toml_str(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def toml_bad(text: str) -> bool:
    """tomllib(Python 3.11+)가 있으면 형식 오류 여부, 없으면 검사 생략(False)."""
    try:
        import tomllib
    except ImportError:
        return False
    try:
        tomllib.loads(text)
        return False
    except tomllib.TOMLDecodeError:
        return True


def scan(line: str, depth: int, q: str) -> tuple[int, str]:
    """한 줄을 읽어 (따옴표·주석 밖 배열 깊이, 이어지는 여러 줄 문자열 따옴표)를 돌려준다."""
    i = 0
    while i < len(line):
        c = line[i]
        if q:
            if c == "\\" and q in ('"', '"""'):
                i += 2
                continue
            if line.startswith(q, i):
                i += len(q)
                q = ""
                continue
            if c == "\n" and len(q) == 1:
                q = ""
        elif line.startswith('"""', i) or line.startswith("'''", i):
            q = line[i:i + 3]
            i += 3
            continue
        elif c in "\"'":
            q = c
        elif c == "#":
            break
        elif c == "[":
            depth += 1
        elif c == "]":
            depth = max(0, depth - 1)
        i += 1
    if len(q) == 1:  # 한 줄 문자열은 줄 끝에서 끝남
        q = ""
    return depth, q


def split_table(text: str) -> tuple[str, str]:
    """(work-board 표와 하위 표를 뺀 나머지, 뺀 부분).
    배열·여러 줄 문자열 밖에서 [로 시작하는 줄만 표 머리로 본다(표 이름 글자 종류와 무관)."""
    rest, ours, skip, depth, q = [], [], False, 0, ""
    for line in text.splitlines(keepends=True):
        if depth == 0 and not q and line.lstrip().startswith("["):
            skip = bool(OUR_TABLE.match(line))
        else:
            depth, q = scan(line, depth, q)
        (ours if skip else rest).append(line)
    return "".join(rest), "".join(ours)


def ours_toml(block: str) -> bool:
    """표의 args에 work_board_mcp.py 경로가 있으면 이 패키지 등록"""
    try:
        import tomllib
        data = tomllib.loads(block)
        t = data.get("mcp_servers", {}).get(NAME, {})
        args = t.get("args", []) if isinstance(t, dict) else []
        return any(isinstance(a, str) and a.replace("\\", "/").endswith("/" + OURS) for a in args)
    except ImportError:
        return bool(re.search(r"^\s*args\s*=\s*\[[^\n]*[/\\]" + re.escape(OURS) + r"[\"']", block, re.M))
    except Exception:
        return False


def ours_json(cur) -> bool:
    args = cur.get("args", []) if isinstance(cur, dict) else []
    return any(isinstance(a, str) and a.replace("\\", "/").endswith("/" + OURS) for a in args)


def codex(home: Path, py: str, script: str, remove: bool) -> str:
    d = home / ".codex"
    p = d / "config.toml"
    if not d.is_dir():
        return "Codex 설정 폴더(.codex)가 없어 건너뜀"
    text = p.read_text(encoding="utf-8-sig") if p.exists() else ""
    if toml_bad(text):
        return "기존 config.toml 형식 오류로 건너뜀(손대지 않음)"
    rest, ours = split_table(text)
    if ours and not ours_toml(ours):
        return "같은 이름(work-board)의 다른 등록이 있어 건너뜀(손대지 않음)"
    if remove:
        if not ours:
            return "등록 없음"
        if toml_bad(rest):
            return "뺀 결과 형식 검사 실패로 건너뜀(손대지 않음)"
        save(p, rest)
        return "등록 뺌"
    block = (
        f"[mcp_servers.{NAME}]\n"
        f"command = {toml_str(py)}\n"
        f"args = [{toml_str('-I')}, {toml_str(script)}, {toml_str('--source')}, {toml_str('codex')}]\n"
        "startup_timeout_sec = 20\n"
    )
    new = rest.rstrip("\n") + ("\n\n" if rest.strip() else "") + block
    if toml_bad(new):
        return "등록 결과 형식 검사 실패로 건너뜀(손대지 않음)"
    save(p, new)
    return ("등록 갱신" if ours else "등록함") + f" ({p})"


def antigravity_files(home: Path) -> list[Path]:
    """있는 설정 파일 전부(버전에 따라 위치가 다름). 하나도 없으면 폴더가 있는 첫 위치에 새로 만든다."""
    cands = [home / ".gemini" / "config" / "mcp_config.json", home / ".gemini" / "antigravity" / "mcp_config.json"]
    found = [c for c in cands if c.exists()]
    if found:
        return found
    return [c for c in cands if c.parent.is_dir()][:1]


def antigravity_one(p: Path, py: str, script: str, remove: bool) -> str:
    data = json.loads(p.read_text(encoding="utf-8-sig") or "{}") if p.exists() else {}
    if not isinstance(data, dict):
        return "형식이 예상과 달라 건너뜀(손대지 않음)"
    servers = data.setdefault("mcpServers", {})
    cur = servers.get(NAME)
    if cur is not None and not ours_json(cur):
        return "같은 이름(work-board)의 다른 등록이 있어 건너뜀(손대지 않음)"
    if remove:
        if cur is None:
            return "등록 없음"
        del servers[NAME]
    else:
        servers[NAME] = {"command": py, "args": ["-I", script, "--source", "antigravity"]}
    save(p, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    return "등록 뺌" if remove else ("등록 갱신" if cur is not None else "등록함")


def antigravity(home: Path, py: str, script: str, remove: bool) -> str:
    files = antigravity_files(home)
    if not files:
        return "Antigravity 설정 폴더(.gemini)가 없어 건너뜀"
    out = []
    for p in files:
        try:
            out.append(f"{antigravity_one(p, py, script, remove)} ({p})")
        except Exception as e:  # 한 파일 오류가 다른 파일을 막지 않게
            ERRORS.append(str(p))
            out.append(f"오류 {type(e).__name__}로 건너뜀(손대지 않음) ({p})")
    return "; ".join(out)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["install", "remove"])
    ap.add_argument("--home", required=True)
    ap.add_argument("--python", default="")
    ap.add_argument("--script", default="")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # 설치 스크립트가 UTF-8로 읽음(영문 Windows 대비)
    home = Path(a.home)
    py = a.python.replace("\\", "/")
    script = a.script.replace("\\", "/")
    rm = a.action == "remove"
    for label, fn in (("codex", codex), ("antigravity", antigravity)):
        try:
            print(f"{label}: {fn(home, py, script, rm)}")
        except Exception as e:  # 한 프로그램 설정 오류가 다른 쪽 등록을 막지 않게
            ERRORS.append(label)
            print(f"{label}: 오류 {type(e).__name__}로 건너뜀(손대지 않음)")
    sys.exit(1 if ERRORS else 0)


if __name__ == "__main__":
    main()
