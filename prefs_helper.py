"""Claude Code 최적화(기본 설정 + 토큰 절약 지침)를 받는 PC에 맞추거나 되돌린다(표준 라이브러리만, Python 3.8+).

python -I prefs_helper.py install --claude-dir <Claude 설정 폴더> [--vscode-user <VS Code User 폴더>] --state <상태 파일> [--items guide,settings]
python -I prefs_helper.py remove  --state <상태 파일>
- Claude Code settings.json: model=opus(별칭: 새 Opus 세대를 자동으로 따름), effortLevel=high(모델 ID 없는 최상위 키)
- VS Code settings.json: claudeCode.preferredLocation=panel, claudeCode.newLook=true, claudeCode.hideOnboarding=true
- CLAUDE.md: 표시된 관리 블록(토큰 절약 지침)만 넣거나 바꾼다. 블록 밖 내용·BOM·줄바꿈 형식은 그대로 둔다.
설치 때만 원본을 *.before-work-board.bak으로 한 번 남기고, 바꾸기 전 값은 저장에 성공한 뒤 상태 파일에 적는다.
되돌릴 때는 지금 값이 이 도구가 넣은 값과 같을 때만 원래 값으로 돌린다(그 뒤 사용자가 바꾼 값·블록은 둔다).
원래 없던 파일은 되돌린 뒤 비면 지운다. 주석 등으로 엄격한 JSON이 아닌 설정 파일은 손대지 않는다.
오류가 있으면 종료 코드 1.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

CLAUDE_PREFS = [(["model"], "opus"), (["effortLevel"], "high")]  # 모델 ID를 쓰지 않아 세대가 바뀌어도 그대로 적용
VSCODE_PREFS = [(["claudeCode.preferredLocation"], "panel"), (["claudeCode.newLook"], True), (["claudeCode.hideOnboarding"], True)]
BEGIN = "<!-- BEGIN work-board-share: 토큰 절약 지침 -->"
END = "<!-- END work-board-share: 토큰 절약 지침 -->"
GUIDE = """# 토큰·도구 호출 절약과 진행 보고 (작업 현황 패키지가 넣은 지침, 제거하면 이 블록만 빠짐)
- 서로 독립인 파일 열람·검색·명령은 가능하면 한 번에 병렬로 부른다. 불필요한 반복 열람을 줄인다.
- 큰 파일은 필요한 구간만 읽는다(줄 범위·검색 활용). 긴 코드·로그를 다시 만들거나 붙여 넣지 않는다.
- 새 코드를 쓰기 전에 기존 코드·스크립트를 찾아 재사용하고, 새 코드는 불필요한 연산·중복 없이 만든다.
- 스크립트 출력은 대량 로그 대신 핵심 요약·검산 결과만 낸다.
- 답변은 간결하게: 결론을 먼저 쓰고, 중간 안내는 짧게, 마지막에 한 번 정리한다. 요청받은 세부 사항은 빠뜨리지 않는다.
- 사용자가 요청한 검토·시험·검증은 효율을 이유로 생략하거나 줄이지 않는다.
- progress 도구(work-board)가 있으면 3단계 이상 걸리는 작업은 시작할 때·단계를 끝낼 때마다·끝날 때 진행도를 보고한다."""
ERRORS = []
MISSING_MARK = {"__missing__": True}


class Missing:
    pass


MISSING = Missing()


def backup(p: Path) -> None:
    b = p.with_name(p.name + ".before-work-board.bak")
    if p.exists() and not b.exists():
        shutil.copy2(p, b)


def save(p: Path, data: bytes, first_backup: bool) -> None:
    """같은 폴더 임시 파일에 쓴 뒤 교체. 설치 때만 원본을 1회 백업."""
    p.parent.mkdir(parents=True, exist_ok=True)
    if first_backup:
        backup(p)
    fd, tmp = tempfile.mkstemp(prefix=p.name + ".", suffix=".tmp", dir=str(p.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, p)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def jbytes(data: dict) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def get(d, path: list):
    for k in path:
        if not isinstance(d, dict) or k not in d:
            return MISSING
        d = d[k]
    return d


def put(d: dict, path: list, value) -> bool:
    for k in path[:-1]:
        if not isinstance(d.get(k, {}), dict):
            return False
        d = d.setdefault(k, {})
    if value is MISSING:
        d.pop(path[-1], None)
    else:
        d[path[-1]] = value
    return True


def prune(d: dict, path: list) -> None:
    """되돌린 뒤 비게 된 상위 객체를 지운다."""
    for n in range(len(path) - 1, 0, -1):
        parent = get(d, path[:n - 1]) if n > 1 else d
        child = get(d, path[:n])
        if isinstance(child, dict) and not child and isinstance(parent, dict):
            parent.pop(path[n - 1], None)


def read_json(p: Path) -> dict:
    if not p.exists():
        return {}
    data = json.loads(p.read_text(encoding="utf-8-sig") or "{}")
    if not isinstance(data, dict):
        raise ValueError("최상위가 객체가 아님")
    return data


def manual(prefs: list) -> str:
    return ", ".join(f'"{".".join(pth)}": {json.dumps(v)}' for pth, v in prefs)


def apply_prefs(p: Path, prefs: list, st: dict) -> str:
    try:
        data = read_json(p)
    except ValueError:
        return f"엄격한 JSON이 아니라(주석 등) 건너뜀(손대지 않음). 원하면 직접 추가: {manual(prefs)} ({p})"
    existed = p.exists()
    rec = st.get(str(p), {})
    pending, changed, odd = {}, [], []
    for path, value in prefs:
        key = json.dumps(path, ensure_ascii=False)
        cur = get(data, path)
        if cur == value:
            continue
        if not put(data, path, value):
            odd.append(".".join(path))
            continue
        if key not in rec:  # 재설치 때는 처음 원래 값을 유지
            pending[key] = {"old": MISSING_MARK if cur is MISSING else cur, "new": value}
        changed.append(".".join(path))
    if changed:
        save(p, jbytes(data), first_backup=True)
        # 저장에 성공한 뒤에만 상태에 적는다
        entry = st.setdefault(str(p), {})
        entry.update(pending)
        st.setdefault("_existed", {}).setdefault(str(p), existed)
    msg = "맞춤: " + ", ".join(changed) if changed else "이미 같은 값"
    if odd:
        msg += " / 형식이 달라 건너뜀: " + ", ".join(odd)
    return msg + f" ({p})"


def revert_prefs(p: Path, rec: dict, existed: bool) -> str:
    if not p.exists():
        return f"파일 없음 ({p})"
    try:
        data = read_json(p)
    except ValueError:
        return f"엄격한 JSON이 아니라 건너뜀(손대지 않음) ({p})"
    done, kept = [], []
    for key, r in rec.items():
        path = json.loads(key)
        if get(data, path) != r["new"]:
            kept.append(".".join(path))  # 사용자가 그 뒤 바꾼 값은 둔다
            continue
        old = MISSING if r["old"] == MISSING_MARK else r["old"]
        put(data, path, old)
        if old is MISSING:
            prune(data, path)
        done.append(".".join(path))
    msg = "되돌림: " + ", ".join(done) if done else "되돌릴 값 없음"
    if done:
        if not existed and not data:
            p.unlink()
            msg += "(이 도구가 만든 빈 파일 지움)"
        else:
            save(p, jbytes(data), first_backup=False)
    if kept:
        msg += " / 설치 뒤 직접 바꾼 값은 그대로: " + ", ".join(kept)
    return msg + f" ({p})"


def read_text_keep(p: Path) -> tuple[str, bool, str]:
    """(LF로 맞춘 글, BOM 여부, 원래 줄바꿈)"""
    raw = p.read_bytes() if p.exists() else b""
    bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig")
    crlf = text.count("\r\n")
    if crlf and crlf == text.count("\n"):  # 모두 CRLF일 때만 바꿔 다루고 저장 때 되돌림
        return text.replace("\r\n", "\n"), bom, "\r\n"
    return text, bom, "\n"  # LF 또는 섞인 줄바꿈은 그대로(새 블록 줄만 LF)


def to_bytes(text: str, bom: bool, nl: str) -> bytes:
    return (b"\xef\xbb\xbf" if bom else b"") + text.replace("\n", nl).encode("utf-8")


def find_block(text: str) -> tuple[int, int]:
    i = text.find(BEGIN)
    if i < 0:
        return -1, -1
    j = text.find(END, i)
    if j < 0:
        raise ValueError("관리 블록 끝 표시가 없음")
    return i, j + len(END)


def without_block(text: str, i: int, j: int) -> str:
    before, after = text[:i].rstrip("\n"), text[j:].lstrip("\n")
    if before and after:
        return before + "\n\n" + after
    return before + "\n" if before else after


def digest(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def apply_guide(p: Path, st: dict) -> str:
    text, bom, nl = read_text_keep(p)
    existed = p.exists()
    block = BEGIN + "\n" + GUIDE + "\n" + END
    i, j = find_block(text)
    if i >= 0:
        prev = st.get("claude_md", {}).get("block_sha256")
        if text[i:j] == block:
            return f"이미 같은 지침 ({p})"
        if prev and digest(text[i:j]) != prev:
            return f"지침 블록을 직접 고친 흔적이 있어 건너뜀(손대지 않음) ({p})"
        new = text[:i] + block + text[j:]
    else:
        new = text.rstrip("\n") + ("\n\n" if text.strip() else "") + block + "\n"
    save(p, to_bytes(new, bom, nl), first_backup=True)
    info = st.setdefault("claude_md", {"path": str(p), "existed": existed})
    info["block_sha256"] = digest(block)
    return ("지침 갱신" if i >= 0 else "지침 추가") + f" ({p})"


def revert_guide(info: dict) -> str:
    p = Path(info["path"])
    if not p.exists():
        return f"파일 없음 ({p})"
    text, bom, nl = read_text_keep(p)
    i, j = find_block(text)
    if i < 0:
        return f"지침 블록 없음 ({p})"
    if info.get("block_sha256") and digest(text[i:j]) != info["block_sha256"]:
        return f"지침 블록을 직접 고친 흔적이 있어 그대로 둠 ({p})"
    rest = without_block(text, i, j)
    if not info.get("existed") and not rest.strip():
        p.unlink()
        return f"지침 뺌(이 도구가 만든 빈 파일 지움) ({p})"
    save(p, to_bytes(rest, bom, nl), first_backup=False)
    return f"지침 뺌 ({p})"


def run(label: str, fn, *a) -> None:
    try:
        print(f"{label}: {fn(*a)}")
    except Exception as e:  # 한 파일 오류가 다른 파일을 막지 않게
        ERRORS.append(label)
        print(f"{label}: 오류 {type(e).__name__}로 건너뜀(손대지 않음)")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["install", "remove"])
    ap.add_argument("--claude-dir", default="")
    ap.add_argument("--vscode-user", default="")
    ap.add_argument("--state", required=True)
    ap.add_argument("--items", default="guide,settings", help="guide(토큰 절약 지침), settings(기본 설정) 중 쉼표로")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sp = Path(a.state)
    st = json.loads(sp.read_text(encoding="utf-8")) if sp.exists() else {}
    st.setdefault("prefs", {})
    if a.action == "install":
        items = {x.strip() for x in a.items.split(",") if x.strip()}
        if a.claude_dir and "settings" in items:
            run("Claude Code 설정", apply_prefs, Path(a.claude_dir) / "settings.json", CLAUDE_PREFS, st["prefs"])
        if a.claude_dir and "guide" in items:
            run("토큰 절약 지침", apply_guide, Path(a.claude_dir) / "CLAUDE.md", st)
        if a.vscode_user and "settings" in items:
            run("VS Code 설정", apply_prefs, Path(a.vscode_user) / "settings.json", VSCODE_PREFS, st["prefs"])
        sp.parent.mkdir(parents=True, exist_ok=True)
        sp.write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")
    else:
        existed = st["prefs"].get("_existed", {})
        for f, rec in st["prefs"].items():
            if f != "_existed" and rec:
                run("설정", revert_prefs, Path(f), rec, existed.get(f, True))
        if st.get("claude_md"):
            run("토큰 절약 지침", revert_guide, st["claude_md"])
    sys.exit(1 if ERRORS else 0)


if __name__ == "__main__":
    main()
