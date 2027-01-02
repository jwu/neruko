import { leadingLabels, scopeLabels } from './task-scope.js'
import { taskBriefs } from './task-briefs.js'
import { legacyOutcome } from './task-event.ts'
import { reportSummary } from './report-summary.js'

// Keep human task numbers separate from dispatch authority and delivery receipts.
function labels(text) {
  const ids = new Set()
  for (const [, prefix, first, last] of text.matchAll(/(?<![\w-])([A-Z][A-Z0-9]{0,19}-)(\d{1,8})(?!\w)(?:\s*(?:～|~|至|–|—)\s*\1(\d{1,8})(?!\w))?/g)) {
    ids.add(prefix + first)
    if (last && +last >= +first && +last - +first <= 100) {
      for (let n = +first + 1; n <= +last; n++) ids.add(prefix + String(n).padStart(first.length, '0'))
    }
    if (ids.size >= 200) break
  }
  return scopeLabels(ids, text)
}

export function taskNotifications(db, events) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracked_sends (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, direct TEXT,
      labels TEXT NOT NULL, cursor INTEGER NOT NULL, completed INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS tracked_project ON tracked_sends(project, cursor);
    CREATE TABLE IF NOT EXISTS send_evidence (
      action TEXT PRIMARY KEY, project TEXT, text TEXT, address TEXT, version INTEGER, tracked INTEGER UNIQUE);
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, reportId INTEGER UNIQUE, project TEXT, taskId TEXT,
      status TEXT, summary TEXT, shown INTEGER DEFAULT 0, identity TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS notification_merges (report INTEGER PRIMARY KEY, notification INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS unread_notifications ON notifications(shown,id)`)
  const watermark = () => db.prepare('SELECT coalesce(max(id),0) AS id FROM reports').get().id
  function track({ project, text, actionId, bindingVersion, address }, receipt, cursor) {
    const parent = events.parent(actionId)
    const original = parent && db.prepare('SELECT task,labels FROM tracked_sends WHERE project=? AND task=?').get(project, parent)
    const task = original?.task ?? actionId ?? receipt.id ?? crypto.randomUUID()
    const ids = original?.labels ?? JSON.stringify(labels(text))
    db.exec('BEGIN IMMEDIATE')
    try {
      if (original) events.trackFollowUp(task, actionId, receipt.id ?? `herdr/${actionId}`)
      const tracked = db.prepare('INSERT INTO tracked_sends(project,task,direct,labels,cursor) VALUES (?,?,?,?,?)')
        .run(project, task, receipt.id ?? null, ids, cursor).lastInsertRowid
      if (actionId && receipt.sent === true && address && receipt.address === address && bindingVersion != null &&
          (!address.startsWith('direct:') || /^[a-f0-9-]{36}$/.test(receipt.id)))
        db.prepare('INSERT INTO send_evidence VALUES (?,?,?,?,?,?)')
          .run(actionId, project, text, receipt.address, bindingVersion, tracked)
      events.track(task, project, text, receipt.address, ids, bindingVersion)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    return task
  }
  function match(row) {
    const direct = row.body.match(/^\[直连 ([a-f0-9-]{36})\]\s*/)?.[0]
    if (row.body.trimStart().startsWith('{')) return
    const receipt = db.prepare('SELECT receipt FROM direct_reports WHERE report=?').get(row.id)
    if (direct && receipt?.receipt !== direct.trim().slice(4, -1)) return
    const body = row.body.slice(direct?.length ?? 0).trim()
    const header = body.match(/^[【\[]([^\]】\n]{1,180})[】\]]/)?.[1]
    const title = header ?? body.split(/[\n。:：]/, 1)[0].slice(0, 160)
    const leading = leadingLabels(body)
    if (!leading.length && !header && !direct && labels(title).length) return
    const ids = leading.length ? leading : header ? labels(title) : []
    const explicit = header?.match(/^(?:任务 )?([a-f0-9-]{36})$/)?.[1]
    const candidates = db.prepare('SELECT * FROM tracked_sends WHERE project=? AND cursor<? ORDER BY id DESC').all(row.lead, row.id)
    const tasks = new Map()
    for (const send of candidates) {
      if (direct) {
        if (direct.trim() !== `[直连 ${send.direct}]`) continue
      } else if (explicit) {
        if (explicit !== send.task) continue
      } else if (ids.length) {
        const assigned = JSON.parse(send.labels)
        if (!ids.some(id => assigned.includes(id))) continue
      } else if (header || send.completed) continue
      if (!tasks.has(send.task)) tasks.set(send.task, send)
    }
    if (tasks.size !== 1) return
    const matched = [...tasks.values()]
    const known = new Set(matched.flatMap(send => JSON.parse(send.labels)))
    if (ids.some(id => !known.has(id))) {
      if (!direct || known.size) return
      // A direct receipt can introduce a new number, never claim a sibling task.
      if (candidates.some(send => send.task !== matched[0].task &&
          JSON.parse(send.labels).some(id => ids.includes(id)))) return
    }
    if (direct && explicit && explicit !== matched[0].task) return
    const result = reportSummary({ kind: row.kind, body })
    if (!result) return
    // A receipt identifies the dispatch, but a multi-item dispatch also needs
    // an explicit child label. Never assign an unlabelled result to a sibling.
    if (known.size > 1 && !ids.length && !direct && !explicit) return
    const taskId = ids.length && /^[A-Z\d、，, ～~至–—-]+$/.test(title) ? title :
      (ids.length ? ids : known.size === 1 ? [...known] : []).join('、') || matched[0].task
    // A replay without an identifier must not be attributed to the next open task.
    const identified = direct || ids.length || explicit
    const follow = direct && db.prepare('SELECT action FROM followup_receipts WHERE receipt=?').get(receipt.receipt)
    // Explicit event retries already share a report id. Preserve slot 1 for
    // the anonymous-scope check in both the SQLite view and the brief reader.
    const stable = db.prepare("SELECT 1 FROM report_receipts WHERE report=? AND channel='report'").get(row.id)
    const owner = identified ? matched.map(s => s.task) : null
    const identity = follow ? 'follow/' + follow.action : stable ? JSON.stringify([row.lead, owner, row.id]) :
      JSON.stringify([row.lead, owner, ids, result.status, result.summary])
    const saved = db.prepare(`INSERT OR IGNORE INTO notifications(reportId,project,taskId,status,summary,identity)
      VALUES (?,?,?,?,?,?)`).run(row.id, row.lead, taskId, result.status, result.summary, identity)
    const task = matched[0].task
    if (!saved.changes) {
      const merged = db.prepare(`INSERT OR IGNORE INTO notification_merges(report,notification)
        SELECT ?,id FROM notifications WHERE identity=? AND reportId<>?`).run(row.id, identity, row.id)
      if (merged.changes && row.kind === 'ask') events.ignore(row.id, task, row.lead, 'ask')
      return
    }
    if (!db.prepare('SELECT 1 FROM task_origins WHERE task=?').get(task)) {
      if (result.status === 'completed') db.prepare('UPDATE tracked_sends SET completed=1 WHERE task=?').run(task)
      return
    }
    const kind = ({ completed: 'finish', decision: 'ask' })[result.status] ?? result.status
    const recorded = events.record(row.id, row.lead, direct ? 'direct' : 'report', {
      taskId: task, eventId: 'report/' + row.id, kind,
      result: body.slice(0, 16384), ...legacyOutcome(body),
    }, Boolean(identified), receipt?.receipt)
    if (!recorded) events.ignore(row.id, task, row.lead, kind)
  }
  function ingest() {
    const end = watermark()
    const start = db.prepare('SELECT min(cursor) AS id FROM tracked_sends').get().id
    if (start !== null && start < end) {
      db.exec('SAVEPOINT ingest_reports')
      try {
        for (const row of db.prepare('SELECT * FROM reports WHERE id>? AND id<=? ORDER BY id').iterate(start, end)) {
          if (!row.reply) match(row)
        }
        db.prepare('UPDATE tracked_sends SET cursor=? WHERE cursor<?').run(end, end)
        db.exec('RELEASE ingest_reports')
      } catch (error) { db.exec('ROLLBACK TO ingest_reports; RELEASE ingest_reports'); throw error }
    }
  }
  function unread() {
    return db.prepare(`SELECT n.id,n.reportId,n.project,n.taskId,n.status,n.summary,e.state,e.payload
      FROM notifications n JOIN reports r ON r.id=n.reportId LEFT JOIN task_events e ON e.report=r.id
      WHERE n.shown=0 AND r.reply IS NULL AND (e.state IS NULL OR e.state IN ('ready','fallback'))
      ORDER BY n.id LIMIT 20`).all().flatMap(({ state, payload, ...row }) => {
        if (!state) return [row]
        if (!events.active(row.reportId)) {
          db.prepare('UPDATE notifications SET shown=1 WHERE id=?').run(row.id)
          return []
        }
        const { deployment } = JSON.parse(payload)
        return [{ ...row, ...(state === 'ready' && { reviewed: true, deployment }) }]
      })
  }
  function acknowledge(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || !ids.every(id => Number.isSafeInteger(id) && id > 0))
      throw Object.assign(Error('无效的通知编号'), { code: 'invalid_input' })
    return db.prepare(`UPDATE notifications SET shown=1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids).changes
  }
  return { watermark, track, ingest, unread, acknowledge, briefs: taskBriefs(db, events) }
}
