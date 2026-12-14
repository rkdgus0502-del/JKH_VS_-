import { atom, read, update } from 'claude-code'
import type { Register, RenderChildren } from 'claude-code'

import type { Brain, Item, Plan, Report, Stage } from '../types'

// 작업 현황 패널: 단계(실제 이벤트 기준), 도구·에이전트·공동 검토 실시간 진행,
// Claude가 쓴 중간 보고 모아보기, 메모리 노트 링크 그래프.
const PANE = 'work-board'
const TITLE = '작업 현황'
// 경로는 PC마다 다르므로 실행할 때 계산: 홈(USERPROFILE·HOME)과 Claude 설정 폴더(CLAUDE_CONFIG_DIR가 있으면 그것)
const SEP = String.fromCharCode(92)
let homeDir = ''
let configDir = ''
async function dirs($: any): Promise<{ home: string; config: string }> {
  if (!homeDir) {
    const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
    const cfg = (await $.env.get('CLAUDE_CONFIG_DIR')) || ''
    homeDir = home.split(SEP).join('/').replace(/[/]+$/, '')
    configDir = (cfg ? cfg.split(SEP).join('/').replace(/[/]+$/, '') : homeDir ? `${homeDir}/.claude` : '')
  }
  return { home: homeDir, config: configDir }
}
// 자동 메모리 폴더: <설정 폴더>/projects/<작업 폴더 경로의 영문·숫자 밖 글자를 -로>/memory (예: c:\My Work → c--My-Work)
async function memoryDir($: any): Promise<string> {
  const { config } = await dirs($)
  const cwd = sessionCwd || String((await $.session.root().catch(() => '')) || '')
  return config && cwd ? `${config}/projects/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/memory` : ''
}

const items = atom({ plugin: 'work-board', key: 'items' } as const, [] as Item[], { shape: 'items-1' })
const reports = atom({ plugin: 'work-board', key: 'reports' } as const, [] as Report[], { shape: 'reports-1' })
const stage = atom(
  { plugin: 'work-board', key: 'stage' } as const,
  { turnStart: 0, turnEnd: 0, s1: false, s2: false, s3: false, done: false, aborted: false } as Stage,
  { shape: 'stage-3' },
)
const brain = atom(
  { plugin: 'work-board', key: 'brain' } as const,
  { nodes: [], edges: [], broken: 0, active: [] } as Brain,
  { shape: 'brain-2' },
)
const plan = atom({ plugin: 'work-board', key: 'plan' } as const, null as Plan | null, { shape: 'plan-2' })
const now = atom({ plugin: 'work-board', key: 'now' } as const, 0)
const PROGRESS_TOOL = 'progress'
const expanded = atom({ plugin: 'work-board', key: 'expanded' } as const, false)

type Args = Record<string, unknown>
type Timer = { cancel: () => void }
let ticker: Timer | undefined
let seq = 0
let turnActive = false // 턴이 도는 동안은 경과 시간이 흐르도록 1초 시계 유지

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const base = (p: string): string => p.replace(/\\/g, '/').split('/').pop() ?? p
const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const mmss = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
const isMemoryPath = (p: string): boolean => p.replace(/\\/g, '/').toLowerCase().includes('/memory/') && p.endsWith('.md')

function describe(tool: string, a: Args): { kind: Item['kind']; icon: string; label: string; limitSec?: number } {
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = str(a.command)
    if (cmd.includes('team_review.py')) {
      const who = /--reviewer\s+(\w+)/.exec(cmd)?.[1] ?? '검토자'
      const model = /--gemini-model\s+(\w+)/.exec(cmd)?.[1]
      const effort = /--codex-effort\s+(\w+)/.exec(cmd)?.[1]
      const round = /_r(\d)_/i.exec(cmd)?.[1]
      const name = who === 'codex' ? 'Codex' : who === 'gemini' ? 'Gemini' : who
      const extra = [model, effort].filter(Boolean).join(' ')
      return {
        kind: 'review',
        icon: '🗣',
        label: `${name} 검토${round ? ` R${round}` : ''}${extra ? ` (${extra})` : ''}`,
        limitSec: model === 'carbon' || model === 'argon' ? 300 : 180,
      }
    }
    return { kind: 'tool', icon: '💻', label: cut(str(a.description) || cmd, 48) }
  }
  if (tool === 'Read') return { kind: 'tool', icon: '📖', label: `읽기 ${base(str(a.file_path))}` }
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit')
    return { kind: 'tool', icon: '✏️', label: `${tool === 'Write' ? '쓰기' : '수정'} ${base(str(a.file_path) || str(a.notebook_path))}` }
  if (tool === 'Grep' || tool === 'Glob') return { kind: 'tool', icon: '🔍', label: `찾기 ${cut(str(a.pattern), 40)}` }
  if (tool === 'AskUserQuestion') return { kind: 'tool', icon: '❓', label: '사용자에게 질문' }
  if (tool === 'Skill') return { kind: 'tool', icon: '🧩', label: `스킬 ${str(a.skill)}` }
  return { kind: 'tool', icon: '🔧', label: cut(tool.replace(/^mcp__/, ''), 48) }
}

async function loadBrain($: any): Promise<void> {
  try {
    const MEMORY_DIR = await memoryDir($)
    if (!MEMORY_DIR) return
    const entries = await $.fs.list(MEMORY_DIR)
    const files = entries.filter((f: { name: string; kind: string }) => f.kind === 'file' && f.name.endsWith('.md') && f.name !== 'MEMORY.md')
    const docs: { id: string; name: string; type: string; links: string[] }[] = []
    for (const f of files) {
      const text: string = await $.fs.read(`${MEMORY_DIR}/${f.name}`)
      // 노드 id는 파일 이름(확장자 제외): 이번 세션에 읽거나 고친 파일 표시와 맞추기 위함
      const id = f.name.replace(/\.md$/, '')
      const name = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? id
      const type = /^\s*type:\s*(\w+)/m.exec(text)?.[1] ?? 'other'
      const body = text.replace(/^---[\s\S]*?---/, '')
      const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map(m => (m[1] ?? '').trim())
      docs.push({ id, name, type, links })
    }
    const index = new Map<string, number>()
    docs.forEach((d, i) => { index.set(d.id, i); index.set(d.name, i) })
    const seen = new Set<string>()
    const edges: [number, number][] = []
    let broken = 0
    docs.forEach((d, i) => {
      for (const l of d.links) {
        const j = index.get(l)
        if (j === undefined) { broken++; continue }
        if (j === i) continue
        const k = i < j ? `${i}-${j}` : `${j}-${i}`
        if (!seen.has(k)) { seen.add(k); edges.push([i, j]) }
      }
    })
    const deg = docs.map(() => 0)
    for (const [i, j] of edges) { deg[i] = (deg[i] ?? 0) + 1; deg[j] = (deg[j] ?? 0) + 1 }
    await update($, brain, old => ({
      nodes: docs.map((d, i) => ({ id: d.id, type: d.type, deg: deg[i] ?? 0 })),
      edges,
      broken,
      active: old.active,
    }))
    void exportStatus($)
  } catch (error) {
    $.ui.log(`work-board: 메모리 폴더 읽기 실패: ${String(error)}`)
  }
}

const TYPE_COLOR: Record<string, string> = {
  feedback: '#e0a84f',
  project: '#6fb3a0',
  reference: '#7aa7e0',
  user: '#d4789c',
  other: '#9a9a9a',
}
const TYPE_NAME: Record<string, string> = { feedback: '피드백', project: '프로젝트', reference: '참고', user: '사용자', other: '기타' }

function brainSvg(b: Brain): string {
  const W = 300
  const H = 220
  const cx = W / 2
  const cy = H / 2
  const n = b.nodes.length
  const pos = (i: number): [string, string] => {
    const t = (2 * Math.PI * i) / Math.max(1, n) - Math.PI / 2
    const r = i % 2 === 0 ? 92 : 70
    return [(cx + r * Math.cos(t)).toFixed(1), (cy + r * Math.sin(t)).toFixed(1)]
  }
  const active = new Set(b.active)
  const lines = b.edges
    .map(([i, j]) => {
      const [x1, y1] = pos(i)
      const [x2, y2] = pos(j)
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#8c7ad6" stroke-opacity="0.45" stroke-width="1"/>`
    })
    .join('')
  const dots = b.nodes
    .map((node, i) => {
      const r = Math.min(9, 3 + node.deg * 0.8)
      const ring = active.has(node.id) ? ` stroke="#ffffff" stroke-width="2"` : ''
      const [x, y] = pos(i)
      return `<circle cx="${x}" cy="${y}" r="${r.toFixed(1)}" fill="${TYPE_COLOR[node.type] ?? '#9a9a9a'}"${ring}/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" rx="10" fill="#17151f"/>${lines}${dots}</svg>`
}

function syncTicker($: any, list: Item[]): void {
  const running = turnActive || list.some(i => i.status === 'run' || i.status === 'bg')
  if (running && ticker === undefined) {
    ticker = $.clock.every(1000, () => {
      void $.clock.now().then((t: number) => update($, now, () => t)).then(() => exportStatus($))
    })
  } else if (!running && ticker !== undefined) {
    ticker.cancel()
    ticker = undefined
  }
}

// VS Code 하단 패널 '작업 현황' 탭(로컬 확장 local.work-board-panel)이 읽는 현황 파일.
// 바뀔 때만 쓰고(작업 중 경과 시간 때문에 최대 1초에 1번), 임시 파일에 쓴 뒤 이름 바꾸기로 통째 교체.
// 담는 것: 계획·단계·경과·도구 수·수정 파일 이름·에이전트/검토 상태·노트 그래프 모양(노트 이름 제외)
// 세션마다 파일 하나(여러 Claude Code 창이 서로 덮어쓰지 않게). 경과 시간은 탭이 시작 시각으로 직접 셈,
// 작업 중에는 15초마다 신호(beat)를 바꿔 써서 탭이 연결 끊김을 알아챔
// 현황 파일 폴더: <홈>/.claude/work-board/sessions (VS Code 확장·Codex·Antigravity 보고 서버도 같은 곳을 읽고 씀)
let lastExport = ''
let lastWriteAt = 0
let lastState = ''
let sessionKey = ''
let sessionCwd = ''
// 탭 이름: 새 작업(진행 중인 계획이 없을 때)을 시작한 요청의 앞 40자. 이어서 하는 짧은 요청은 이름을 바꾸지 않음
let taskLabel = ''
let pendingLabel = ''
// 토큰·키 모양(sk-, gh*_, AIza, AKIA, Bearer, xox*-, 주소 속 사용자:비밀번호@)
const SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{8,}|Bearer\s+\S+|xox[abpr]-[A-Za-z0-9-]{8,}|[^\s/:@]+:[^\s/@]+@|[?&](?:api_?key|access_?token|token|key|secret|sig|password)=[^&\s]+|(?:authorization|cookie|password|passwd|secret|api_?key)\s*[:=]\s*\S+)/gi
async function exportStatus($: any): Promise<void> {
  try {
    const s: Stage = await read($, stage)
    const p: Plan | null = await read($, plan)
    const all: Item[] = await read($, items)
    const b: Brain = await read($, brain)
    const t = Math.max(await read($, now), s.turnStart)
    const list = s.turnStart ? thisTurn(all, s) : []
    const f = factsOf(list, p, s, t)
    const state = s.turnStart === 0 ? 'idle' : !s.done ? 'run' : s.aborted ? 'aborted' : f.total > 0 && !f.complete && !f.stale ? 'partial' : 'done'
    const active = new Set(b.active)
    if (!sessionKey) sessionKey = String(await $.session.id()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'session'
    const snap = {
      v: 2,
      source: 'claude-code',
      task: taskLabel,
      session: { id: sessionKey.slice(0, 8), full: sessionKey, cwd: sessionCwd.split(String.fromCharCode(92)).join('/') },
      beat: s.turnStart && !s.done ? Math.floor(t / 15000) : 0,
      turnStart: s.turnStart,
      turnEnd: s.done ? s.turnEnd : 0,
      state,
      fails: f.fails,
      pct: f.pct ?? null,
      done: f.done,
      total: f.total,
      stale: f.stale,
      current: s.done ? '' : p?.current ?? '',
      steps: stepMarks(p, s).map(m => ({ mark: m.mark, name: m.name })),
      tools: f.tools,
      files: f.files.slice(0, 8),
      workers: list.filter(i => i.kind !== 'tool').slice(-8).map(i => ({
        icon: i.icon,
        label: i.label,
        kind: i.kind,
        status: i.status,
        startedAt: i.startedAt,
        endedAt: i.endedAt ?? 0,
        current: i.current ?? '',
        toolCount: i.toolCount ?? 0,
      })),
      failures: list.filter(i => i.status === 'fail').slice(-6).map(i => ({ label: i.icon === '💻' && !i.label ? '명령 실행' : i.label, why: i.why ?? '', at: i.endedAt ?? i.startedAt })),
      recent: list.filter(i => i.kind === 'tool').slice(-6).map(i => ({ icon: i.icon, label: i.icon === '💻' ? '명령 실행' : i.label, status: i.status })),
      brain: {
        nodes: b.nodes.map(n => ({ type: n.type, deg: n.deg, active: active.has(n.id) })),
        edges: b.edges,
        broken: b.broken,
      },
    }
    const text = JSON.stringify(snap)
    if (text === lastExport) return
    if (t - lastWriteAt < 400 && state === lastState && state === 'run') return
    lastExport = text
    lastWriteAt = t
    lastState = state
    const body = JSON.stringify({ ...snap, updatedAt: t })
    const { home } = await dirs($)
    if (!home) return
    const file = `${home}/.claude/work-board/sessions/${sessionKey}.json`
    await $.fs.write(`${file}.tmp`, body)
    try {
      await $.fs.rename(`${file}.tmp`, file)
    } catch {
      await $.fs.write(file, body)
    }
  } catch (error) {
    $.ui.log(`work-board: 현황 파일 쓰기 실패: ${String(error)}`)
  }
}

async function patch($: any, fn: (list: Item[]) => Item[]): Promise<void> {
  // 지난 턴 기록도 남겨 둠: 대화 속 도구 행 아래 카드가 계속 그려지도록(이번 턴 집계는 startedAt으로 거름)
  await update($, items, list => fn(list).slice(-150))
  void exportStatus($)
  syncTicker($, await read($, items))
}

// 이번 턴 집계: 이번 턴에 시작했거나 아직 도는 것
const thisTurn = (list: Item[], s: Stage): Item[] =>
  list.filter(i => i.startedAt >= s.turnStart || i.status === 'run' || i.status === 'bg')
const markOf = (i: Item): string => (i.status === 'done' ? '✓' : i.status === 'fail' ? '✕' : i.status === 'bg' ? '◷' : '▶')
const stateText = (i: Item): string =>
  i.status === 'done' ? '완료' : i.status === 'fail' ? '실패' : i.status === 'bg' ? '백그라운드 실행 중' : '실행 중'
const STEP_NAMES = ['① 조사', '② 파일 수정', '③ 공동 검토'] as const

// 진행도 도구의 steps가 배열·JSON 문자열·줄바꿈 목록 어느 꼴로 와도 받음
const parseSteps = (v: unknown): string[] | undefined => {
  let x: unknown = v
  if (typeof x === 'string') {
    const raw = x.trim()
    if (!raw) return undefined
    try { x = JSON.parse(raw) } catch { x = raw.split(/\r?\n|,/) }
  }
  if (!Array.isArray(x)) return undefined
  const out = x.map(y => cut(String(y).trim().replace(/^(?:[-*•]|\d+[.)])\s+/, ''), 60)).filter(Boolean).slice(0, 20)
  return out.length ? out : undefined
}

type Facts = {
  total: number
  done: number
  pct?: number
  complete: boolean
  stale: boolean
  elapsedMs: number
  tools: number
  files: string[]
  reviews: Item[]
  agents: number
  running: Item[]
  fails: number
  last?: string
}

function factsOf(list: Item[], p: Plan | null, s: Stage, t: number): Facts {
  const total = p?.steps.length ?? 0
  const done = p?.done ?? 0
  const tools = list.filter(i => i.kind === 'tool')
  const lastTool = tools[tools.length - 1]
  return {
    total,
    done,
    pct: p && total ? Math.round((done / total) * 100) : undefined,
    complete: p !== null && done >= total,
    // 이번 요청에서 한 번도 갱신하지 않은 계획 = 이전 요청에서 이어진 계획
    stale: p !== null && p.at < s.turnStart,
    elapsedMs: (s.done && s.turnEnd ? s.turnEnd : t) - s.turnStart,
    tools: tools.length,
    files: [...new Set(tools.filter(i => i.icon === '✏️').map(i => i.label.replace(/^(쓰기|수정) /, '')))],
    reviews: list.filter(i => i.kind === 'review'),
    agents: list.filter(i => i.kind === 'agent').length,
    running: list.filter(i => i.kind !== 'tool' && (i.status === 'run' || i.status === 'bg')),
    fails: list.filter(i => i.status === 'fail').length,
    last: lastTool ? `${lastTool.icon} ${lastTool.label}` : undefined,
  }
}

// 진행 줄 머리말: 중단 / 이전 계획 그대로 / 일부 완료 / 끝남 / 계획 없음 / 진행 중 구분, 실패가 있으면 경고색
// 입력창 위 줄의 작은 선 아이콘(편집기는 Svg를 그림으로 그려 테마 색을 못 받으므로 밝은·어두운 배경 모두 대비 3:1 이상인 회색 고정)
const svgIcon = (body: string, color = '#7a7a7a') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body.replaceAll('#COL', color)}</svg>`
const ICON = {
  board: svgIcon('<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M5.2 10.5V8.2M8 10.5V5.5M10.8 10.5V7"/>'),
  clock: svgIcon('<circle cx="8" cy="8" r="6.2"/><path d="M8 4.6V8l2.4 1.5"/>'),
  agent: svgIcon('<rect x="3" y="5.5" width="10" height="7.5" rx="2"/><path d="M8 5.5V3.2M1.6 8.6v2.2M14.4 8.6v2.2"/><circle cx="8" cy="2.4" r=".7"/><circle cx="6.1" cy="9.2" r=".5" fill="#COL"/><circle cx="9.9" cy="9.2" r=".5" fill="#COL"/>'),
  fail: svgIcon('<circle cx="8" cy="8" r="6.2"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/>', '#e5534b'),
}

// 실패 이유: 결과 글의 처음 두 줄(빈 줄 제외)을 비밀값을 가리고 100자로 줄임
function whyOf(text: string): string {
  // 줄을 자르기 전에 비밀값을 먼저 가림(여러 줄에 걸친 값도 가려지게)
  const raw = String(text || '')
  // 긴 출력은 앞 1천 자(무엇을 하다가) + 뒤 3천 자(마지막 오류 줄)만 봄
  const lines = (raw.length > 4000 ? raw.slice(0, 1000) + String.fromCharCode(10) + raw.slice(-3000) : raw).replace(SECRET_RE, '***').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  // 첫 줄(무엇을 하다가) + 실제 오류가 적힌 마지막 줄(Error·Exception·fatal·failed·없음 등). 없으면 처음 두 줄
  const errAt = [...lines.keys()].reverse().find(k => k > 0 && /error|exception|fatal|fail|denied|not found|cannot|refused|오류|실패|없습니다|거부/i.test(lines[k]!))
  const pick = errAt !== undefined ? [lines[0]!, lines[errAt]!] : lines.slice(0, 2)
  const t = pick.join(' · ').replace(/\s+/g, ' ')
  return t.length > 120 ? t.slice(0, 119) + '…' : t
}

function bandHead(f: Facts, s: Stage): { label: string; value?: number; color: string } {
  const ratio = `계획 기준 ${f.pct}% (${f.done}/${f.total}단계)`
  const failNote = f.fails ? ` · 실패 ${f.fails}개` : ''
  if (s.done && s.aborted) return { label: `■ 중단됨${f.pct !== undefined ? ` · ${ratio}` : ''}`, value: (f.pct ?? 0) / 100, color: 'warning' }
  if (s.done && f.stale)
    return { label: `✓ 턴 끝남 · ${ratio.replace('계획 기준', '이전 요청 계획')} 그대로${failNote}`, value: (f.pct ?? 0) / 100, color: f.fails ? 'warning' : 'subtle' }
  if (s.done && f.pct !== undefined && !f.complete) return { label: `■ 일부 완료 · ${ratio}${failNote}`, value: f.pct / 100, color: 'warning' }
  if (s.done && f.pct !== undefined)
    return { label: `✓ 끝남 · 계획 기준 100% (${f.total}/${f.total}단계)${failNote}`, value: 1, color: 'success' }
  if (s.done) return { label: `✓ 턴 끝남 · 진행도 계획 없음${failNote}`, color: 'success' }
  if (f.pct !== undefined) return { label: `▶ ${f.stale ? ratio.replace('계획 기준', '이전 요청 계획') : ratio}`, value: f.pct / 100, color: 'claude' }
  return { label: '▶ 진행 중 · 단계 미정', color: 'claude' }
}

// 계획 단계마다 표시: ✓ 끝냄, ▶ 지금, ○ 남음, ■ 중단된 자리
function stepMarks(p: Plan | null, s: Stage): { mark: string; name: string; color: string }[] {
  if (!p) return []
  return p.steps.map((name, i) => {
    if (i < p.done) return { mark: '✓', name, color: 'success' }
    if (i === p.done && !s.done) return { mark: '▶', name, color: 'claude' }
    if (i === p.done && s.aborted) return { mark: '■', name, color: 'warning' }
    return { mark: '○', name, color: 'subtle' }
  })
}

function infoParts(f: Facts): { main: string; reviews?: string } {
  const files = f.files.length ? `✏️ 수정 파일 ${f.files.length}개: ${cut(f.files[0] ?? '', 24)}${f.files.length > 1 ? ' 등' : ''}` : undefined
  const main = [`⏱ ${mmss(f.elapsedMs)} (분:초)`, `🔧 도구 ${f.tools}회`, files, f.agents ? `🤖 에이전트 ${f.agents}개` : undefined].filter(Boolean).join(' · ')
  const reviews = f.reviews.length ? `🗣 검토: ${f.reviews.map(i => `${markOf(i)} ${i.label.replace(/ 검토/, '')}`).join(', ')}` : undefined
  return { main, reviews }
}


export const register: Register = on => {
  on('prompt.submit', async ($, e, next) => {
    const text = String((e as { text?: unknown }).text ?? '').replace(/\s+/g, ' ').trim()
    // 시스템 알림(isMeta·<태그>로 시작)은 작업 이름으로 쓰지 않음
    // 요청 앞 24자는 후보로만 두고, 새 계획이 시작될 때(진행도 도구에 task가 없으면) 탭 이름이 됨. 토큰 모양 글자는 가림
    if ((e as { isMeta?: unknown }).isMeta || text.startsWith('<')) return next(e)
    if ((e as { command?: unknown }).command || text.startsWith('/')) pendingLabel = '' // 명령으로 시작한 작업에는 이전 요청 이름을 붙이지 않음
    else if (text) {
      const masked = text.replace(SECRET_RE, '***')
      pendingLabel = masked.length > 24 ? masked.slice(0, 23) + '…' : masked
    }
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    // 작업 폴더·홈은 맨 먼저(아래 등록이 실패해도 메모리 그래프·현황 파일 경로는 정해지게)
    sessionCwd = String((e as { cwd?: unknown }).cwd ?? '')
    await dirs($).catch(() => undefined)
    await $.command.register({ name: 'board', description: '작업 현황 상세 패널 열기(평소엔 입력창 위 줄에 요약)' })
    await $.tool.register({
      name: PROGRESS_TOOL,
      description:
        '사용자 화면의 입력창 위 진행 줄에 전체 진행도(%)를 표시한다. 여러 단계 작업을 시작할 때 steps(계획 단계 이름 목록, 3~8개)와 done=0으로 한 번 부르고(task에 작업 이름 한 줄을 함께 보내면 하단 「작업 현황」 탭 이름이 됨), 단계를 끝낼 때마다 done(끝낸 단계 수)과 current(지금 하는 단계)를 갱신해 부른다. 한두 단계로 끝나는 짧은 답에는 부르지 않는다.',
      inputSchema: {
        type: 'object',
        properties: {
          steps: { type: 'array', items: { type: 'string' }, description: '전체 계획 단계 이름. 처음 또는 계획이 바뀔 때만 보냄' },
          done: { type: 'integer', minimum: 0, description: '끝낸 단계 수' },
          current: { type: 'string', description: '지금 하는 단계 한 줄' },
          task: { type: 'string', description: '작업 이름 한 줄(하단 작업 현황 탭 이름). 새 작업을 시작할 때 보냄' },
          reset: { type: 'boolean', description: 'true면 표시 중인 계획을 지움(이전 요청의 계획을 정리할 때)' },
        },
        required: ['done'],
        additionalProperties: false,
      },
      isDeferred: false,
      isReadOnly: true,
      isConcurrencySafe: true,
      title: '진행도 갱신',
    })
    void loadBrain($)
    return next(e)
  })

  on('tool.run', { tool: `mcp__work-board__${PROGRESS_TOOL}` }, async ($, e) => {
    const a = ((e as { input?: unknown }).input ?? e) as { steps?: unknown; done?: unknown; current?: unknown; reset?: unknown; task?: unknown }
    const t = await $.clock.now()
    if (a.reset === true) {
      await update($, plan, () => null)
      void exportStatus($)
      return { result: '진행도 계획을 지움' }
    }
    const old = await read($, plan)
    const steps = parseSteps(a.steps) ?? old?.steps ?? []
    if (steps.length === 0) return { deny: '처음 부를 때는 steps(계획 단계 목록)를 함께 보내야 합니다.' }
    const done = Math.max(0, Math.min(steps.length, Math.floor(Number(a.done) || 0)))
    // 모델이 준 작업 이름을 우선(요청 앞부분 대신 짧은 라벨이 탭 이름이 됨)
    const label = str(a.task).replace(SECRET_RE, '***').replace(/\s+/g, ' ').trim()
    // 새 계획: 이전 계획이 없거나 끝났거나 done=0으로 다시 시작. 단계 목록만 바뀐 경우는 새 요청(후보)이 있을 때만 새 작업으로 봄
    const given = parseSteps(a.steps)
    const isNew = old === null || old.done >= old.steps.length || (given != null && done === 0)
    const reworded = given != null && old !== null && JSON.stringify(given) !== JSON.stringify(old.steps)
    if (label) taskLabel = label.length > 40 ? label.slice(0, 39) + '…' : label
    else if (pendingLabel && (isNew || reworded)) taskLabel = pendingLabel
    else if (isNew) taskLabel = '' // 후보가 없는 새 계획은 이름을 비워 폴더 이름으로 보이게
    if (label || (pendingLabel && (isNew || reworded))) pendingLabel = ''
    // 단계 수가 바뀌면 분모가 바뀐 것: 화면에 '계획 갱신됨'으로 알림
    const changed = old !== null && (old.changed || old.steps.join('|') !== steps.join('|'))
    const fresh: Plan = { steps, done, current: cut(str(a.current), 80), source: 'progress', at: t, changed }
    await update($, plan, () => fresh)
    // 진행도 호출 시각을 현재 시각으로 올려 바로 쓰게 함(0.4초 간격 제한에 걸려 다음 초까지 밀리지 않게)
    await update($, now, n => Math.max(n, t))
    void exportStatus($)
    const pct = Math.round((done / steps.length) * 100)
    return { result: `진행도 ${done}/${steps.length}단계 (${pct}%) 표시함` }
  })

  on('command.run', { command: 'board' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: TITLE, columns: 64 })
    return { text: opened.isPlaced ? '작업 현황 패널을 열었습니다.' : `패널을 열지 못했습니다: ${opened.reason}` }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const t = await $.clock.now()
      await update($, stage, () => ({ turnStart: t, turnEnd: 0, s1: true, s2: false, s3: false, done: false, aborted: false }))
      await update($, now, () => t)
      turnActive = true
      void exportStatus($)
      syncTicker($, await read($, items))
      // 끝난 계획만 비움: "계속 진행해" 같은 짧은 후속 요청에는 진행 중인 계획을 이어서 보여 줌
      await update($, plan, p => (p && p.done < p.steps.length ? p : null))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId === undefined) {
      const t = await $.clock.now()
      await update($, stage, s => ({ ...s, done: true, turnEnd: t, aborted: Boolean((e as { isAborted?: boolean }).isAborted) }))
      turnActive = false
      void exportStatus($)
      syncTicker($, await read($, items))
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const a = e as unknown as Args
    const tool = String(e.tool)
    if (tool === 'Agent' || tool === 'Task' || tool.endsWith(`__${PROGRESS_TOOL}`)) return next(e)
    if (tool === 'TodoWrite' && e.agentId === undefined) {
      // 할 일 목록도 진행도로 씀(완료 개수 / 전체 개수). progress 도구로 등록한 계획이 있으면 그쪽이 우선
      try {
        const todos = (Array.isArray(a.todos) ? a.todos : []) as { content?: string; status?: string; activeForm?: string }[]
        const old = await read($, plan)
        if (todos.length > 0 && (old === null || old.source === 'todo')) {
          const t = await $.clock.now()
          const cur = todos.find(x => x.status === 'in_progress')
          await update($, plan, () => ({
            steps: todos.map(x => cut(str(x.content), 60)),
            done: todos.filter(x => x.status === 'completed').length,
            current: cut(str(cur?.activeForm ?? cur?.content), 80),
            source: 'todo' as const,
            at: t,
            changed: old !== null && (old.changed || old.steps.join('|') !== todos.map(x => cut(str(x.content), 60)).join('|')),
          }))
        }
      } catch (error) {
        $.ui.log(`work-board: ${String(error)}`)
      }
    }

    // 패널 기록 오류는 여기서 격리: 도구의 결과·예외는 next(e) 그대로 통과
    const d = describe(tool, a)
    if (e.agentId !== undefined) {
      // 하위 에이전트 안의 도구 호출: 그 에이전트 행의 '지금 하는 일'과 관찰된 호출 수만 갱신
      try {
        await patch($, list =>
          list.map(i => (i.agentId === e.agentId ? { ...i, current: `${d.icon} ${d.label}`, toolCount: (i.toolCount ?? 0) + 1 } : i)),
        )
      } catch (error) {
        $.ui.log(`work-board: ${String(error)}`)
      }
      return next(e)
    }

    const path = str(a.file_path)
    const id = e.tool_use_id ?? `t${++seq}`
    const isBg = a.run_in_background === true
    try {
      if (path && isMemoryPath(path)) {
        await update($, brain, b => ({ ...b, active: [...new Set([...b.active, base(path).replace(/\.md$/, '')])] }))
      }
      const t = await $.clock.now()
      await patch($, list => [...list, { id, kind: d.kind, icon: d.icon, label: d.label, startedAt: t, status: 'run', limitSec: d.limitSec }])
      if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') await update($, stage, s => ({ ...s, s2: true }))
      if (d.kind === 'review') await update($, stage, s => ({ ...s, s3: true }))
    } catch (error) {
      $.ui.log(`work-board: ${String(error)}`)
    }

    const ran = await next(e)
    try {
      const end = await $.clock.now()
      const denied = 'deny' in ran && typeof ran.deny === 'string' ? ran.deny : ''
      const failed = denied ? true : Boolean((ran as { isError?: boolean }).isError)
      const why = failed ? whyOf(denied ? `거부됨: ${denied}` : String((ran as { text?: string }).text ?? '')) : undefined
      const bgId = isBg ? /background with ID:\s*(\w+)/.exec(String((ran as { text?: string }).text ?? ''))?.[1] : undefined
      await patch($, list =>
        list.map(i => {
          if (i.id !== id) return i
          if (bgId && !failed) return { ...i, status: 'bg', bgId }
          return { ...i, status: failed ? 'fail' : 'done', endedAt: end, why }
        }),
      )
      if (path && isMemoryPath(path) && tool !== 'Read') void loadBrain($)
    } catch (error) {
      $.ui.log(`work-board: ${String(error)}`)
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const t = await $.clock.now()
    // 대화 속 Agent 행(tool_use_id)과 같은 id로 기록해 그 행 아래 진행 카드를 붙임
    const id = e.tool_use_id || `a${++seq}`
    await patch($, list => [
      ...list,
      { id, kind: 'agent', icon: '🤖', label: cut(`${e.subagentType}: ${e.description}`, 48), startedAt: t, status: 'run', toolCount: 0 },
    ])
    const spawned = await next(e)
    if ('agentId' in spawned && spawned.agentId) {
      const agentId = spawned.agentId
      await patch($, list => list.map(i => (i.id === id ? { ...i, agentId } : i)))
    } else {
      await patch($, list => list.map(i => (i.id === id ? { ...i, status: 'fail', endedAt: t, why: '에이전트를 시작하지 못함' } : i)))
    }
    return spawned
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    const t = await $.clock.now()
    await patch($, list =>
      list.map(i =>
        i.agentId === e.agentId
          ? { ...i, status: e.status === 'completed' ? 'done' : 'fail', endedAt: t, current: undefined, why: e.status === 'completed' ? undefined : `${e.status === 'stopped' ? '중지됨' : '실패'}: ${whyOf(e.text)}` }
          : i,
      ),
    )
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    const msg = e.message
    if (e.agentId === undefined && e.door === 'response' && msg.type === 'assistant') {
      const text = (msg.content as { type: string; text?: string }[])
        .filter(b => b.type === 'text' && b.text)
        .map(b => (b.text ?? '').trim())
        .join('\n')
        .trim()
      if (text) {
        const t = await $.clock.now()
        await update($, reports, list => [...list, { at: t, text: cut(text, 4000) }].slice(-20))
      }
    } else {
      // 백그라운드 작업 완료 알림: <task-id>ID</task-id> ... <status>completed</status>
      const list = await read($, items)
      const waiting = list.filter(i => i.status === 'bg' && i.bgId)
      if (waiting.length > 0) {
        const raw = JSON.stringify(msg.content)
        for (const w of waiting) {
          if (!raw.includes(`<task-id>${w.bgId}</task-id>`)) continue
          const st = /<status>(\w+)<\/status>/.exec(raw.slice(raw.indexOf(`<task-id>${w.bgId}`)))?.[1]
          if (!st) continue
          const t = await $.clock.now()
          await patch($, l => l.map(i => (i.id === w.id ? { ...i, status: st === 'completed' ? 'done' : 'fail', endedAt: t, why: st === 'completed' ? undefined : `백그라운드 작업 ${st}` } : i)))
        }
      }
    }
    return stored
  }).catch(($, e, next) => next(e))

  // 입력창 위 현황: 세로 공간을 아끼려고 항상 한 줄(상태 · 작은 진행 막대 % · 지금 · 경과 · 에이전트 · 실패).
  // 자세한 카드(단계·에이전트·세컨드브레인)는 VS Code 하단 패널 '작업 현황' 탭(로컬 확장)이 status.json을 읽어 그림
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.view?.agentId) return next(e)
    const el = $.ui.resolve(e)
    const { Box, Text } = el
    const Svg = e.surface !== 'terminal' && 'Svg' in el ? el.Svg : undefined
    // 아이콘: 편집기·데스크톱은 작은 선 아이콘(Svg), 터미널은 글자로 대신
    const ico = (src: string, alt: string, fb: string, fbColor?: string) =>
      Svg ? (
        <Box flexShrink={0} marginRight={0.4}>
          <Svg source={src} alt={alt} width={11} height={11} />
        </Box>
      ) : fb ? (
        <Text size="caption" color={fbColor} dimColor={!fbColor}>{`${fb} `}</Text>
      ) : null
    const seg = (key: string, icon: RenderChildren, body: RenderChildren, grow = false) => (
      <Box key={key} flexDirection="row" alignItems="center" flexShrink={grow ? 1 : 0} flexGrow={grow ? 1 : 0} minWidth={grow ? 0 : undefined} marginRight={grow ? 0 : 1.2}>
        {icon}
        {body}
      </Box>
    )
    const s = await read($, stage)
    if (s.turnStart === 0) {
      return (
        <Box flexDirection="row" alignItems="center" paddingX={1}>
          {ico(ICON.board, '작업 현황', '')}
          <Text size="caption" dimColor wrap="truncate-end">작업 현황 · 대기 중 · 자세한 카드는 아래 패널 '작업 현황' 탭</Text>
        </Box>
      )
    }
    const p = await read($, plan)
    const t = Math.max(await read($, now), s.turnStart)
    const turnItems = thisTurn(await read($, items), s)
    const f = factsOf(turnItems, p, s, t)
    const hd = bandHead(f, s)
    const status = s.done
      ? s.aborted ? '■ 직전 작업 중단됨' : f.total > 0 && !f.complete && !f.stale ? '■ 직전 작업 일부 완료' : '✓ 직전 작업 끝남'
      : '▶ 작업 중'
    const pctText = f.pct !== undefined ? `${f.stale ? '이전 계획 ' : ''}${f.pct}% (${f.done}/${f.total}단계)` : s.done ? '계획 없이 끝남' : '단계 미정'
    const workers = turnItems.filter(i => i.kind !== 'tool')
    const wDone = workers.filter(i => i.status === 'done' || i.status === 'fail').length
    const w = Math.round(Math.min(1, Math.max(0, hd.value ?? 0)) * 100)
    const barH = Svg ? 0.25 : 1 // 터미널은 글자 칸 단위라 한 칸 높이 막대
    return (
      <Box flexDirection="row" alignItems="center" paddingX={1}>
        {seg('st', null, <Text size="caption" color={hd.color}>{status}</Text>)}
        {seg(
          'pc',
          f.pct !== undefined ? (
            <Box width={8} flexShrink={0} height={barH} marginRight={0.6} backgroundColor="userMessageBackground">
              <Box width={`${w}%`} height={barH} backgroundColor={hd.color} />
            </Box>
          ) : null,
          <Text size="caption" color={hd.color}>{pctText}</Text>,
        )}
        {f.fails ? seg('fl', ico(ICON.fail, '실패', '✕', 'error'), <Text size="caption" color="error">{`실패 ${f.fails}개`}</Text>) : null}
        {seg('tm', ico(ICON.clock, '경과 시간', '경과'), <Text size="caption" dimColor>{`${mmss(f.elapsedMs)} (분:초)`}</Text>)}
        {workers.length ? seg('ag', ico(ICON.agent, '에이전트·공동 검토', '에이전트'), <Text size="caption" dimColor>{`완료 ${wDone}/${workers.length}개`}</Text>) : null}
        {!s.done && p?.current ? seg('cu', null, <Text size="caption" dimColor wrap="truncate-end">{`지금: ${p.current}`}</Text>, true) : null}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // 대화 속 에이전트·Codex/Gemini 검토 행: 도는 동안은 테두리 카드, 끝나면 한 줄로 줄임(일반 도구 행은 그대로)
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const it = (await read($, items)).find(i => i.id === e.props.tool_use_id)
    if (!it || it.kind === 'tool') return next(e)
    const { Box, Text, Progress } = $.ui.resolve(e)
    const row = await next(e)
    const t = Math.max(await read($, now), it.startedAt)
    const took = `${mmss((it.endedAt ?? t) - it.startedAt)} (분:초)`
    // 사용자가 Esc로 끊은 호출은 '중단됨'(실패와 구분), 끝난 호출은 경과 시간이 멈춤(endedAt)
    const stopped = e.props.isInterrupted
    const finished = stopped || it.status === 'done' || it.status === 'fail'
    if (finished) {
      const head = stopped ? '■' : markOf(it)
      const state = stopped ? '중단됨' : stateText(it)
      return (
        <Box flexDirection="column">
          {row}
          <Box marginLeft={2}>
            <Text size="caption" color={stopped ? 'warning' : it.status === 'fail' ? 'error' : 'success'}>
              {`${head} ${it.icon} ${it.label} · ${state} ${took}${it.kind === 'agent' ? ` · 도구 ${it.toolCount ?? 0}회` : ''}`}
            </Text>
          </Box>
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="column" borderStyle="round" borderColor="claude" paddingX={1} marginLeft={2}>
          <Progress
            label={`${markOf(it)} ${it.icon} ${it.label}`}
            valueText={`${stateText(it)} ${took}${it.limitSec ? ` · 제한 ${mmss(it.limitSec * 1000)}` : ''}`}
          />
          {it.kind === 'agent' ? (
            <Text size="caption" dimColor>
              관찰된 도구 호출 {it.toolCount ?? 0}회{it.current ? ` · 지금: ${it.current}` : ''}
            </Text>
          ) : null}
        </Box>
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Progress, Button } = $.ui.resolve(e)
    // 터미널 표면에는 Svg가 없음: VS Code·데스크톱에서만 그래프를 그림
    const Svg = e.surface !== 'terminal' ? $.ui.resolve(e).Svg : undefined
    const s = await read($, stage)
    const list = thisTurn(await read($, items), s)
    const reps = await read($, reports)
    const b = await read($, brain)
    const open = await read($, expanded)
    const t = Math.max(await read($, now), s.turnStart)
    // 패널 폭(글자 칸 수)에 따라 배치: 104칸 이상 2열, 76칸 미만 단계·숫자 칸 2×2, 44칸 미만 단계 한 줄 요약
    const cols = e.props.bodyColumns ?? 60
    const wide = cols >= 104
    const half = cols < 76
    const tiny = cols < 44
    const tileW = half ? '40%' : undefined // 40%+flexGrow: 한 줄에 2칸, 간격 포함해도 3칸은 안 들어감

    const current = s.done ? 4 : s.s3 ? 3 : s.s2 ? 2 : s.s1 ? 1 : 0
    const doneCount = list.filter(i => i.status === 'done').length
    const failCount = list.filter(i => i.status === 'fail').length
    const runCount = list.length - doneCount - failCount
    const big = list.filter(i => i.kind !== 'tool')
    const tools = list.filter(i => i.kind === 'tool')
    const toolShown = tools.slice(-8)
    const typeCount = new Map<string, number>()
    for (const node of b.nodes) typeCount.set(node.type, (typeCount.get(node.type) ?? 0) + 1)
    const turnMs = s.turnStart === 0 ? 0 : (s.done && s.turnEnd ? s.turnEnd : t) - s.turnStart

    const mark = (i: Item) => (i.status === 'done' ? '✓' : i.status === 'fail' ? '✕' : i.status === 'bg' ? '◷' : '▶')
    const stateOf = (i: Item) => (i.status === 'done' ? '완료' : i.status === 'fail' ? '실패' : i.status === 'bg' ? '백그라운드 실행 중' : '실행 중')
    const colorOf = (i: Item) => (i.status === 'fail' ? 'error' : i.status === 'done' ? 'success' : 'claude')
    const bar = (i: Item) => (
      <Progress
        label={`${mark(i)} ${i.icon} ${i.label}`}
        value={i.status === 'done' ? 1 : i.status === 'fail' ? 0 : undefined}
        valueText={`${stateOf(i)} ${mmss((i.endedAt ?? t) - i.startedAt)}${i.limitSec ? ` (제한 ${mmss(i.limitSec * 1000)})` : ''}`}
        color={i.status === 'fail' ? 'error' : i.status === 'done' ? 'success' : undefined}
      />
    )

    // 단계 칸: ○ 대기 = 턴 진행 중 아직 안 온 단계, — 건너뜀 = 턴이 끝났는데 일어나지 않은 단계
    const stepState = (reached: boolean, cur: boolean, skippable: boolean) =>
      reached ? (cur ? '▶ 진행 중' : skippable ? '✓ 거침' : s.aborted ? '■ 중단됨' : '✓ 끝남') : s.done && skippable ? '— 건너뜀' : '○ 대기'
    const steps: [boolean, boolean, string, boolean][] = [
      [s.s1, current === 1, '① 조사', true],
      [s.s2, current === 2, '② 파일 수정', true],
      [s.s3, current === 3, '③ 공동 검토', true],
      [s.done, false, '④ 완료', false],
    ]
    const stepCell = (reached: boolean, cur: boolean, label: string, skippable = true) => {
      const state = stepState(reached, cur, skippable)
      return (
        <Box key={label} flexGrow={1} width={tileW} flexDirection="column" alignItems="center" borderStyle="round" borderColor={cur ? 'claude' : reached ? (!skippable && s.aborted ? 'warning' : 'success') : 'subtle'} paddingX={1}>
          <Text bold={cur || reached} dimColor={!reached}>{label}</Text>
          <Text size="caption" dimColor={!cur}>{state}</Text>
        </Box>
      )
    }
    // 숫자 칸: 제목·큰 숫자·단위
    const kpi = (title: string, value: string, unit: string, color: string) => (
      <Box key={title} flexGrow={1} width={tileW} flexDirection="column" alignItems="center" borderStyle="round" borderColor={color} paddingX={1}>
        <Text size="caption" dimColor>{title}</Text>
        <Text bold size="heading" color={color === 'subtle' ? undefined : color}>{value}</Text>
        <Text size="caption" dimColor>{unit}</Text>
      </Box>
    )
    const card = (title: string, body: RenderChildren, color = 'subtle', width?: string) => (
      <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} gap="xs" width={width} flexGrow={width ? undefined : 1}>
        <Text bold>{title}</Text>
        {body}
      </Box>
    )

    const agentsCard = card(
      `🤖 에이전트·공동 검토 (${big.length}개)`,
      big.length === 0 ? (
        <Text dimColor>이번 턴에 돌린 에이전트·검토 없음</Text>
      ) : (
        <Box flexDirection="column" gap="xs">
          {big.slice(-6).map(i => (
            <Box key={i.id} flexDirection="column" borderStyle="round" borderColor={colorOf(i)} paddingX={1}>
              {bar(i)}
              {i.kind === 'agent' && (
                <Text size="caption" dimColor>
                  관찰된 도구 호출 {i.toolCount ?? 0}회{i.current ? ` · 지금: ${i.current}` : ''}
                </Text>
              )}
            </Box>
          ))}
        </Box>
      ),
      big.some(i => i.status === 'run' || i.status === 'bg') ? 'claude' : 'subtle',
      undefined,
    )

    const brainCard = card(
      `🧠 세컨드브레인: 노트 ${b.nodes.length}개 · 링크 ${b.edges.length}개`,
      <Box flexDirection="column" gap="xs">
        {b.nodes.length > 0 && Svg ? (
          <Svg source={brainSvg(b)} alt={`메모리 노트 ${b.nodes.length}개와 [[링크]] ${b.edges.length}개 그래프`} width={wide ? 240 : 300} height={wide ? 176 : 220} />
        ) : (
          <Text dimColor>메모리 폴더를 읽는 중이거나 노트 없음</Text>
        )}
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {[...typeCount].map(([k, v]) => (
            <Box key={k}>
              <Text size="caption">
                <Text color={TYPE_COLOR[k] ?? '#9a9a9a'}>● </Text>
                {TYPE_NAME[k] ?? k} {v}개
              </Text>
            </Box>
          ))}
        </Box>
        <Text size="caption" dimColor>
          파일 안 [[링크]] 기준 · 점 크기 = 연결 수 · 흰 테두리 = 이번 세션에 읽거나 고친 노트{b.broken ? ` · 대상 없는 링크 ${b.broken}개` : ''}
        </Text>
      </Box>,
      'subtle',
      wide ? '42%' : undefined,
    )

    const toolsCard = card(
          `🔧 도구 호출 (이번 턴 ${tools.length}회)`,
          tools.length === 0 ? (
            <Text dimColor>이번 턴에 실행한 도구 없음</Text>
          ) : (
            <Box flexDirection="column">
              {toolShown.map(i => (
                <Box key={i.id} flexDirection="column">{bar(i)}</Box>
              ))}
              {tools.length > toolShown.length && <Text size="caption" dimColor>이전 {tools.length - toolShown.length}회 생략</Text>}
              {big.some(i => i.kind === 'agent') && <Text size="caption" dimColor>에이전트 안 도구 호출은 🤖 에이전트 칸에 따로 셈</Text>}
            </Box>
          ),
        )
    const reportsCard = card(
          `💬 Claude 중간 보고 (최근 ${Math.min(6, reps.length)}개 / 세션 누적 ${reps.length}개)`,
          <Box flexDirection="column" gap="xs">
            {reps.length === 0 && <Text dimColor>아직 보고 없음</Text>}
            {reps.slice(-6).map((r, k, arr) => {
              const latest = k === arr.length - 1
              const when = s.turnStart && r.at >= s.turnStart ? `이번 턴 +${mmss(r.at - s.turnStart)}` : '이전 턴'
              return (
                <Box key={`r${r.at}`} flexDirection="column" borderStyle={latest ? 'round' : undefined} borderColor={latest ? 'claude' : undefined} paddingX={latest ? 1 : 0}>
                  <Text size="caption" dimColor>{latest ? `${when} · 최신` : when}</Text>
                  {latest || open ? <Text>{r.text}</Text> : <Text maxLines={3}>{r.text}</Text>}
                </Box>
              )
            })}
            {reps.length > 1 && (
              <Button key="toggle-reports" onPress={() => update($, expanded, v => !v)}>
                {open ? '이전 보고 접기' : '이전 보고 전체 펼치기'}
              </Button>
            )}
          </Box>,
          reps.length ? 'claude' : 'subtle',
        )

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Box flexDirection="column">
            <Text bold size="heading">📋 작업 현황</Text>
            <Text size="caption" dimColor>자리: {e.props.placement === 'dock' ? '대화 옆 칸' : e.props.placement === 'inline' ? '입력창 위' : e.props.placement === 'full' ? '창 전체' : e.props.placement} · 폭 {cols}칸</Text>
          </Box>
          <Text color={s.done ? (s.aborted ? 'warning' : 'success') : s.turnStart ? 'claude' : undefined} dimColor={!s.turnStart}>
            {s.turnStart === 0 ? '대기 중' : s.done ? (s.aborted ? '■ 턴 중단됨' : '✓ 턴 끝남') : '▶ 작업 중'}
          </Text>
        </Box>

        {tiny ? (
          <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1}>
            {steps.map(([r, c, l, k]) => (
              <Box key={l}><Text bold={c} dimColor={!r}>{l} {stepState(r, c, k)}</Text></Box>
            ))}
          </Box>
        ) : (
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {steps.map(([r, c, l, k]) => stepCell(r, c, l, k))}
          </Box>
        )}

        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {kpi('완료', `${doneCount}/${list.length}`, '개 (도구·에이전트·검토)', 'success')}
          {kpi('실행 중', `${runCount}`, '개', runCount ? 'claude' : 'subtle')}
          {kpi('실패', `${failCount}`, '개', failCount ? 'error' : 'subtle')}
          {kpi('턴 경과', s.turnStart === 0 ? '-' : mmss(turnMs), '분:초', 'subtle')}
        </Box>

        {wide ? (
          <Box flexDirection="row" gap={1} alignItems="flex-start">
            <Box flexDirection="column" gap={1} width="58%">
              {big.length > 0 && agentsCard}
              {reportsCard}
            </Box>
            {brainCard}
          </Box>
        ) : (
          <Box flexDirection="column" gap={1}>
            {big.length > 0 && agentsCard}
            {reportsCard}
          </Box>
        )}

        {toolsCard}

        {!wide && brainCard}
      </Box>
    )
  })
}
