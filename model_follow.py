"""모델 세대 자동 따라가기(표준 라이브러리만, Python 3.8+).

- Codex: ~/.codex/models_cache.json(Codex가 스스로 갱신)의 visibility=list 모델 중
  최고 세대를 고르고, config.toml 최상위 `model = "..."`가 더 낮은 세대일 때만 올린다.
  내리지 않고, 다른 계열(gpt 외)로 바꾸지 않으며, 해석할 수 없으면 손대지 않는다.
- Gemini 등급(neon·carbon): `agy models` 출력에서 최고 세대 gemini-N-<등급>-medium을 고른다.
- 켜기: python model_follow.py --enable (끄기 --disable). 켜져 있을 때만
  work_board_mcp.py 시작 때 검사(12시간에 한 번). 직접 검사: --force [--dry-run]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

GEN = re.compile(r"^(gpt|gemini)-(\d+(?:\.\d+)*)(?:-|$)")
MODEL_LINE = re.compile(r'^(\s*model\s*=\s*)"([^"\n]*)"(\s*(?:#.*)?)$')
TABLE = re.compile(r"^\s*\[")
INTERVAL_S = 12 * 3600
BAK = ".before-model-follow.bak"


def gen_key(slug: str):
    """'gpt-6.2-sol' -> ('gpt', (6, 2)). 해석 불가면 None."""
    m = GEN.match(slug or "")
    if not m:
        return None
    nums = tuple(int(x) for x in m.group(2).split("."))
    while len(nums) > 1 and nums[-1] == 0:
        nums = nums[:-1]
    return m.group(1), nums


# 주력이 아닌 변형(경량·미리보기·특수 용도)은 세대 비교에서 뺀다(R2 Gemini 지적: gpt-7-mini 선등재 시 오인·고착 방지)
VARIANTS = {"mini", "nano", "lite", "fast", "instant", "preview", "alpha", "beta", "exp",
            "experimental", "realtime", "audio", "search", "image", "auto", "review", "reserve"}


def is_variant(slug: str) -> bool:
    return any(tok in VARIANTS for tok in slug.lower().split("-")[2:])


def codex_latest(cache: dict):
    """list 주력 gpt 모델 중 최고 세대. 그 모델이 목록 우선순위(priority)도 가장 앞이어야 함.
    동률·세대와 우선순위 불일치·없음이면 None(판단 보류)."""
    found = []
    for m in cache.get("models") or []:
        if not isinstance(m, dict) or m.get("visibility") != "list":
            continue
        slug = str(m.get("slug", ""))
        k = gen_key(slug)
        if not k or k[0] != "gpt" or is_variant(slug):
            continue
        pr = m.get("priority") if isinstance(m.get("priority"), int) else 10 ** 6
        found.append((k[1], -pr, slug))
    if not found:
        return None
    top = max(found)
    if sum(1 for r in found if r[:2] == top[:2]) > 1:
        return None
    if top[1] != max(r[1] for r in found):  # 최고 세대가 목록 맨 앞이 아니면 비정상 등재로 보고 보류
        return None
    return top[2]


def gemini_latest(tier: str, models_text: str):
    """`agy models` 출력에서 gemini-N-<tier>-medium 최고 세대."""
    pat = re.compile(r"^(gemini-(\d+(?:\.\d+)*)-%s-medium)\b" % re.escape(tier), re.M)
    found = [(gen_key(m.group(1))[1], m.group(1)) for m in pat.finditer(models_text or "")]
    return max(found)[1] if found else None


def top_model_line(lines):
    """첫 표 머리 전 `model = "..."` 줄 번호와 값."""
    for i, line in enumerate(lines):
        if TABLE.match(line):
            break
        m = MODEL_LINE.match(line.rstrip("\r\n"))
        if m:
            return i, m.group(2)
    return None, None


def save_atomic(p: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=str(p.parent), prefix=p.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, str(p))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def toml_same_except_model(old: str, new: str, cur: str, latest: str) -> bool:
    """Python 3.11+면 tomllib로 바꾸기 전후를 확인: 최상위 model만 cur->latest, 나머지 동일.
    tomllib가 없으면(3.8~3.10) 줄 단위 검사 결과만 믿는다."""
    try:
        import tomllib
    except ImportError:
        return True
    try:
        a, b = tomllib.loads(old), tomllib.loads(new)
    except Exception:  # noqa: BLE001
        return False
    if a.get("model") != cur or b.get("model") != latest:
        return False
    a.pop("model"); b.pop("model")
    return a == b


def bump_codex(home: Path, dry_run: bool = False) -> str:
    cfg, cache_p = home / ".codex" / "config.toml", home / ".codex" / "models_cache.json"
    if not cfg.is_file() or not cache_p.is_file():
        return "Codex: 설정 또는 모델 목록 없음(그대로)"
    try:
        cache = json.loads(cache_p.read_text(encoding="utf-8-sig"))
        latest = codex_latest(cache)
    except (OSError, ValueError, AttributeError):
        return "Codex: 모델 목록 읽기 실패(그대로)"
    raw = cfg.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return "Codex: 설정 인코딩 해석 불가(그대로)"
    lines = text.splitlines(keepends=True)
    i, cur = top_model_line(lines)
    if i is None:
        return "Codex: 최상위 model 줄 없음 또는 큰따옴표 형식 아님(그대로)"
    ck, lk = gen_key(cur), gen_key(latest or "")
    if not latest or not ck or not lk or ck[0] != lk[0]:
        return "Codex: %s 유지(비교할 수 없음)" % cur
    if lk[1] <= ck[1]:
        known = any(isinstance(m, dict) and m.get("slug") == cur for m in (cache.get("models") or []))
        note = "" if known else ", 현재 값이 Codex 모델 목록에 없음: 직접 확인 권장"
        return "Codex: %s 유지(목록 최고 세대 %s%s)" % (cur, latest, note)
    if dry_run:
        return "Codex: %s -> %s 예정" % (cur, latest)
    m = MODEL_LINE.match(lines[i].rstrip("\r\n"))
    eol = lines[i][len(lines[i].rstrip("\r\n")):]
    lines[i] = '%s"%s"%s%s' % (m.group(1), latest, m.group(3), eol)
    if not toml_same_except_model(text, "".join(lines), cur, latest):
        return "Codex: %s 유지(TOML 구조 확인 실패)" % cur
    bak = cfg.with_name(cfg.name + BAK)
    if not bak.exists():
        bak.write_bytes(raw)
    out = "".join(lines).encode("utf-8")
    save_atomic(cfg, (b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b"") + out)
    return "Codex: %s -> %s (다음 실행부터)" % (cur, latest)


def state_path(home: Path) -> Path:
    return home / ".claude" / "work-board" / "model-follow.json"


def read_state(home: Path) -> dict:
    try:
        st = json.loads(state_path(home).read_text(encoding="utf-8"))
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(home: Path, st: dict) -> None:
    p = state_path(home)
    p.parent.mkdir(parents=True, exist_ok=True)
    save_atomic(p, json.dumps(st, ensure_ascii=False, indent=1).encode("utf-8"))


def run_due(home: Path, force: bool = False, dry_run: bool = False) -> list:
    """켜져 있을 때만, 12시간에 한 번 검사. 결과 문장 목록(검사 안 하면 빈 목록)."""
    st = read_state(home)
    if not st.get("enabled"):
        return []
    if not force and time.time() - float(st.get("last_check", 0) or 0) < INTERVAL_S:
        return []
    res = [bump_codex(home, dry_run)]
    if not dry_run:
        st.update(last_check=time.time(), result=res)
        try:
            write_state(home, st)
        except OSError:
            pass
    return res


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", default=str(Path.home()))
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--enable", action="store_true", help="자동 따라가기 켬")
    g.add_argument("--disable", action="store_true", help="자동 따라가기 끔")
    a = ap.parse_args()
    home = Path(a.home)
    if a.enable or a.disable:
        st = read_state(home)
        st["enabled"] = bool(a.enable)
        write_state(home, st)
        print("모델 세대 자동 따라가기: " + ("켬(Codex 설정은 새 세대일 때만 올림)" if a.enable else "끔"))
        if a.disable:
            return
    res = run_due(home, a.force or a.enable, a.dry_run)
    for line in res or ["검사하지 않음(꺼져 있거나 12시간 간격 전)"]:
        print(line)


if __name__ == "__main__":
    main()
