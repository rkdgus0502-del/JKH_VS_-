export type Item = {
  id: string
  kind: 'tool' | 'agent' | 'review'
  icon: string
  label: string
  startedAt: number
  endedAt?: number
  status: 'run' | 'bg' | 'done' | 'fail'
  limitSec?: number
  bgId?: string
  agentId?: string
  current?: string
  toolCount?: number
  why?: string
}
export type Report = { at: number; text: string }
export type Stage = { turnStart: number; turnEnd: number; s1: boolean; s2: boolean; s3: boolean; done: boolean; aborted: boolean }
// 전체 진행도: Claude가 progress 도구(또는 TodoWrite)로 등록한 계획 단계 기준
export type Plan = { steps: string[]; done: number; current: string; source: 'progress' | 'todo'; at: number; changed: boolean }
export type Brain = {
  nodes: { id: string; type: string; deg: number }[]
  edges: [number, number][]
  broken: number
  active: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'work-board': {
      items: Shaped<Item[]>
      reports: Shaped<Report[]>
      stage: Shaped<Stage>
      brain: Shaped<Brain>
      plan: Shaped<Plan | null>
      now: number
      expanded: boolean
    }
  }
}
