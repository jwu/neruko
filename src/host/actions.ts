import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { installActionMetrics } from '../core/delivery-metrics.js'
import { leadReader } from './lead-read.js'
import { autoFollow } from './auto-follow.ts'
import { actionRisk } from './action-risk.ts'
import { dispatchPolicy, recoverReceipts, type Plan } from './dispatch-policy.ts'
import type { ActionInput, ActionStatus, ActionView, ProposalResult, Snapshot, Submission } from './action-types.ts'
export type { ActionView } from './action-types.ts'

type Listener = (rows: ActionView[]) => void
type Receipt = { message: string } | { sent: true; address: string; id?: string } | { id: string } | { name: string; address: string }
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

function confirmationFor(snapshot: Snapshot): ReturnType<typeof actionRisk> {
  switch (snapshot.kind) {
    case 'register': return { level: 'popup', reason: '将核对并登记项目位置。', impact: '保留已有登记，不绑定会话，也不启用计划。' }
    case 'runNow': return { level: 'popup', reason: '仅授权一次，同日不重复执行，不改变每日计划。',
      impact: '本机 Pi 可调用模型和工具，已有日记按模板在原文上补写。' }
    case 'enableDaily': return { level: 'popup', reason: '将启用每日计划。', impact: '此后每天按所示时间自动执行命令，无需逐次确认。' }
    case 'disableDaily': return { level: 'popup', reason: '将停用每日计划。', impact: '停止后续调度，已执行的操作不会撤回。' }
    default: return actionRisk(snapshot.kind, snapshot.text)
  }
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
    );
    CREATE TABLE IF NOT EXISTS follow_up_links (
      request TEXT NOT NULL, purpose TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY(request, purpose)
    )`)
    installActionMetrics(db)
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
    const confirmation = status === 'pending' && kind === 'runNow' && saved.mode !== 'execute-v2'
      ? { level: 'popup' as const, reason: '旧版立即运行提议已失效。', impact: '无法执行，请取消后重新提议。' }
      : saved.confirmation ?? (status === 'pending' && confirmationFor(saved))
    const details = kind === 'send' ? { kind, text }
      : kind === 'runNow' ? { kind, command: saved.command, argument: saved.argument, day: saved.day }
      : kind === 'enableDaily' ? { kind, time: saved.time, command: saved.command }
      : kind === 'disableDaily' ? { kind, time: saved.time, command: saved.command, planId: saved.planId } : { kind }
    return { id, project, address, machine, cwd, previous, status, ...details,
      ...(confirmation && { confirmation }),
      ...(task && { taskId: task, purpose, userEntry: entry, stopped: Boolean(stopped) }),
      ...(result && { result }) }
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
    if (plan?.taskId) {
      const row = policy.prior(plan) ?? db.prepare(`${records} JOIN follow_up_links f ON f.action=a.id
        WHERE f.request=? AND f.purpose=?`).get(plan.turn.requestId, plan.purpose)
      if (row && row.task !== plan.taskId) throw error('invalid_input', '本轮同类跟进已关联其他任务')
      return row
    }
    if (!turn?.requestId) return
    return db.prepare(`${records} JOIN proposal_links p ON p.action=a.id
      WHERE p.request=?`).get(turn.requestId)
  }
  function remember(turn: Submission | undefined, plan: Plan | undefined, id: string) {
    if (!turn?.requestId || plan?.taskId) return
    db.prepare('INSERT INTO proposal_links(request,action) VALUES (?,?)').run(turn.requestId, id)
  }
  function propose(input: ActionInput, turn: Submission, signal?: AbortSignal): Promise<ProposalResult>
  function propose(input: ActionInput, turn: undefined, signal: undefined, explicit: true): Promise<ProposalResult | Receipt>
  async function propose(input: ActionInput, turn?: Submission, signal?: AbortSignal, explicit = false): Promise<ProposalResult | Receipt> {
    signal?.throwIfAborted()
    if (!explicit && !turn) throw error('invalid_input', '缺少聊天请求编号')
    const plan = turn && policy.plan(input, turn)
    const prior = existing(turn, plan)
    if (prior) return view(prior)
    // A background delivery can finish while foreground discovery is pending.
    // Reuse that receipt, but leave later explicit requests independent.
    const automatic = plan?.taskId && db.prepare(`${records} JOIN automatic_followups f ON f.action=a.id
      WHERE f.task=? AND d.purpose=? AND (d.purpose<>'context' OR json_extract(a.snapshot,'$.text')=?)`)
    const priorStatus = automatic && automatic.get(plan.taskId!, plan.purpose, plan.text)?.status
    const snapshot = await execute.prepare(plan ? { kind: 'send', project: input.project, text: plan.text } : input)
    signal?.throwIfAborted()
    if (plan) policy.verify(plan, snapshot)
    const concurrent = existing(turn, plan)
    if (concurrent) return view(concurrent)
    if (automatic && (!priorStatus || ['running', 'unknown'].includes(String(priorStatus)))) {
      const overlap = automatic.get(plan.taskId!, plan.purpose, plan.text)
      if (overlap) {
        db.prepare('INSERT INTO follow_up_links(request,purpose,action) VALUES (?,?,?)')
          .run(plan.turn.requestId, plan.purpose, overlap.id)
        return view(overlap)
      }
    }
    // Never upgrade an existing proposal, or retry a delivery with a lost receipt.
    const matching = db.prepare(`${records} WHERE a.status IN ('pending','running','unknown') AND
      json_extract(a.snapshot,'$.project')=? AND json_extract(a.snapshot,'$.kind')=? ORDER BY a.rowid DESC`)
      .all(snapshot.project, snapshot.kind)
    const same = matching.find(row => {
      const old = JSON.parse(String(row.snapshot)) as Snapshot
      if (old.kind === 'adopt') return old.address === snapshot.address
      if (old.kind === 'send') return old.text === snapshot.text && (!plan?.taskId || row.task === plan.taskId)
      // Registration and schedule decisions are scoped to the full prepared target, including its generation.
      return isDeepStrictEqual({ ...old, confirmation: undefined }, { ...snapshot, confirmation: undefined })
    })
    if (same) {
      if (plan?.taskId) {
        db.prepare('INSERT INTO follow_up_links(request,purpose,action) VALUES (?,?,?)')
          .run(plan.turn.requestId, plan.purpose, same.id)
      } else remember(turn, plan, String(same.id))
      return view(same)
    }
    // A legacy Herdr binding without a saved creation time still needs human review.
    const identified = snapshot.address.startsWith('direct:') ||
      (Number.isSafeInteger(snapshot.createdMs) && snapshot.boundCreatedMs === snapshot.createdMs)
    const popup = confirmationFor(snapshot)
    // Explicit terminal sends do not grant model follow-up authority.
    if (explicit && snapshot.kind === 'send' && identified && !popup)
      return execute.confirm(snapshot)
    if (plan && identified && !popup) {
      if (snapshot.kind !== 'send') throw error('invalid_input', '派发目标不是发信操作')
      snapshot.confirmation = { level: 'direct' }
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
      level: 'popup', reason: '缺少原绑定的会话创建时间。',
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
      if (plan?.taskId) {
        db.prepare('INSERT INTO dispatch_log(action, task, request, entry, purpose) VALUES (?, ?, ?, ?, ?)')
          .run(row.id, plan.taskId, plan.turn.requestId, plan.turn.id, plan.purpose)
      }
      remember(turn, plan, String(row.id))
      db.exec('COMMIT')
    } catch (cause) { db.exec('ROLLBACK'); throw cause }
    publish()
    return view(db.prepare(`${records} WHERE a.id=?`).get(row.id))
  }
  async function decide(params: { id: string; approve: boolean }, management?: boolean) {
    const { id, approve } = params ?? {}
    if (typeof id !== 'string' || typeof approve !== 'boolean' || Object.keys(params).length !== 2)
      throw error('invalid_input', '确认时只接受操作编号和本次决定')
    if (management !== undefined) {
      const saved = db.prepare("SELECT json_extract(snapshot,'$.kind') AS kind FROM action_requests WHERE id=?").get(id)
      if (saved && management !== ['register', 'enableDaily', 'disableDaily', 'runNow'].includes(String(saved.kind)))
        throw error('invalid_input', '请在支持该操作的新版终端核对后决定')
    }
    // Claim before awaiting any external work. Competing clients can only lose.
    const row = db.prepare("UPDATE action_requests SET status=?, result=? WHERE id=? AND status='pending' RETURNING *")
      .get(approve ? 'running' : 'cancelled', approve ? null : '已取消，未执行。', id)
    if (!row) throw error('not_pending', '此操作已处理或不存在，请核对最新状态')
    publish()
    const saved = db.prepare(`${records} WHERE a.id=?`).get(id)
    if (!approve) return view(saved)
    const snapshot = JSON.parse(String(row.snapshot)) as Snapshot
    return deliver(id, saved?.task ? { ...snapshot, dispatchId: id } : snapshot)
  }
  async function deliver(id: string, snapshot: Snapshot) {
    let status: ActionStatus, result: string
    try {
      const receipt = await execute.confirm(snapshot, id)
      const receiptId = receipt && typeof receipt === 'object' && 'id' in receipt ? receipt.id : undefined
      if (snapshot.kind === 'send') {
        const identified = typeof receiptId === 'string' && receiptId.trim()
        if (!receipt || typeof receipt !== 'object' ||
            ('address' in receipt ? !('sent' in receipt) || receipt.sent !== true || receipt.address !== snapshot.address : !identified) ||
            (snapshot.address.startsWith('direct:') && !identified)) throw error('outcome_unknown', uncertain)
        result = `已向 ${snapshot.project} 发送消息。${receiptId ? `回执 ${receiptId}` : ''}`
      } else if (snapshot.kind === 'adopt') result = `已将 ${snapshot.project} 绑定到 ${snapshot.address}。`
      else {
        if (!receipt || !('message' in receipt) || typeof receipt.message !== 'string' || !receipt.message.trim())
          throw error('outcome_unknown', uncertain)
        result = receipt.message
      }
      status = 'done'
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
  const follow = autoFollow(db, input => execute.prepare(input), (id, snapshot) => {
    publish()
    return deliver(id, snapshot)
  })
  recoverReceipts(db)
  return {
    ...follow,
    model: {
      propose: (input: ActionInput, turn: Submission, signal?: AbortSignal) => propose(input, turn, signal), list,
      begin: policy.begin,
      lead: leadReader(dir, db, policy.investigate),
      stop(taskId: string, turn: Submission) { policy.stop(taskId, turn); publish() },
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
