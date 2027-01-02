import type { DatabaseSync } from 'node:sqlite'
import { installTaskScopes, scopeLabels, taskScope } from './task-scope.js'
import { parseTaskEvent, rolloutBlocker, type TaskEvent } from './task-event.ts'

type Origin = { task: string, project: string, request: string, labels: string }
type Source = 'direct' | 'report'
export type Review = TaskEvent & { source: Source, project: string, request: string }
const status = { finish: 'completed', blocked: 'blocked', failed: 'failed', ask: 'decision' }
const invalid = () => Object.assign(Error('请核对任务、事件编号、顺序和回报格式'), { code: 'invalid_input' })

// Only the Host owning the writer lock claims jobs. Other processes may append reports.
export function taskEvents(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_origins (
    task TEXT PRIMARY KEY, project TEXT NOT NULL, request TEXT NOT NULL, address TEXT NOT NULL,
    version INTEGER NOT NULL, labels TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_events (
    report INTEGER PRIMARY KEY, task TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL,
    event TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER, payload TEXT NOT NULL,
    state TEXT NOT NULL, UNIQUE(project,task,source,event));
    CREATE INDEX IF NOT EXISTS event_queue ON task_events(state,report);
    CREATE INDEX IF NOT EXISTS event_project_queue ON task_events(state,project,report) WHERE state='queued';
    CREATE INDEX IF NOT EXISTS event_order ON task_events(task,report);
    CREATE TABLE IF NOT EXISTS direct_reports(report INTEGER PRIMARY KEY, receipt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS followup_receipts(
      receipt TEXT PRIMARY KEY, action TEXT UNIQUE NOT NULL, report INTEGER UNIQUE)`)
  installTaskScopes(db)
  const hasDispatch = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='dispatch_log'").get()
  function origin(project: string, task: string) {
    if (hasDispatch() && db.prepare('SELECT 1 FROM dispatch_log WHERE task=? AND stopped IS NOT NULL').get(task)) return
    return db.prepare(`SELECT o.* FROM task_origins o JOIN projects p ON p.name=o.project
      LEFT JOIN binding_versions b ON b.name=p.name WHERE o.task=? AND o.project=? AND p.address=o.address
      AND coalesce(b.version,1)=o.version`).get(task, project) as Origin | undefined
  }
  function track(task: string, project: string, request: string, address: string, labels: string, version?: number) {
    db.prepare(`INSERT OR IGNORE INTO task_origins SELECT ?,name,?,address,?,? FROM projects WHERE name=? AND address=?`)
      .run(task, request, version ?? binding(project), labels, project, address)
  }
  function binding(project: string) {
    return Number(db.prepare('SELECT version FROM binding_versions WHERE name=?').get(project)?.version ?? 1)
  }
  function parent(action?: string) {
    if (action && hasDispatch()) return db.prepare('SELECT task FROM dispatch_log WHERE action=?').get(action)?.task as string | undefined
  }
  function trackFollowUp(task: string, action: string, receipt: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='automatic_followups'").get()) return
    db.prepare(`INSERT INTO followup_receipts(receipt,action) SELECT ?,action FROM automatic_followups
      WHERE task=? AND action=? AND NOT EXISTS (SELECT 1 FROM tracked_sends WHERE direct=?)`)
      .run(receipt, task, action, receipt)
  }
  function record(report: number, project: string, source: Source, event: TaskEvent, review = true, receipt?: string, originalId?: string) {
    const { taskId, eventId, kind, sequence } = event
    const task = origin(project, taskId)
    if (!task) return false
    const labels = scopeLabels(JSON.parse(task.labels), task.request)
    const scope = review ? taskScope(labels, originalId, event.result) : null
    // A verified follow-up gets one response, even for a completed child.
    const follow = receipt && db.prepare('SELECT action FROM followup_receipts WHERE receipt=?').get(receipt)
    if (follow) {
      if (!db.prepare(`SELECT 1 FROM automatic_followups f JOIN action_requests a ON a.id=f.action
        JOIN followup_receipts r ON r.action=f.action WHERE f.task=? AND f.action=? AND a.status='done' AND r.report IS NULL`)
        .get(taskId, follow.action)) return false
    } else if (scope !== null) {
      const prior = db.prepare(`SELECT max(e.sequence) FILTER (WHERE r.report IS NULL) AS seq,
        max(e.kind='finish' AND e.state<>'obsolete') AS finished FROM scoped_events e
        LEFT JOIN followup_receipts r ON r.report=e.report WHERE e.task=?
        AND e.scope IS ?`).get(taskId, scope)
      if ((prior?.seq != null && (!sequence || sequence <= Number(prior.seq))) || (prior?.finished && kind !== 'finish')) return false
    }
    const saved = db.prepare(`INSERT OR IGNORE INTO task_events VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(report, taskId, project, source, eventId, kind, sequence ?? null, JSON.stringify(event), review ? 'queued' : 'fallback')
    if (!saved.changes) return false
    if (follow) db.prepare('UPDATE followup_receipts SET report=? WHERE action=?').run(report, follow.action)
    if (kind === 'finish') {
      // A dispatch receipt alone cannot close a multi-item send. Keep the
      // legacy single-send cursor rule for unnumbered fallback notifications.
      if (scope !== null || labels.length < 2) db.prepare('UPDATE tracked_sends SET completed=1 WHERE task=?').run(taskId)
      if (scope !== null) db.prepare(`UPDATE task_events SET state='obsolete' WHERE report IN
        (SELECT report FROM scoped_events WHERE task=? AND report<>? AND kind<>'finish' AND scope=?)`).run(taskId, report, scope)
    }
    return true
  }
  // The direct receipt is supplied by the authenticated connection, never by message text.
  function structured(project: string, envelope: string, body: string, receipt?: string, terminal?: string) {
    const event = parseTaskEvent(body)
    if (!event || (receipt && receipt !== event.taskId) || (!receipt && (envelope === 'ask') !== (event.kind === 'ask'))) throw invalid()
    const source = receipt ? 'direct' : 'report'
    const ids = db.prepare(`SELECT DISTINCT task FROM tracked_sends WHERE project=? AND (task=? OR direct=?
      OR EXISTS (SELECT 1 FROM json_each(labels) WHERE value=?))`).all(project, event.taskId, event.taskId, event.taskId)
    if (ids.length !== 1) throw invalid()
    const originalId = event.taskId
    event.taskId = String(ids[0].task)
    const task = origin(project, event.taskId)
    if (!task) throw invalid()
    // A reserved response cannot fall back to an ordinary report or consume
    // the event id before hc has returned a successful transport receipt.
    const reserved = !receipt && db.prepare("SELECT 1 FROM sqlite_master WHERE name='automatic_followups'").get() &&
      db.prepare(`SELECT f.task, o.address, a.status, r.receipt FROM automatic_followups f
        JOIN task_origins o ON o.task=f.task JOIN action_requests a ON a.id=f.action
        LEFT JOIN followup_receipts r ON r.action=f.action WHERE f.action=?`).get(event.eventId)
    if (reserved && (reserved.task !== originalId || reserved.address !== terminal ||
        reserved.status !== 'done' || reserved.receipt !== 'herdr/' + event.eventId)) throw invalid()
    const labels: string[] = scopeLabels(JSON.parse(task.labels), task.request)
    const scope = taskScope(labels, originalId, event.result)
    if (labels.includes(originalId) && scope === null) throw invalid()
    const previous = db.prepare('SELECT report,payload,scope FROM scoped_events WHERE project=? AND task=? AND source=? AND event=?')
      .get(project, task.task, source, event.eventId)
    if (previous) {
      if (previous.payload !== JSON.stringify(event) || previous.scope !== scope) throw invalid()
      return Number(previous.report)
    }
    const kind = event.kind === 'ask' ? 'ask' : 'info'
    const report = Number(db.prepare('INSERT INTO reports(lead,kind,body) VALUES(?,?,?)').run(project, kind, body).lastInsertRowid)
    const response = reserved ? 'herdr/' + event.eventId : receipt
    if (!record(report, project, source, event, true, response, originalId)) throw invalid()
    const display = scope || (labels.length === 1 ? labels[0] : task.task)
    const summary = rolloutBlocker(project, event) || [event.result, ...event.options].join(' ').slice(0, 500)
    db.prepare('INSERT INTO notifications(reportId,project,taskId,status,summary,identity) VALUES(?,?,?,?,?,?)')
      .run(report, project, display, status[event.kind], summary, `event:${report}`)
    return report
  }
  function active(report: number) {
    const row = db.prepare(`SELECT e.task,e.project FROM task_events e JOIN reports r ON e.report=r.id
      WHERE e.report=? AND e.state<>'obsolete' AND r.reply IS NULL`).get(report)
    return !!row && !!origin(String(row.project), String(row.task))
  }
  // The single writer rotates across projects, starting with the oldest report.
  // Two ordered index seeks handle wraparound without sorting the whole queue.
  const eligible = `SELECT * FROM task_events WHERE state='queued'
    AND task NOT IN (SELECT value FROM json_each(?))
    AND task NOT IN (SELECT task FROM task_events WHERE state='running')`
  const oldest = db.prepare(`${eligible} ORDER BY report LIMIT 1`)
  const after = db.prepare(`${eligible} AND project>? ORDER BY project,report LIMIT 1`)
  const wrap = db.prepare(`${eligible} AND project<=? ORDER BY project,report LIMIT 1`)
  let lastProject: string | undefined
  function claim(busy: string[] = []): { report: number, input: Review } | undefined {
    const excluded = JSON.stringify(busy)
    for (let checked = 0; checked < 16; checked++) {
      const row = lastProject === undefined ? oldest.get(excluded)
        : after.get(excluded, lastProject) ?? wrap.get(excluded, lastProject)
      if (!row) return
      const report = Number(row.report), project = String(row.project)
      lastProject = project
      const task = origin(project, String(row.task))
      if (!task || !active(report)) {
        db.prepare("UPDATE task_events SET state='obsolete' WHERE report=?").run(report)
        continue
      }
      db.prepare("UPDATE task_events SET state='running' WHERE report=?").run(report)
      return { report, input: { ...JSON.parse(String(row.payload)), request: task.request, project, source: row.source } }
    }
  }
  function complete(report: number, summary?: string) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const state = !active(report) ? 'obsolete' : summary ? 'ready' : 'fallback'
      const changed = db.prepare("UPDATE task_events SET state=? WHERE report=? AND state='running'").run(state, report)
      if (changed.changes && state === 'ready' && summary) db.prepare('UPDATE notifications SET summary=? WHERE reportId=?')
        .run(summary.slice(0, 1200).toWellFormed(), report)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  return { track, trackFollowUp, parent, binding, record, structured, active, claim, complete,
    ignore(report: number, task: string, project: string, kind: string) {
      db.prepare("INSERT OR IGNORE INTO task_events VALUES (?,?,?,'report',?,?,NULL,?,'obsolete')")
        .run(report, task, project, 'ignored/' + report, kind, '{}')
    },
    recover() { db.exec("UPDATE task_events SET state='queued' WHERE state='running'") } }
}
