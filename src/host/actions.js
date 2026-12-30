import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const uncertain = '操作结果未知，请先核对，未自动重试。'
const error = (code, message) => Object.assign(Error(message), { code })

// Only the Host holding the writer lock opens the decision queue. The model
// can propose and read, but never receives the capability to resolve a request.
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

  function view({ id, snapshot, status, result }) {
    const { kind, project, address, machine, cwd, previous, text } = JSON.parse(snapshot)
    return { id, kind, project, address, machine, cwd, previous, status,
      ...(kind === 'send' && { text }), ...(result && { result }) }
  }
  function list() {
    return db.prepare(`SELECT * FROM action_requests WHERE status IN ('pending','running') OR rowid IN (
      SELECT rowid FROM action_requests WHERE status NOT IN ('pending','running') ORDER BY rowid DESC LIMIT 20
    ) ORDER BY rowid`).all().map(view)
  }
  function publish() {
    if (!listeners.size) return
    const rows = list()
    for (const listener of listeners) {
      try { listener(rows) } catch { listeners.delete(listener) }
    }
  }
  async function propose(input) {
    const snapshot = await execute.prepare(input)
    const pending = db.prepare("SELECT * FROM action_requests WHERE status IN ('pending','running')").all()
    const same = pending.find(row => isDeepStrictEqual(JSON.parse(row.snapshot), snapshot))
    if (same) return view(same)
    if (pending.length >= 10) throw error('invalid_input', '请先处理已有的确认请求')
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
    const snapshot = JSON.parse(row.snapshot)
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
    const final = db.prepare('UPDATE action_requests SET status=?, result=? WHERE id=? RETURNING *').get(status, result, id)
    publish()
    return view(final)
  }
  return {
    model: { propose, list }, decide,
    watch(publish) {
      publish(list())
      listeners.add(publish)
      return () => listeners.delete(publish)
    },
    close: () => db.close(),
  }
}
