import { createHash } from 'node:crypto'

// The digest detects conflicting uses of an explicit key. It is never a deduplication key.
const fingerprint = (kind, body) => createHash('sha256').update(JSON.stringify([kind, body])).digest('hex')

export function deliveryLedger(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_receipts (
      source TEXT, channel TEXT, event TEXT, report INTEGER UNIQUE, digest TEXT,
      PRIMARY KEY(source,channel,event));
    CREATE TABLE IF NOT EXISTS report_reads(report INTEGER PRIMARY KEY, acknowledged INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox_checks(report INTEGER PRIMARY KEY, due INTEGER NOT NULL, summary TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS checks_due ON inbox_checks(due)`)
  const actions = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='automatic_followups'").get()
  function disposition(report) {
    const row = db.prepare(`SELECT e.task,e.state AS review,n.id AS notification,r.kind,r.reply IS NOT NULL AS answered
      FROM reports r LEFT JOIN task_events e ON e.report=r.id LEFT JOIN notifications n ON n.reportId=r.id
      WHERE r.id=?`).get(report)
    if (row && !row.notification)
      row.notification = db.prepare('SELECT notification FROM notification_merges WHERE report=?').get(report)?.notification ?? null
    if (row?.task && actions()) {
      const action = db.prepare(`SELECT f.action,a.status AS receipt FROM automatic_followups f
        JOIN action_requests a ON a.id=f.action WHERE f.report=?`).get(report)
      if (action) Object.assign(row, action)
    }
    return row
  }
  function details(report) {
    const row = db.prepare(`SELECT r.id,r.lead,r.kind,r.body,r.created,q.mechanism,q.event,q.received,q.state,
      q.attempts,q.due,q.lease,q.processed,q.result,q.error,n.shown,a.acknowledged,c.due AS checkDue
      FROM reports r LEFT JOIN inbox_queue q ON q.report=r.id LEFT JOIN notifications n ON n.reportId=r.id
      LEFT JOIN report_reads a ON a.report=r.id LEFT JOIN inbox_checks c ON c.report=r.id WHERE r.id=?`).get(report)
    if (!row) return null
    const history = db.prepare(`SELECT id,started,ended,outcome,error FROM inbox_attempts
      WHERE report=? ORDER BY id DESC LIMIT 20`).all(report)
    return { ...row, ...disposition(report), history, result: row.result && JSON.parse(row.result) }
  }
  function notice(report, summary) {
    db.prepare(`INSERT INTO notifications(reportId,project,taskId,status,summary,identity)
      SELECT id,lead,'收件箱','notice',?, 'inbox/' || id FROM reports WHERE id=?
      ON CONFLICT(reportId) DO NOTHING`).run(summary, report)
  }
  // Only called inside the fenced completion transaction. No asynchronous work or external handles.
  function arrange(_db, job, result) {
    if (result.next === 'notify') notice(job.report, result.summary)
    if (result.next === 'check') db.prepare('INSERT INTO inbox_checks VALUES (?,?,?)')
      .run(job.report, result.due, result.summary)
  }
  function tick(now = Date.now()) {
    const due = db.prepare('SELECT report FROM inbox_checks WHERE due<=? LIMIT 1')
    if (!due.get(now)) return 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const checks = db.prepare('DELETE FROM inbox_checks WHERE report IN (SELECT report FROM inbox_checks WHERE due<=? ORDER BY due LIMIT 16) RETURNING *').all(now)
      for (const check of checks) notice(check.report, '到期请复查。' + check.summary)
      db.exec('COMMIT')
      return checks.length
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  return { details, disposition, arrange, tick,
    failures: () => db.prepare(`SELECT report,source,error FROM inbox_queue WHERE state='Failed' ORDER BY report LIMIT 50`).all(),
    read(report) {
      db.prepare('INSERT OR IGNORE INTO report_reads SELECT id,? FROM reports WHERE id=?').run(Date.now(), report)
      return Boolean(db.prepare('SELECT 1 FROM report_reads WHERE report=?').get(report))
    },
    duplicate(source, key, kind, body) {
      const row = db.prepare('SELECT report,digest FROM report_receipts WHERE source=? AND channel=? AND event=?').get(source, ...key)
      if (row && row.digest !== fingerprint(kind, body)) throw Object.assign(Error('同一事件号的内容不一致，请核对原回执'), { code: 'invalid_input' })
      return row?.report
    },
    remember(source, key, report, kind, body) {
      db.prepare('INSERT INTO report_receipts VALUES(?,?,?,?,?)').run(source, ...key, report, fingerprint(kind, body))
    },
  }
}
