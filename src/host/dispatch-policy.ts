import type { DatabaseSync } from 'node:sqlite'
import type { ActionInput, FollowUp, Snapshot, Submission } from './action-types.ts'

type Binding = { name: string; address: string; version: number }
export type Plan = {
  turn: Submission
  bindings: Binding[]
  text: string
} & (
  | { purpose: 'dispatch'; taskId?: never; initial?: never }
  | { purpose: FollowUp; taskId: string; initial: Snapshot }
)

function invalid(message: string): never { throw Object.assign(Error(message), { code: 'invalid_input' }) }

export function followUpText(taskId: string, purpose: FollowUp, context?: string) {
  const body = purpose === 'context' ? `补充已知信息：${context}` : purpose === 'progress'
    ? '请回报当前进度和阻塞项。' : '请核对原验收条件，回报测试证据和余项。'
  return `[任务 ${taskId}] ${body}`
}

// A task may have many sends. Only the transport record committed for this action
// can close its crash window. Do not infer a receipt from a later report.
export function recoverReceipts(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='send_evidence'").get()) return
  db.exec(`UPDATE action_requests AS a SET status='done',
      result='已向 ' || e.project || ' 发送消息。' || coalesce('回执 ' || s.direct,'')
    FROM send_evidence e
    JOIN tracked_sends s ON s.id=e.tracked AND s.project=e.project
    JOIN task_origins o ON o.task=s.task AND o.project=e.project AND o.address=e.address AND o.version=e.version
    LEFT JOIN dispatch_log d ON d.action=e.action
    LEFT JOIN automatic_followups f ON f.action=e.action
    LEFT JOIN followup_receipts r ON r.action=e.action
    WHERE a.status='unknown' AND a.id=e.action AND s.task=coalesce(d.task,e.action)
      AND json_extract(a.snapshot,'$.kind')='send' AND json_extract(a.snapshot,'$.project')=e.project
      AND json_extract(a.snapshot,'$.address')=e.address AND json_extract(a.snapshot,'$.bindingVersion')=e.version
      AND json_extract(a.snapshot,'$.text')=e.text
      AND ((s.task=e.action AND o.request=e.text AND coalesce(d.purpose,'dispatch')='dispatch')
        OR (s.task<>e.action AND d.purpose IN ('context','verify','progress')))
      AND CASE WHEN substr(e.address,1,7)='direct:' THEN length(trim(s.direct))>0 ELSE s.direct IS NULL END
      AND (f.action IS NULL OR (f.task=s.task AND r.receipt=coalesce(s.direct,'herdr/' || e.action)))`)
}

// Routing and receipt checks only. No user utterance or conversation history enters this layer.
export function dispatchPolicy(db: DatabaseSync) {
  const turns = new Map<string, Binding[]>()
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_log (
    action TEXT PRIMARY KEY, task TEXT NOT NULL, request TEXT NOT NULL, entry INTEGER NOT NULL,
    purpose TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, stopped TEXT,
    UNIQUE(request, purpose)
  ); CREATE INDEX IF NOT EXISTS dispatch_task ON dispatch_log(task)`)
  const receipt = db.prepare(`SELECT a.*, d.task, d.purpose, d.entry, d.stopped FROM dispatch_log d
    JOIN action_requests a ON a.id=d.action WHERE request=? AND purpose=?`)
  const origin = db.prepare(`SELECT a.*, d.stopped FROM dispatch_log d JOIN action_requests a ON a.id=d.action
    WHERE d.action=? AND d.purpose='dispatch'`)

  function begin(requestId: string) {
    if (!requestId || turns.has(requestId)) return
    const bindings = db.prepare(`SELECT p.name, p.address, COALESCE(b.version,1) AS version FROM projects p
      LEFT JOIN binding_versions b ON b.name=p.name WHERE p.address IS NOT NULL`).all() as Binding[]
    turns.set(requestId, bindings)
    if (turns.size > 128) {
      const oldest = turns.keys().next()
      if (!oldest.done) turns.delete(oldest.value)
    }
  }

  function active(turn: Submission) {
    const bindings = turns.get(turn.requestId)
    if (!bindings || !Number.isSafeInteger(turn.id)) invalid('对话请求已失效')
    return bindings
  }

  // The first investigation or action fixes the mode before any asynchronous work.
  const investigating = new WeakSet<Binding[]>()
  const acting = new WeakSet<Binding[]>()
  function investigate(turn: Submission) {
    const bindings = active(turn)
    if (acting.has(bindings)) invalid('本轮已有操作，无法同时调查')
    investigating.add(bindings)
    return bindings
  }
  function action(turn: Submission) {
    const bindings = active(turn)
    if (investigating.has(bindings)) invalid('本轮只读调查不能执行操作')
    acting.add(bindings)
    return bindings
  }
  function stop(taskId: string, turn: Submission) {
    action(turn)
    if (!origin.get(taskId)) invalid('找不到原任务')
    db.prepare('UPDATE dispatch_log SET stopped=CURRENT_TIMESTAMP WHERE task=? AND stopped IS NULL').run(taskId)
    db.prepare(`UPDATE action_requests SET status='cancelled', result='已停止跟进，未执行。'
      WHERE status='pending' AND id IN (SELECT action FROM dispatch_log WHERE task=?)`).run(taskId)
  }

  function abort() {
    turns.clear()
    return db.prepare(`UPDATE dispatch_log SET stopped=CURRENT_TIMESTAMP WHERE stopped IS NULL AND
      task IN (SELECT d.task FROM dispatch_log d JOIN action_requests a ON a.id=d.action WHERE a.status='running')`).run().changes > 0
  }

  function plan(input: ActionInput, turn: Submission): Plan | undefined {
    const bindings = action(turn)
    if (input.kind === 'adopt') return
    const { project, followUp, taskId, text } = input
    if (followUp === undefined && taskId === undefined)
      return { bindings, turn, purpose: 'dispatch', text }
    if (!taskId || !followUp || !['progress', 'verify', 'context'].includes(followUp)) invalid('请核对任务编号和跟进类型')
    const row = origin.get(taskId)
    if (!row || row.status !== 'done' || row.stopped) invalid('任务未发送或已停止跟进')
    const initial = JSON.parse(String(row.snapshot)) as Snapshot
    if (initial.project !== project) invalid('跟进不能更换项目')
    if (followUp === 'context' ? !text?.trim() : text !== undefined) invalid('请核对跟进正文')
    return { bindings, turn, initial, purpose: followUp, taskId, text: followUpText(taskId, followUp, text) }
  }

  function verify(plan: Plan, snapshot: Snapshot) {
    const { project, address, bindingVersion, createdMs, machine, cwd } = snapshot
    const bound = plan.bindings.find(row => row.name === project)
    if (active(plan.turn) !== plan.bindings || !bound || bound.address !== address || bound.version !== bindingVersion)
      invalid('已停止或项目绑定已变化，请重新核对')
    const old = plan.initial
    if (old && (old.address !== address || old.bindingVersion !== bindingVersion || old.createdMs !== createdMs ||
        old.machine !== machine || old.cwd !== cwd || origin.get(plan.taskId)?.stopped)) invalid('原任务绑定已失效')
  }
  return { begin, abort, stop, plan, verify, investigate, prior: (plan: Plan) => receipt.get(plan.turn.requestId, plan.purpose) }
}
