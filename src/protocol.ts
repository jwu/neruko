import type { ActionView } from './host/actions.ts'

export type HistoryPage = {
  entries: { id: number, role: 'user' | 'assistant', text: string }[]
  before: string | null
}
export type ConversationView = HistoryPage & {
  running: boolean
  failed: boolean
  partial: string
  queued: number
}
export type Report = {
  id: number
  lead: string
  kind: 'info' | 'ask'
  body: string
  reply: string | null
  taskEvent?: boolean
  created: string
}
export type NotificationView = {
  id: number
  reportId: number
  project: string
  taskId: string
  status: 'completed' | 'failed' | 'blocked' | 'decision' | 'notice'
  summary: string
  reviewed?: boolean
  deployment?: 'unknown' | 'not_deployed' | 'deployed'
}

type Location = { machine: string, cwd: string }
type Project = Location & { name: string, address: string | null }
type Session = Location & { address: string } & (
  | { status: 'online', project: string, sessionId: string }
  | { status: 'idle' | 'working' | 'done' | 'blocked' | 'error' | null }
)
type Target = { project: string }
type Register = Target & Location
type Adopt = Target & { address?: string }
type Send = Target & { text: string }
type Sent = { address: string, sent: true, id?: string }
type TerminalAction =
  | ({ kind: 'register' } & Register)
  | ({ kind: 'adopt' } & Adopt)
  | ({ kind: 'start' } & Target)
  | ({ kind: 'send' } & Send)
type Topic = Target & { topic: string }
type Rule = Topic & { kind: Report['kind'] }
type Timer = Target & { id: number, due: string, period: number, body: string }
type Submission = { submissionId: number }
type Empty = Record<string, never>

// Each entry pairs the request payload with its successful reply.
export type Operations = {
  attach: [Empty, { pid: number }]
  shutdown: [Empty, { stopping: true }]
  previewInfo: [Empty, { pid: number, preview: string }]
  version: [Empty, { commit: string | null }]
  submit: [{ text: string, requestId: string }, Submission]
  wait: [Submission, { text: string }]
  history: [{ before: string, limit?: number }, HistoryPage]
  abortConversation: [Empty, { aborted: true }]
  brief: [Empty, Submission | { empty: true }]
  status: [Empty, Submission]
  ackNotifications: [{ ids: number[] }, number]
  decideManagement: [{ id: string, approve: boolean }, ActionView]
  decideAction: [{ id: string, approve: boolean }, ActionView]
  terminalAction: [TerminalAction, ActionView | Sent | Submission | Project | Session]
  self: [Empty, Project]
  projects: [Empty, Project[]]
  discover: [{ address?: string }, Session[]]
  register: [Register, Project]
  adopt: [Adopt, Project]
  start: [Target, Project | Session]
  send: [Send, Sent]
  recordProject: [Register, Project]
  plans: [Empty, { loaded: boolean, plans: Record<string, unknown>[] }]
  runCheck: [Target & { command: '/daily-note', argument: string }, Record<string, unknown>]
  runNow: [Target & { command: '/daily-note', argument: string, confirmPath: string, confirmDate: string, confirmUpdate: true }, Record<string, unknown>]
  runs: [Empty, Record<string, unknown>[]]
  runResult: [{ runId: string }, Record<string, unknown>]
  enableDaily: [Target & { time: '23:50', command: '/daily-note', confirmPath: string }, Record<string, unknown>]
  disableDaily: [{ id: number }, Record<string, unknown>]
  subscriptions: [Empty, Rule[]]
  subscribe: [Topic & { kind?: Report['kind'] }, Rule[]]
  unsubscribe: [Topic, number]
  emit: [Topic & { id: string, body: string }, { status: 'accepted', report: number } | { status: 'duplicate' | 'ignored' | 'conflict', report?: number }]
  timers: [Empty, Timer[]]
  cancel: [{ id: number }, number]
  tick: [Empty, number[]]
  at: [Target & { iso: string, body: string }, number]
  every: [Target & { periodMs: number, body: string }, number]
  pending: [Empty, (Report & { kind: 'ask', reply: null })[]]
  recent: [Empty, Report[]]
  reply: [{ id: number, body: string }, { id: number }]
  queue: [Empty, Record<string, unknown>]
  delivery: [{ id: number }, Record<string, unknown> | null]
  retry: [{ id: number }, { retried: boolean }]
  readReport: [{ id: number }, { read: boolean }]
  report: [{ lead: string, kind: Report['kind'], body: string, terminal?: string, event?: string }, number]
  replies: [{ lead: string }, (Report & { reply: string })[]]
}
export type Views = {
  watchConversation: ConversationView
  watchInbox: Operations['pending'][1]
  watchNotifications: NotificationView[]
  watchTaskBriefs: (NotificationView & { key: string, shown: boolean, pending: number[] })[]
  watchActions: ActionView[]
}
export type CallArgs<M extends keyof Operations> = {} extends Operations[M][0]
  ? [params?: Operations[M][0]]
  : [params: Operations[M][0]]
export type RequestFrame = { id: number } & (
  | { [M in keyof Operations]: { method: M, params: Operations[M][0] } }[keyof Operations]
  | { method: keyof Views, params: Empty }
  | { method: 'unwatch' }
)
export type ResponseValue = Operations[keyof Operations][1] | Views[keyof Views]
export type ErrorCode = 'queued_after_failure' | 'invalid_input' | 'not_pending' | 'forbidden'
  | 'inbox_busy' | 'operation_failed' | 'agent_unavailable' | 'outcome_unknown'
export type ResponseFrame = { id: number } & (
  | { value: ResponseValue, error?: never }
  | { error: { code: ErrorCode, message: string }, value?: never }
)
