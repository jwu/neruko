import type { actionRisk } from './action-risk.ts'

export type Submission = { id: number; requestId: string }
export type FollowUp = 'progress' | 'verify' | 'context'
export type ActionInput = { project: string } & (
  | { kind: 'register'; machine: string; cwd: string }
  | { kind: 'enableDaily'; project: 'work'; time: '23:50'; command: '/daily-note' }
  | { kind: 'runNow'; project: 'work'; command: '/daily-note'; argument: string }
  | { kind: 'disableDaily'; project: 'work'; id: number }
  | { kind: 'adopt'; address: string; text?: never; taskId?: never; followUp?: never }
  | { kind: 'send'; text: string; taskId?: never; followUp?: never }
  | { kind: 'send'; taskId: string; followUp: 'context'; text: string }
  | { kind: 'send'; taskId: string; followUp: 'progress' | 'verify'; text?: never }
)

type Confirmation = { level: 'direct' | 'chat' } | NonNullable<ReturnType<typeof actionRisk>>
type Location = { machine: string; cwd: string }
type Target = Location & {
  project: string
  address: string
  previous: (Location & { name: string; address: string | null }) | null
  confirmation?: Confirmation
} & (
  | { kind: 'send'; text: string }
  | { kind: 'adopt' | 'register'; text?: never }
  | { kind: 'enableDaily'; time: string; command: string; text?: never }
  | { kind: 'runNow'; command: string; argument: string; day: string; text?: never }
  | { kind: 'disableDaily'; time: string; command: string; planId: number; text?: never }
)

export type Snapshot = Target & {
  // Snapshots saved before binding generations were introduced omit this field.
  bindingVersion?: number
  identity?: string
  checkedOn?: string
  mode?: 'execute-v2'
  generation?: string
  createdMs?: number | null
  boundCreatedMs?: number | null
  piSession?: string
  dispatchId?: string
}

export type ActionStatus = 'pending' | 'running' | 'done' | 'cancelled' | 'unknown' | 'failed'
export type ActionView = Target & {
  id: string
  status: ActionStatus
  result?: string
  taskId?: string
  purpose?: 'dispatch' | FollowUp
  userEntry?: number
  stopped?: boolean
}
export type ProposalResult = ActionView
