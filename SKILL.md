---
name: work-board
description: 여러 단계 작업(3단계 이상)의 계획과 진행도(%)를 VS Code 하단 '작업 현황' 탭에 표시한다. Codex·Antigravity는 work-board MCP 서버의 progress 도구, VS Code 채팅은 workBoard_progress 도구, Claude Code는 mcp__work-board__progress 도구로 보고한다. 동시에 하는 작업은 탭으로 나뉘어 보인다.
---

# work-board: 작업 현황 보고

## 언제 쓰나
- 3단계 이상 걸리는 작업을 시작할 때 한 번, 주요 단계를 끝낼 때마다 한 번, 모두 끝났을 때 한 번 부른다.
- 한두 단계로 끝나는 짧은 답, 단순 질문에는 부르지 않는다.

## 부르는 법(세 프로그램 공통 인자)
| 인자 | 뜻 |
|---|---|
| `task` | 작업 이름 한 줄(탭 이름, 40자 이내). 새 작업을 시작할 때 보냄 |
| `task_id` | 첫 호출 결과로 받은 작업 번호. 같은 작업의 다음 호출마다 함께 보냄(동시에 하는 다른 대화와 탭이 섞이지 않음). Claude Code는 세션마다 하나라 쓰지 않음 |
| `steps` | 사용자에게 의미 있는 주요 단계 3~8개. 처음 또는 계획이 바뀔 때만 보냄 |
| `done` | 끝낸 단계 수(필수, 0 이상 정수). 모두 끝나면 단계 수와 같게 |
| `current` | 지금 하는 단계 한 줄 |
| `workers` | (Codex·Antigravity) 부른 검토·하위 작업 전체 목록 `[{label, who: codex|gemini|claude, status: run|done|fail}]` |
| `workspace` | (Codex·Antigravity) 작업 폴더 절대 경로. 탭이 지금 연 폴더의 작업을 먼저 보여 줌 |
| `end` | `done`·`partial`·`aborted`로 작업을 끝냄(선택) |

예: 시작 `{"task":"보고서 표 정리","steps":["자료 확인","표 수정","검산","정리"],"done":0,"current":"자료 확인"}` → 결과 `… task_id=3fa9c1` → 단계마다 `{"task_id":"3fa9c1","done":1,"current":"표 수정"}` → 끝 `{"task_id":"3fa9c1","done":4}`

## 프로그램별 도구 이름
- Codex: MCP 서버 `work-board`의 `progress` (`~/.codex/config.toml`의 `[mcp_servers.work-board]`)
- Antigravity: MCP 서버 `work-board`의 `progress` (`~/.gemini/config/mcp_config.json`)
- VS Code 채팅(에이전트 모드): `workBoard_progress` (`#workBoardProgress`로도 부를 수 있음, 확장 local.work-board-panel)
- Claude Code: `mcp__work-board__progress` (Claude Code 모드 work-board)

## 표시 규칙
- 작업마다 현황 파일 하나: `~/.claude/work-board/sessions/<출처>-<프로세스 번호>-<task_id>.json`(Claude Code는 `<세션 id>.json`, v2 형식, 고유 임시 파일에 쓴 뒤 통째 교체).
- 작업 중에는 15초마다 신호를 갱신한다. 45초 넘게 신호가 없으면 탭이 '연결 끊김'으로 표시한다.
- 20분(1,200초) 동안 보고가 없으면 끝내지 않고 '◷ 보고 없음(20분 넘게)'으로 표시한다.
- 하단 패널 '작업 현황' 탭: 작업이 2개 이상이면 위에 작업별 탭이 생기고 '자동'은 지금 연 폴더의 가장 최근 작업을 따라간다.

자세한 설치 상태·실행법·제약은 SOURCE.md.
