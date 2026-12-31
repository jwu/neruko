import type { Assessment } from './intent-review.ts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { actionRisk } from './action-risk.ts'
import { dispatchPolicy, type Plan } from './dispatch-policy.ts'
import type { ActionInput, ActionStatus, ActionView, ProposalResult, Snapshot, Submission } from './action-types.ts'
export type { ActionView } from './action-types.ts'

type Listener = (rows: ActionView[]) => void
type Receipt = { sent: true; address: string; id?: string } | { id: string } | { name: string; address: string }
type Executor = {
  prepare(input: ActionInput): Snapshot | Promise<Snapshot>
  confirm(snapshot: Snapshot, actionId?: string): Receipt | Promise<Receipt>
}
type ActionRow = {
  id: string
  snapshot: string
  status: ActionStatus
  result: string | null
  task?: string | null
  purpose?: ActionView['purpose']
  entry?: number
  stopped?: string | null
}

const uncertain = '操作结果未知，请先核对，未自动重试。'
const error = (code: string, message: string) => Object.assign(Error(message), { code })

// The tool may propose, but only the Host can claim a delivery or resolve a decision.
export function openActions(dir: string, execute: Executor) {
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
  const listeners = new Set<Listener>()
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS action_requests (
      id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, status TEXT NOT NULL, result TEXT
    );
    CREATE TABLE IF NOT EXISTS proposal_links (
      request TEXT PRIMARY KEY, action TEXT NOT NULL, suggestion INTEGER UNIQUE
    )`)
    // A previous process may have delivered the message just before it exited.
    db.prepare("UPDATE action_requests SET status='unknown', result=? WHERE status='running'").run(uncertain)
  } catch (cause) { db.close(); throw cause }

  const policy = dispatchPolicy(db)
  const records = `SELECT a.*, d.task, d.purpose, d.entry, d.stopped FROM action_requests a
    LEFT JOIN dispatch_log d ON d.action=a.id`
  function view(row: Record<string, unknown> | undefined): ActionView {
    if (!row) throw error('operation_failed', '操作记录不存在')
    const { id, snapshot, status, result, task, purpose, entry, stopped } = row as ActionRow
    const saved = JSON.parse(snapshot) as Snapshot
    const { kind, project, address, machine, cwd, previous, text } = saved
    const confirmation = saved.confirmation ?? (status === 'pending' && actionRisk(kind, text))
    return { id, project, address, machine, cwd, previous, status,
      ...(confirmation && { confirmation }),
      ...(task && { taskId: task, purpose, userEntry: entry, stopped: Boolean(stopped) }),
      ...(kind === 'send' ? { kind, text } : { kind }), ...(result && { result }) }
  }
  function list(taskId?: string) {
    if (taskId !== undefined) return db.prepare(`${records} WHERE d.task=? ORDER BY a.rowid`).all(taskId).map(view)
    return db.prepare(`${records} WHERE a.status IN ('pending','running') OR a.rowid IN (
      SELECT rowid FROM action_requests WHERE status NOT IN ('pending','running') ORDER BY rowid DESC LIMIT 20
    ) ORDER BY a.rowid`).all().map(view)
  }
  function publish() {
    if (!listeners.size) return
    const rows = list()
    for (const listener of listeners) {
      try { listener(rows) } catch { listeners.delete(listener) }
    }
  }
  // A repeated tool call must return the original decision, even after cancellation.
  function existing(turn?: Submission, plan?: Plan) {
    if (plan?.taskId) return policy.prior(plan)
    if (!turn?.requestId) return
    return db.prepare(`${records} JOIN proposal_links p ON p.action=a.id
      WHERE p.request=? OR p.suggestion=? LIMIT 1`).get(turn.requestId, plan?.suggestion ?? null)
  }
  function remember(turn: Submission | undefined, plan: Plan | undefined, id: string) {
    if (!turn?.requestId || plan?.taskId) return
    db.prepare('INSERT INTO proposal_links(request,action,suggestion) VALUES (?,?,?)')
      .run(turn.requestId, id, plan?.suggestion ?? null)
  }
  function propose(input: ActionInput, turn?: Submission, signal?: AbortSignal, explicit?: false, assessment?: Assessment): Promise<ProposalResult>
  function propose(input: ActionInput, turn: undefined, signal: undefined, explicit: true): Promise<ProposalResult | Receipt>
  async function propose(input: ActionInput, turn?: Submission, signal?: AbortSignal, explicit = false, assessment?: Assessment): Promise<ProposalResult | Receipt> {
    signal?.throwIfAborted()
    const candidate = policy.plan(input, turn, assessment, signal)
    const plan = candidate instanceof Promise ? await candidate : candidate
    signal?.throwIfAborted()
    if (plan && 'clarify' in plan) return { status: 'clarify', result: plan.result ?? '请先问清要交给哪个项目、执行哪一项。没有发送或创建待确认操作。' }
    const prior = existing(turn, plan)
    if (prior) return view(prior)
    const snapshot = await execute.prepare(plan ? { kind: 'send', project: input.project, text: plan.text } : input)
    signal?.throwIfAborted()
    if (plan) policy.verify(plan, snapshot)
    const concurrent = existing(turn, plan)
    if (concurrent) return view(concurrent)
    // Never upgrade an existing proposal, or retry a delivery with a lost receipt.
    const matching = db.prepare(`${records} WHERE a.status IN ('pending','running','unknown') AND
      json_extract(a.snapshot,'$.project')=? AND json_extract(a.snapshot,'$.kind')=? ORDER BY a.rowid DESC`)
      .all(snapshot.project, snapshot.kind)
    const same = matching.find(row => {
      const old = JSON.parse(String(row.snapshot)) as Snapshot
      return old.kind === 'adopt' ? old.address === snapshot.address : old.text === snapshot.text || old.text === input.text
    })
    if (same) {
      remember(turn, plan, String(same.id))
      return view(same)
    }
    // A legacy Herdr binding without a saved creation time still needs human review.
    const identified = snapshot.address.startsWith('direct:') ||
      (Number.isSafeInteger(snapshot.createdMs) && snapshot.boundCreatedMs === snapshot.createdMs)
    const popup = actionRisk(snapshot.kind, snapshot.text)
    // Explicit terminal sends do not grant model follow-up authority.
    if (explicit && snapshot.kind === 'send' && identified && !popup)
      return execute.confirm(snapshot)
    if (plan && plan.level !== 'popup' && identified && !popup) {
      if (snapshot.kind !== 'send') throw error('invalid_input', '派发目标不是发信操作')
      snapshot.confirmation = { level: plan.level }
      if (plan.level === 'chat' && !plan.suggestion) {
        const { project, text } = snapshot
        plan.current.offer = { entry: plan.turn.id, project, text, snapshot }
        return { status: 'confirmation_required', project, text, confirmation: { level: 'chat' }, result: `要我让 ${project} ${text}吗？` }
      }
      const id = randomUUID()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare("INSERT INTO action_requests VALUES (?, ?, 'running', NULL)").run(id, JSON.stringify(snapshot))
        db.prepare('INSERT INTO dispatch_log(action, task, request, entry, purpose) VALUES (?, ?, ?, ?, ?)')
          .run(id, plan.taskId ?? id, plan.turn.requestId, plan.turn.id, plan.purpose)
        remember(turn, plan, id)
        db.exec('COMMIT')
      } catch (cause) { db.exec('ROLLBACK'); throw cause }
      publish()
      return deliver(id, { ...snapshot, dispatchId: id })
    }
    snapshot.confirmation = popup ?? {
      level: 'popup', reason: identified ? '无法核实本次委托的范围。' : '缺少原绑定的会话创建时间。',
      impact: '确认后将把所示正文发送到该会话，无法撤回。',
    }
    const pending = db.prepare("SELECT count(*) AS total FROM action_requests WHERE status IN ('pending','running')").get()
    if (!pending || Number(pending.total) >= 10) throw error('invalid_input', '请先处理已有的确认请求')
    let row
    db.exec('BEGIN IMMEDIATE')
    try {
      row = db.prepare("INSERT INTO action_requests VALUES (?, ?, 'pending', NULL) RETURNING *")
        .get(randomUUID(), JSON.stringify(snapshot))
      if (!row) throw error('operation_failed', '未能保存待确认操作')
      remember(turn, plan, String(row.id))
      db.exec('COMMIT')
    } catch (cause) { db.exec('ROLLBACK'); throw cause }
    publish()
    return view(row)
  }
  async function decide(params: { id: string; approve: boolean }) {
    const { id, approve } = params ?? {}
    if (typeof id !== 'string' || typeof approve !== 'boolean' || Object.keys(params).length !== 2)
      throw error('invalid_input', '确认时只接受操作编号和本次决定')
    // Claim before awaiting any external work. Competing clients can only lose.
    const row = db.prepare("UPDATE action_requests SET status=?, result=? WHERE id=? AND status='pending' RETURNING *")
      .get(approve ? 'running' : 'cancelled', approve ? null : '已取消，未执行。', id)
    if (!row) throw error('not_pending', '此操作已处理或不存在，请核对最新状态')
    publish()
    if (!approve) return view(row)
    return deliver(id, JSON.parse(String(row.snapshot)) as Snapshot)
  }
  async function deliver(id: string, snapshot: Snapshot) {
    let status: ActionStatus, result: string
    try {
      const receipt = await execute.confirm(snapshot, id)
      // Never infer delivery from an empty reply.
      if (snapshot.kind === 'send' && receipt == null) throw error('outcome_unknown', uncertain)
      const receiptId = receipt && typeof receipt === 'object' && 'id' in receipt ? receipt.id : undefined
      status = 'done'
      result = snapshot.kind === 'adopt' ? `已将 ${snapshot.project} 绑定到 ${snapshot.address}。`
        : `已向 ${snapshot.project} 发送消息。${receiptId ? `回执 ${receiptId}` : ''}`
    } catch (cause) {
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
      const refused = typeof code === 'string' && ['invalid_input', 'forbidden', 'operation_failed'].includes(code)
      status = refused ? 'failed' : 'unknown'
      result = (refused || code === 'outcome_unknown') && cause && typeof cause === 'object' &&
        'message' in cause && typeof cause.message === 'string' ? cause.message : uncertain
    }
    db.prepare('UPDATE action_requests SET status=?, result=? WHERE id=?').run(status, result, id)
    publish()
    return view(db.prepare(`${records} WHERE a.id=?`).get(id))
  }
  return {
    model: {
      propose: (input: ActionInput, turn?: Submission, signal?: AbortSignal, assessment?: Assessment) => propose(input, turn, signal, false, assessment), list,
      begin(...args: Parameters<typeof policy.begin>) { if (policy.begin(...args)) publish() },
    }, decide,
    abort() { if (policy.abort()) publish() },
    terminal: (input: ActionInput) => propose(input, undefined, undefined, true),
    watch(publish: Listener) {
      publish(list())
      listeners.add(publish)
      return () => listeners.delete(publish)
    },
    close: () => db.close(),
  }
}
