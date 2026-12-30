import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { dispatchPolicy } from './dispatch-policy.js'

const uncertain = '操作结果未知，请先核对，未自动重试。'
const error = (code, message) => Object.assign(Error(message), { code })

// The tool may propose, but only the Host can claim a delivery or resolve a decision.
export function openActions(dir, execute) {
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
  const listeners = new Set()
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS action_requests (
      id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, status TEXT NOT NULL, result TEXT
    )`)
    // A previous process may have delivered the message just before it exited.
    db.prepare("UPDATE action_requests SET status='unknown', result=? WHERE status='running'").run(uncertain)
  } catch (cause) { db.close(); throw cause }

  const policy = dispatchPolicy(db)
  const records = `SELECT a.*, d.task, d.purpose, d.entry, d.stopped FROM action_requests a
    LEFT JOIN dispatch_log d ON d.action=a.id`
  function view({ id, snapshot, status, result, task, purpose, entry, stopped }) {
    const { kind, project, address, machine, cwd, previous, text } = JSON.parse(snapshot)
    return { id, kind, project, address, machine, cwd, previous, status,
      ...(task && { taskId: task, purpose, userEntry: entry, stopped: Boolean(stopped) }),
      ...(kind === 'send' && { text }), ...(result && { result }) }
  }
  function list(taskId) {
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
  async function propose(input, turn) {
    const plan = policy.plan(input, turn)
    const prior = plan && policy.prior(turn, plan)
    if (prior) return view(prior)
    const snapshot = await execute.prepare(plan ? { kind: 'send', project: input.project, text: plan.text } : input)
    if (plan) {
      policy.verify(plan, turn, snapshot)
      const concurrent = policy.prior(turn, plan)
      if (concurrent) return view(concurrent)
    }
    // Never upgrade an existing proposal, or retry a delivery with a lost receipt.
    const matching = db.prepare(`${records} WHERE a.status IN ('pending','running','unknown') AND
      json_extract(a.snapshot,'$.project')=? AND json_extract(a.snapshot,'$.kind')=? ORDER BY a.rowid DESC`)
      .all(snapshot.project, snapshot.kind)
    const same = matching.find(row => {
      const old = JSON.parse(row.snapshot)
      return old.kind === 'adopt' ? old.address === snapshot.address : old.text === snapshot.text || old.text === input.text
    })
    if (same) return view(same)
    // A legacy Herdr binding without a saved creation time still needs human review.
    const identified = snapshot.address.startsWith('direct:') ||
      (Number.isSafeInteger(snapshot.createdMs) && snapshot.boundCreatedMs === snapshot.createdMs)
    if (plan && identified) {
      const id = randomUUID()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare("INSERT INTO action_requests VALUES (?, ?, 'running', NULL)").run(id, JSON.stringify(snapshot))
        db.prepare('INSERT INTO dispatch_log(action, task, request, entry, purpose) VALUES (?, ?, ?, ?, ?)')
          .run(id, plan.taskId ?? id, turn.requestId, turn.id, plan.purpose)
        db.exec('COMMIT')
      } catch (cause) { db.exec('ROLLBACK'); throw cause }
      publish()
      return deliver(id, { ...snapshot, dispatchId: id })
    }
    const pending = db.prepare("SELECT count(*) AS total FROM action_requests WHERE status IN ('pending','running')").get()
    if (pending.total >= 10) throw error('invalid_input', '请先处理已有的确认请求')
    const row = db.prepare("INSERT INTO action_requests VALUES (?, ?, 'pending', NULL) RETURNING *")
      .get(randomUUID(), JSON.stringify(snapshot))
    publish()
    return view(row)
  }
  async function decide(params) {
    const { id, approve } = params ?? {}
    if (typeof id !== 'string' || typeof approve !== 'boolean' || Object.keys(params).length !== 2)
      throw error('invalid_input', '确认时只接受操作编号和本次决定')
    // Claim before awaiting any external work. Competing clients can only lose.
    const row = db.prepare("UPDATE action_requests SET status=?, result=? WHERE id=? AND status='pending' RETURNING *")
      .get(approve ? 'running' : 'cancelled', approve ? null : '已取消，未执行。', id)
    if (!row) throw error('not_pending', '此操作已处理或不存在，请核对最新状态')
    publish()
    if (!approve) return view(row)
    return deliver(id, JSON.parse(row.snapshot))
  }
  async function deliver(id, snapshot) {
    let status, result
    try {
      const receipt = await execute.confirm(snapshot)
      status = 'done'
      result = snapshot.kind === 'adopt' ? `已将 ${snapshot.project} 绑定到 ${snapshot.address}。`
        : `已向 ${snapshot.project} 发送消息。${receipt.id ? `回执 ${receipt.id}` : ''}`
    } catch (cause) {
      const refused = ['invalid_input', 'forbidden', 'operation_failed'].includes(cause.code)
      status = refused ? 'failed' : 'unknown'
      result = refused ? cause.message : cause.code === 'outcome_unknown' ? cause.message : uncertain
    }
    db.prepare('UPDATE action_requests SET status=?, result=? WHERE id=?').run(status, result, id)
    publish()
    return view(db.prepare(`${records} WHERE a.id=?`).get(id))
  }
  return {
    model: { propose, list, begin(...args) { if (policy.begin(...args)) publish() } }, decide,
    watch(publish) {
      publish(list())
      listeners.add(publish)
      return () => listeners.delete(publish)
    },
    close: () => db.close(),
  }
}
