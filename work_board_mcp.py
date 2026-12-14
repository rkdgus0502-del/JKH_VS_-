"""work-board 진행도 MCP 서버(표준 라이브러리만, stdio 줄 단위 JSON-RPC).

Codex·Antigravity가 여러 단계 작업의 진행도를 보고하면 VS Code 하단 '작업 현황' 탭이 읽는
현황 파일(~/.claude/work-board/sessions/<source>-<pid>-<task_id>.json, v2 형식)을 통째로 교체해 쓴다.
- 작업마다 task_id를 하나 만든다. 첫 호출 결과에 알려 주고, 같은 작업의 다음 호출은 그 task_id를 보낸다.
  그래서 한 프로그램(프로세스) 안에서 여러 대화가 동시에 보고해도 작업별 탭으로 나뉜다.
- 작업 중에는 15초마다 신호(beat)를 갱신해, 프로그램이 닫히면 탭이 '연결 끊김'으로 알아챈다.
- 20분(1,200초) 동안 보고가 없으면 끝내지 않고 quiet(보고 없음)로 표시한다.
- 표준 출력에는 JSON-RPC 응답만 쓴다. 로그는 쓰지 않는다.

실행: python -I work_board_mcp.py --source codex|antigravity
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sys
import threading
import time
from pathlib import Path

SESSIONS_DIR = Path.home() / ".claude" / "work-board" / "sessions"
BEAT_S = 15
QUIET_S = 20 * 60
MAX_TASKS = 20
MAX_LINE = 64 * 1024
WHO = {"codex": "codex", "antigravity": "gemini"}
PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")

TOOL = {
    "name": "progress",
    "description": (
        "VS Code 하단 '작업 현황' 탭에 이 작업의 진행도(%)를 표시한다. 3단계 이상 걸리는 작업을 시작할 때 "
        "task(작업 이름 한 줄), steps(사용자에게 의미 있는 주요 단계 3~8개), done=0으로 한 번 부른다. 결과에 나온 task_id를 "
        "이 작업의 다음 호출마다 함께 보내고, 단계를 끝낼 때마다 done(끝낸 단계 수)과 current(지금 하는 단계)를 갱신한다. "
        "모두 끝나면 done=단계 수로 부른다. 검토·하위 작업을 부르면 workers에 그 목록 전체를 보낸다. 짧은 답에는 부르지 않는다."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "done": {"type": "integer", "minimum": 0, "description": "끝낸 단계 수"},
            "task_id": {"type": "string", "description": "첫 호출 결과로 받은 이 작업의 번호. 새 작업을 시작할 때는 비움"},
            "steps": {"type": "array", "items": {"type": "string"}, "description": "계획 단계 이름. 처음 또는 계획이 바뀔 때만 보냄"},
            "current": {"type": "string", "description": "지금 하는 단계 한 줄"},
            "task": {"type": "string", "description": "작업 이름 한 줄(탭 이름). 새 작업을 시작할 때 보냄"},
            "workspace": {"type": "string", "description": "작업 중인 폴더의 절대 경로(탭이 지금 연 폴더의 작업을 먼저 보여 줌)"},
            "workers": {
                "type": "array",
                "description": "이번 작업에서 부른 검토·하위 작업 전체 목록",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string"},
                        "who": {"type": "string", "enum": ["claude", "codex", "gemini", ""]},
                        "status": {"type": "string", "enum": ["run", "done", "fail"]},
                    },
                    "required": ["label", "status"],
                },
            },
            "end": {"type": "string", "enum": ["done", "partial", "aborted"], "description": "작업을 이 상태로 끝냄(선택)"},
        },
        "required": ["done"],
        "additionalProperties": False,
    },
    "annotations": {"title": "진행도 갱신", "readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
}


def clean(v: object, n: int) -> str:
    s = re.sub(r"[\x00-\x1f\x7f]", " ", str(v if v is not None else ""))
    s = re.sub(r"\s+", " ", s).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def now_ms() -> int:
    return int(time.time() * 1000)


class Task:
    """작업 하나 = 현황 파일 하나(= 패널의 탭 하나)."""

    def __init__(self, source: str, tid: str, cwd: str) -> None:
        self.source = source
        self.id = tid
        self.path = SESSIONS_DIR / f"{source}-{os.getpid()}-{tid}.json"
        self.cwd = cwd
        self.last_text = ""
        self.restart(0)

    def restart(self, t: int) -> None:
        self.task = ""
        self.steps: list[str] = []
        self.done = 0
        self.current = ""
        self.state = "run"
        self.turn_start = t
        self.turn_end = 0
        self.last_call = t
        self.workers: dict[str, dict] = {}

    def snapshot(self, t: int) -> dict:
        n = len(self.steps)
        run = self.state == "run"
        marks = []
        for i, name in enumerate(self.steps):
            if i < self.done:
                m = "✓"
            elif i == self.done:
                m = "▶" if run else "■" if self.state in ("partial", "aborted") else "○"
            else:
                m = "○"
            marks.append({"mark": m, "name": name})
        return {
            "v": 2,
            "source": self.source,
            "who": WHO.get(self.source, ""),
            "task": self.task,
            "session": {"id": self.id, "cwd": self.cwd},
            "beat": t // (BEAT_S * 1000) if run else 0,
            "quiet": run and t - self.last_call > QUIET_S * 1000,
            "turnStart": self.turn_start,
            "turnEnd": self.turn_end,
            "state": self.state,
            "fails": sum(1 for w in self.workers.values() if w["status"] == "fail"),
            "pct": round(self.done / n * 100) if n else None,
            "done": self.done,
            "total": n,
            "stale": False,
            "current": self.current,
            "steps": marks,
            "tools": 0,
            "files": [],
            "workers": [
                {"icon": "", "label": w["label"], "who": w["who"], "kind": "review" if w["who"] else "agent", "status": w["status"],
                 "startedAt": w["startedAt"], "endedAt": w["endedAt"], "current": "", "toolCount": 0}
                for w in list(self.workers.values())[-8:]
            ],
            "recent": [],
            "brain": {"nodes": [], "edges": [], "broken": 0},
            "reportedAt": self.last_call,
            "updatedAt": t,
        }

    def write(self, t: int) -> None:
        snap = self.snapshot(t)
        text = json.dumps({k: v for k, v in snap.items() if k != "updatedAt"}, ensure_ascii=False, sort_keys=True)
        if text == self.last_text:
            return
        SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f"{self.path.name}.{secrets.token_hex(4)}.tmp")
        try:
            tmp.write_text(json.dumps(snap, ensure_ascii=False), encoding="utf-8")
            # 패널이 읽는 순간과 겹치면 Windows가 잠시 거절할 수 있어 짧게 다시 시도
            for i in range(5):
                try:
                    os.replace(tmp, self.path)
                    break
                except PermissionError:
                    if i == 4:
                        raise
                    time.sleep(0.02)
        finally:
            if tmp.exists():
                tmp.unlink()
        self.last_text = text


class Board:
    """한 프로세스가 맡은 작업들. task_id로 작업을 고르고, 비어 있으면 새 계획은 새 작업·갱신은 가장 최근 작업으로 본다."""

    def __init__(self, source: str) -> None:
        self.source = source
        self.tasks: dict[str, Task] = {}
        self.latest = ""
        self.lock = threading.Lock()
        self.cwd = os.getcwd().replace("\\", "/")

    def new_task(self) -> Task:
        tid = secrets.token_hex(3)
        while tid in self.tasks:
            tid = secrets.token_hex(3)
        # 오래된 끝난 작업부터 메모리에서 뺌(파일은 그대로 두어 패널이 하루 동안 보여 줌)
        while len(self.tasks) >= MAX_TASKS:
            old = next((k for k, v in self.tasks.items() if v.state != "run"), next(iter(self.tasks)))
            del self.tasks[old]
        task = Task(self.source, tid, self.cwd)
        self.tasks[tid] = task
        return task

    def apply(self, a: dict) -> str:
        with self.lock:
            t = now_ms()
            done = a.get("done")
            if not isinstance(done, int) or isinstance(done, bool) or done < 0:
                raise ValueError("done은 0 이상의 정수여야 합니다")
            raw_steps = a.get("steps") if isinstance(a.get("steps"), list) else []
            if len(raw_steps) > 12:
                raise ValueError("steps는 12개 이하로 보내세요(주요 단계 3~8개 권장)")
            steps = [clean(x, 60) for x in raw_steps if clean(x, 60)]
            given_tid = a.get("task_id")
            raw_tid = given_tid if isinstance(given_tid, str) else ""
            # task_id를 보냈으면(빈 문자열 제외) 원문 그대로 형식(소문자 16진수 1~16자)과 존재를 확인. 고쳐 쓰지 않음
            if given_tid is not None and given_tid != "" and (not re.fullmatch(r"[0-9a-f]{1,16}", raw_tid) or raw_tid not in self.tasks):
                raise ValueError("task_id를 찾을 수 없습니다. 새 작업이면 task_id 없이 steps와 done=0으로 시작하세요")
            running = [x for x in self.tasks.values() if x.state == "run"]
            if raw_tid:
                task = self.tasks[raw_tid]
                if steps and (done == 0 or task.state != "run"):
                    task.restart(t)
            elif steps and (done == 0 or not running):
                # 새 작업: done=0으로 시작하거나, 진행 중 작업이 없을 때 온 계획
                task = self.new_task()
                task.restart(t)
            elif not steps and len(running) == 1:
                # task_id 없는 갱신은 진행 중 작업이 하나뿐일 때만 그 작업으로 봄(끝난 작업은 되살리지 않음)
                task = running[0]
            elif running:
                raise ValueError("진행 중인 작업이 있습니다. 그 작업은 task_id를 함께 보내고, 새 작업은 done=0으로 시작하세요")
            else:
                raise ValueError("진행 중인 작업이 없습니다. 끝난 작업은 task_id를 함께 보내고, 새 작업은 steps와 done=0으로 시작하세요")
            if steps:
                task.steps = steps
            if not task.steps:
                raise ValueError("처음 부를 때는 steps(계획 단계 목록)를 함께 보내야 합니다")
            if a.get("task"):
                task.task = clean(a["task"], 40)
            if a.get("workspace"):
                task.cwd = clean(a["workspace"], 300).replace("\\", "/")
            task.done = min(done, len(task.steps))
            task.current = clean(a.get("current"), 80)
            for w in (a.get("workers") or [])[:8] if isinstance(a.get("workers"), list) else []:
                if not isinstance(w, dict) or not clean(w.get("label"), 60):
                    continue
                label = clean(w["label"], 60)
                st = w.get("status") if w.get("status") in ("run", "done", "fail") else "run"
                old = task.workers.get(label) or {"startedAt": t, "endedAt": 0}
                who = w.get("who") if w.get("who") in ("claude", "codex", "gemini") else ""
                task.workers[label] = {"label": label, "who": who, "status": st, "startedAt": old["startedAt"],
                                       "endedAt": 0 if st == "run" else (old["endedAt"] or t)}
            end = a.get("end")
            task.state = end if end in ("done", "partial", "aborted") else ("done" if task.done >= len(task.steps) else "run")
            task.turn_end = 0 if task.state == "run" else t
            if task.state != "run":
                task.current = ""
            task.last_call = t
            self.latest = task.id
            task.write(t)
            pct = round(task.done / len(task.steps) * 100)
            return f"진행도 {task.done}/{len(task.steps)}단계 ({pct}%) 표시함. task_id={task.id} (이 작업의 다음 호출에 함께 보냄)"

    def tick(self) -> None:
        """작업 중인 작업마다 신호를 갱신한다(20분 무보고면 quiet 표시)."""
        with self.lock:
            t = now_ms()
            for task in self.tasks.values():
                if task.state == "run":
                    task.write(t)


def handle(board: Board, msg: dict) -> dict | None:
    mid = msg.get("id")
    method = msg.get("method")
    if mid is None:  # 알림(notifications/*)에는 답하지 않음
        return None
    if method == "initialize":
        want = (msg.get("params") or {}).get("protocolVersion")
        return {"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": want if want in PROTOCOLS else PROTOCOLS[0],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "work-board", "version": "0.2.0"},
            "instructions": "3단계 이상 걸리는 작업은 progress 도구로 계획과 진행도를 보고한다.",
        }}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": mid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": [TOOL]}}
    if method == "tools/call":
        p = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if p.get("name") != "progress":
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "알 수 없는 도구"}}
        args = p.get("arguments") if isinstance(p.get("arguments"), dict) else {}
        try:
            text = board.apply(args)
            return {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": text}], "isError": False}}
        except (ValueError, OSError) as e:
            return {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": str(e)}], "isError": True}}
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "지원하지 않는 메서드"}}


def follow_models() -> None:
    """같은 폴더의 model_follow.py가 있으면 검사(켜져 있고 12시간 지났을 때만, 실패는 무시)."""
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("model_follow", Path(__file__).with_name("model_follow.py"))
        if spec and spec.loader and Path(spec.origin or "").is_file():
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            mod.run_due(Path.home())  # 작은 파일 두 개만 읽어 수 ms, 네트워크 없음
    except Exception:  # noqa: BLE001 - 부가 기능이라 MCP 동작에 영향 주지 않음
        pass


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True, choices=sorted(WHO))
    board = Board(ap.parse_args().source)
    stop = threading.Event()

    def beat() -> None:
        while not stop.wait(BEAT_S):
            try:
                board.tick()
            except OSError:
                pass

    threading.Thread(target=beat, daemon=True).start()
    follow_models()
    out = sys.stdout.buffer
    for raw in sys.stdin.buffer:
        line = raw.strip()
        if not line:
            continue
        if len(line) > MAX_LINE:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "요청이 너무 큽니다(64KB 초과)"}}
        else:
            try:
                msg = json.loads(line)
            except ValueError:
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON 해석 실패"}}
            else:
                reply = handle(board, msg) if isinstance(msg, dict) else {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "잘못된 요청"}}
        if reply is not None:
            out.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
            out.flush()
    stop.set()


if __name__ == "__main__":
    main()
