import { planManager } from './plan-manager.js'
import { deliveryQueue } from './delivery-queue.js'
import { metrics, rejected, gap } from './delivery-metrics.js'
import { deliveryLedger } from './delivery-ledger.js'
import { DatabaseSync } from 'node:sqlite'
import { taskEvents } from './task-events.ts'
import { taskNotifications } from './task-notifications.js'
import { automation } from './automation.js'
import { projects } from './projects.js'
import { join } from 'node:path'

export function inbox(dir, runHerdr, clock) {
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
  db.exec(`CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY, lead TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, reply TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS event_senders(report INTEGER PRIMARY KEY, receipt TEXT, terminal TEXT)`)
  const registry = projects(db, runHerdr)
  const plans = planManager(db, registry, clock)
  const events = taskEvents(db)
  const notifications = taskNotifications(db, events)
  const queue = deliveryQueue(db, notifications.ingest)
  const ledger = deliveryLedger(db)
  function report(lead, kind, body, receipt, terminal, delivery = {}) {
    if (!lead || !['info', 'ask'].includes(kind) || !body.trim())
      throw Error('用法 report <Lead> info|ask <内容>')
    const outer = !db.isTransaction
    const mechanism = delivery.mechanism ?? 'direct'
    const key = receipt ? ['receipt', receipt] : delivery.event && mechanism === 'direct' ? ['report', delivery.event] : null
    db.exec(outer ? 'BEGIN IMMEDIATE' : 'SAVEPOINT insert_report')
    const commit = () => db.exec(outer ? 'COMMIT' : 'RELEASE insert_report')
    try {
      if (key) {
        const existing = ledger.duplicate(lead, key, kind, body)
        if (existing) {
          commit()
          return existing
        }
      }
      const before = notifications.watermark()
      let id
      const structured = !delivery.event && body.trimStart().startsWith('{') && /"(taskId|eventId|kind)"\s*:/.test(body)
      if (structured) {
        // Preserve insertion order when legacy and structured writers interleave.
        notifications.ingest()
        id = events.structured(lead, kind, body, receipt, terminal)
      } else {
        id = db.prepare('INSERT INTO reports (lead, kind, body) VALUES (?, ?, ?)')
          .run(lead, kind, receipt ? `[直连 ${receipt}] ${body}` : body).lastInsertRowid
        if (receipt) db.prepare('INSERT INTO direct_reports VALUES (?,?)').run(id, receipt)
        if (key) ledger.remember(lead, key, id, kind, body)
        if (kind === 'ask') notifications.ingest()
      }
      // A replay cannot upgrade an unverified report by resubmitting its id.
      if (id > before && (receipt || terminal))
        db.prepare('INSERT INTO event_senders VALUES (?,?,?)').run(id, receipt ?? null, terminal ?? null)
      if (id > before) {
        if (structured && key) ledger.remember(lead, key, id, kind, body)
        const event = db.prepare('SELECT event FROM task_events WHERE report=?').get(id)?.event
        queue.enqueue(id, { source: lead, mechanism, event: delivery.event ?? event ?? receipt ?? null })
      }
      commit()
      return id
    } catch (error) {
      if (db.isTransaction) db.exec(outer ? 'ROLLBACK' : 'ROLLBACK TO insert_report; RELEASE insert_report')
      if (outer && error.code === 'inbox_busy') rejected(db, lead)
      throw error
    }
  }
  return {
    registry, report, notifications, events, queue, ledger, plans,
    publishPlan(event, body) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (plans.ack(event.key)) {
          const id = report(event.project, 'info', body, null, null, { mechanism: event.source === 'manual' ? 'manual' : 'timer', event: event.key })
          db.prepare(`INSERT INTO notifications(reportId,project,taskId,status,summary,identity)
            VALUES (?,?,?,'notice',?,?)`).run(id, event.project, '/daily-note', body, 'plan/' + event.key)
        }
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        if (error.code === 'inbox_busy') rejected(db, event.project)
        throw error
      }
    },
    metrics: () => ({ ...metrics(db), failed: ledger.failures() }), gap: project => gap(db, project),
    ...automation(db, registry, report),
    pending: () => db.prepare(`SELECT r.*, e.state FROM reports r LEFT JOIN task_events e ON e.report=r.id
      WHERE r.kind='ask' AND r.reply IS NULL AND (e.state IS NULL OR e.state<>'obsolete') ORDER BY r.id`)
      .all().flatMap(({ state, ...row }) => !state ? [row] : events.active(row.id) ? [{ ...row, taskEvent: true }] : []),
    recent: () => db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT 20').all(),
    reply(id, body) {
      if (typeof body !== 'string' || !body.trim())
        throw Object.assign(Error('请提供非空回复'), { code: 'invalid_input' })
      db.exec('BEGIN IMMEDIATE')
      try {
        const linked = db.prepare('SELECT 1 FROM task_events WHERE report=?').get(id)
        const saved = (!linked || events.active(id)) &&
          db.prepare("UPDATE reports SET reply=? WHERE id=? AND kind='ask' AND reply IS NULL").run(body, id)
        if (!saved || !saved.changes) throw Object.assign(Error('该编号已不在待决列表'), { code: 'not_pending' })
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    },
    replies(lead) {
      if (!lead) throw Error('用法 replies <Lead>')
      return db.prepare('SELECT * FROM reports WHERE lead=? AND reply IS NOT NULL ORDER BY id').all(lead)
    },
    close: () => db.close(),
  }
}
