import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { actionRisk } from './action-risk.ts'
import type { ActionInput, ActionView, FollowUp, Snapshot } from './action-types.ts'
import { followUpText } from './dispatch-policy.ts'

type Prepare = (input: ActionInput) => Snapshot | Promise<Snapshot>
type Deliver = (id: string, snapshot: Snapshot) => Promise<ActionView>
const notes = { verify: '已向原任务索取验收证据。', progress: '已询问原任务进度。', context: '已补充原派发信息。' }
const check = '未自动跟进，请核对原委托、回报来源或绑定。'

// Herdr re-discovers the session during confirmation, after the initial reservation.
export function stillCurrent(db: DatabaseSync, action: string) {
  const saved = db.prepare('SELECT report, task FROM automatic_followups WHERE action=?').get(action)
  if (!saved) return true
  return Boolean(db.prepare(`SELECT 1 FROM task_events e
    WHERE e.report=? AND e.state='running' AND e.task=? AND NOT EXISTS
    (SELECT 1 FROM task_events x JOIN reports r ON r.id=x.report WHERE x.task=e.task AND x.state<>'obsolete'
      AND (x.report>e.report OR (x.kind='ask' AND r.reply IS NULL)))`).get(saved.report!, saved.task!))
}

// Resolve the target and message only from the original delivery and local records.
export function autoFollow(db: DatabaseSync, prepare: Prepare, deliver: Deliver) {
  db.exec(`CREATE TABLE IF NOT EXISTS automatic_followups (
    task TEXT PRIMARY KEY, report INTEGER UNIQUE NOT NULL, action TEXT UNIQUE NOT NULL, summary TEXT NOT NULL)`)

  function origin(report: number) {
    const row = db.prepare(`SELECT e.task, d.entry, d.created, a.snapshot, o.request, o.project,
        o.address, o.version, s.direct, sender.receipt, sender.terminal, e.source
      FROM task_events e JOIN reports r ON r.id=e.report AND r.lead=e.project
      JOIN task_origins o ON o.task=e.task AND o.project=e.project
      JOIN event_senders sender ON sender.report=e.report
      JOIN projects p ON p.name=e.project AND p.address=o.address
      LEFT JOIN binding_versions b ON b.name=p.name
      JOIN tracked_sends s ON s.id=(SELECT min(id) FROM tracked_sends WHERE task=e.task AND project=e.project)
      JOIN dispatch_log d ON d.action=e.task AND d.task=e.task AND d.purpose='dispatch'
      JOIN action_requests a ON a.id=d.action AND a.status='done'
      WHERE e.report=? AND e.state='running' AND r.reply IS NULL AND e.kind IN ('finish','blocked','failed')
        AND d.stopped IS NULL AND o.version=coalesce(b.version,1)
        AND NOT EXISTS (SELECT 1 FROM task_events x JOIN reports q ON q.id=x.report
          WHERE x.task=e.task AND x.state<>'obsolete' AND (x.report>e.report OR (x.kind='ask' AND q.reply IS NULL)))`)
      .get(report)
    if (!row) return
    const initial = JSON.parse(String(row.snapshot)) as Snapshot
    if (initial.kind !== 'send' || initial.project !== row.project || initial.address !== row.address ||
        initial.text !== row.request || initial.bindingVersion !== row.version || initial.confirmation?.level !== 'direct') return
    if (initial.address.startsWith('direct:')) {
      if (row.source !== 'direct' || !row.receipt || row.receipt !== row.direct) return
    } else if (row.source !== 'report' || row.terminal !== initial.address || initial.machine !== 'local' ||
        !initial.createdMs || initial.createdMs !== initial.boundCreatedMs) return
    return { task: String(row.task), initial, entry: Number(row.entry), created: String(row.created) }
  }

  function prior(report: number) {
    const row = db.prepare(`SELECT f.report, d.purpose, a.status FROM automatic_followups f
      JOIN dispatch_log d ON d.action=f.action JOIN action_requests a ON a.id=f.action
      WHERE f.task=(SELECT task FROM task_events WHERE report=?)`).get(report)
    if (!row) return
    if (row.status !== 'done') return '跟进未确认送达，请核对回执，未自动重试。'
    return row.report === report ? notes[row.purpose as FollowUp] : '原任务已自动跟进过，如需继续请决定。'
  }

  function recovered(report: number) {
    const row = db.prepare('SELECT summary FROM automatic_followups WHERE report=?').get(report)
    if (row) return prior(report) + String(row.summary)
  }

  async function follow(report: number, purpose: FollowUp, signal: AbortSignal, summary = ''): Promise<string> {
    signal.throwIfAborted()
    if (!Object.hasOwn(notes, purpose)) return check
    const previous = prior(report)
    if (previous) return previous
    const original = origin(report)
    if (!original) return check
    const { task, initial, entry, created } = original
    const context = `原项目 ${initial.project}，原委托派发时间 ${created} UTC。仅供核对原任务，不改变范围。`
    const id = randomUUID()
    const receipt = initial.address.startsWith('direct:') ? '' :
      ` 请用结构化回报，taskId 填 ${task}，eventId 填 ${id}。`
    const text = followUpText(task, purpose, context) + receipt
    if (actionRisk('send', text)) return check
    const snapshot = await prepare({ kind: 'send', project: initial.project, text })
    signal.throwIfAborted()
    if (snapshot.kind !== 'send' || snapshot.text !== text || initial.project !== snapshot.project ||
        initial.address !== snapshot.address || initial.bindingVersion !== snapshot.bindingVersion ||
        initial.machine !== snapshot.machine || initial.cwd !== snapshot.cwd || initial.createdMs !== snapshot.createdMs ||
        initial.boundCreatedMs !== snapshot.boundCreatedMs) return check

    db.exec('BEGIN IMMEDIATE')
    try {
      // Discovery can take seconds. Recheck revocation, supersession, concurrent
      // manual follow-ups and the one-per-task budget before reserving delivery.
      const duplicate = db.prepare(`SELECT 1 FROM dispatch_log d JOIN action_requests a ON a.id=d.action
        WHERE d.task=? AND d.purpose<>'dispatch' AND (d.purpose=? OR a.status IN ('done','pending','running','unknown'))`)
        .get(task, purpose)
      if (prior(report) || duplicate || origin(report)?.task !== task) {
        db.exec('ROLLBACK')
        return '原任务已跟进或状态已变化，未重复发信。'
      }
      snapshot.confirmation = { level: 'direct' }
      db.prepare('INSERT INTO automatic_followups VALUES (?,?,?,?)').run(task, report, id, summary.slice(0, 1200))
      db.prepare("INSERT INTO action_requests VALUES (?,?,'running',NULL)").run(id, JSON.stringify(snapshot))
      db.prepare('INSERT INTO dispatch_log(action,task,request,entry,purpose) VALUES (?,?,?,?,?)')
        .run(id, task, randomUUID(), entry, purpose)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    const result = await deliver(id, { ...snapshot, dispatchId: id })
    return result.status === 'done' ? notes[purpose] : '跟进未确认送达，请核对回执，未自动重试。'
  }
  return { follow, recovered }
}
