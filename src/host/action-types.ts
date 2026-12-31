import type { actionRisk } from './action-risk.ts'
import type { Turn } from './dispatch-intent.ts'

export type Submission = Turn & { requestId: string }
export type FollowUp = 'progress' | 'verify' | 'context'
export type ActionInput = { project: string } & (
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
} & ({ kind: 'send'; text: string } | { kind: 'adopt'; text?: never })

export type Snapshot = Target & {
  // Snapshots saved before binding generations were introduced omit this field.
  bindingVersion?: number
  createdMs?: number | null
  boundCreatedMs?: number | null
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
export type ProposalResult = ActionView | { status: 'clarify'; result: string } | {
  status: 'confirmation_required'
  project: string
  text: string
  confirmation: { level: 'chat' }
  result: string
}
