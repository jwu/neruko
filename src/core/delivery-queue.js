import { randomUUID } from 'node:crypto'
import { admit, installMetrics } from './delivery-metrics.js'

const batchSize = 8, batchBytes = 64 * 1024, sourceBytes = 32 * 1024
const leaseMs = 90_000, maxAttempts = 5
const owned = `report=? AND state='Processing' AND token=? AND lease>?`

function candidates(info, ask, lastKind) {
  if (!info.length) return ask
  if (!ask.length) return info
  // Alternate even when the byte budget only allows one item at a time.
  const askFirst = lastKind ? lastKind === 'info' : ask[0].report < info[0].report
  return askFirst ? [ask[0], info[0]] : [info[0], ask[0]]
}

export function deliveryQueue(db, beforeClaim) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_queue(
    report INTEGER PRIMARY KEY, source TEXT NOT NULL, mechanism TEXT NOT NULL, event TEXT,
    received INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    token TEXT, lease INTEGER, due INTEGER, processed INTEGER, result TEXT, error TEXT,
    deferrals INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS inbox_ready ON inbox_queue(source,kind,report) WHERE state IN ('Pending','Retry');
    CREATE INDEX IF NOT EXISTS inbox_leases ON inbox_queue(lease) WHERE state='Processing';
    CREATE TABLE IF NOT EXISTS inbox_attempts(id INTEGER PRIMARY KEY, report INTEGER NOT NULL, token TEXT UNIQUE,
      started INTEGER NOT NULL, ended INTEGER, outcome TEXT NOT NULL, error TEXT);
    CREATE INDEX IF NOT EXISTS inbox_attempt_history ON inbox_attempts(report,id);
    CREATE TABLE IF NOT EXISTS inbox_rotation(source TEXT PRIMARY KEY, turn INTEGER UNIQUE, last_kind TEXT)`)
  installMetrics(db)

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }

  // The caller owns the transaction that inserts the original report.
  function enqueue(report, { source, mechanism, event }, now = Date.now()) {
    const { kind } = db.prepare('SELECT kind FROM reports WHERE id=?').get(report)
    admit(db, source, now, kind)
    db.prepare(`INSERT INTO inbox_queue(report,source,mechanism,event,received,state,kind)
      VALUES(?,?,?,?,?,'Pending',?)`).run(report, source, mechanism, event ?? null, now, kind)
    db.prepare(`INSERT OR IGNORE INTO inbox_rotation(source,turn)
      VALUES(?,(SELECT coalesce(max(turn),0)+1 FROM inbox_rotation))`).run(source)
  }

  function claim(now = Date.now()) {
    return transaction(() => {
      // Source processes may have appended legacy reports since the last Host wake.
      beforeClaim?.()
      db.prepare(`UPDATE inbox_attempts SET ended=q.lease,
        outcome=CASE WHEN q.attempts>=? THEN 'Failed' ELSE 'Retry' END,error='lease_expired'
        FROM inbox_queue q WHERE q.state='Processing' AND q.lease<=? AND inbox_attempts.token=q.token`)
        .run(maxAttempts, now)
      db.prepare(`UPDATE inbox_queue SET state=CASE WHEN attempts>=? THEN 'Failed' ELSE 'Retry' END,
        token=NULL, lease=NULL, error='lease_expired', deferrals=0 WHERE state='Processing' AND lease<=?`)
        .run(maxAttempts, now)
      const reviewed = db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_events'").get()
        ? `AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.report=q.report AND e.state IN ('queued','running'))` : ''
      const ready = `q.state IN ('Pending','Retry') AND (q.due IS NULL OR q.due<=?) ${reviewed}`
      const sources = db.prepare(`SELECT source,last_kind FROM inbox_rotation s WHERE EXISTS
        (SELECT 1 FROM inbox_queue q WHERE q.source=s.source AND ${ready}) ORDER BY turn LIMIT ?`).all(now, batchSize)
      const oldest = db.prepare(`SELECT q.report,q.kind,octet_length(r.body) AS bytes FROM inbox_queue q
        JOIN reports r ON r.id=q.report WHERE q.source=? AND q.kind=? AND ${ready} ORDER BY q.report LIMIT 2`)
      const take = db.prepare(`UPDATE inbox_queue SET state='Processing',attempts=attempts+1,token=?,lease=?,due=NULL
        WHERE report=? RETURNING *, (SELECT body FROM reports WHERE id=?) AS body`)
      const record = db.prepare(`INSERT INTO inbox_attempts(report,token,started,outcome) VALUES(?,?,?,'Processing')`)
      const rotate = db.prepare(`UPDATE inbox_rotation SET turn=(SELECT max(turn)+1 FROM inbox_rotation),
        last_kind=? WHERE source=?`)
      const jobs = []
      let bytes = 0
      for (const { source, last_kind } of sources) {
        const info = oldest.all(source, 'info', now), ask = oldest.all(source, 'ask', now)
        const start = jobs.length
        let used = 0
        for (const item of candidates(info, ask, last_kind)) {
          if (jobs.length > start && used + item.bytes > sourceBytes) break
          if (jobs.length && (bytes + item.bytes > batchBytes || item.bytes > sourceBytes)) break
          const token = randomUUID()
          jobs.push(take.get(token, now + leaseMs, item.report, item.report))
          record.run(item.report, token, now)
          bytes += item.bytes
          used += item.bytes
          if (jobs.length === batchSize || bytes >= batchBytes || used > sourceBytes) break
        }
        // Leave a blocked source at the front so a large message gets its own batch.
        if (jobs.length === start) break
        rotate.run(jobs.at(-1).kind, source)
        if (jobs.length === batchSize || bytes >= batchBytes || used > sourceBytes) break
      }
      return jobs
    })
  }

  function settle(job, now, fields, params, arrange) {
    if (!Number.isSafeInteger(job?.report) || typeof job.token !== 'string') return false
    return transaction(() => {
      const saved = db.prepare(`UPDATE inbox_queue SET token=NULL,lease=NULL,${fields}
        WHERE ${owned} RETURNING state,error`).get(...params, job.report, job.token, now)
      if (!saved) return false
      db.prepare('UPDATE inbox_attempts SET ended=?,outcome=?,error=? WHERE token=?')
        .run(now, saved.state, saved.error, job.token)
      if (arrange?.()?.then) throw Error('后续工作必须同步保存')
      return true
    })
  }

  function complete(job, result, arrange = () => {}, now = Date.now()) {
    if (result == null) return false
    return settle(job, now, `state='Processed',processed=?,result=?,error=NULL,deferrals=0`,
      [now, JSON.stringify(result)], () => arrange(db, job, result))
  }

  function fail(job, error, now = Date.now()) {
    const code = error?.code ?? error
    const reason = ['invalid_result', 'persist_failed'].includes(code) ? code : 'processing_failed'
    return settle(job, now, `error=?,deferrals=0,state=CASE WHEN attempts>=? THEN 'Failed' ELSE 'Retry' END,
      due=CASE WHEN attempts<? THEN ? + 1000*(1 << (attempts-1)) END`, [reason, maxAttempts, maxAttempts, now])
  }

  function defer(job, now = Date.now()) {
    return settle(job, now, `state='Retry',error='service_unavailable',attempts=attempts-1,
      deferrals=deferrals+1,due=? + min(300000,1000*(1 << min(deferrals,9)))`, [now])
  }

  function retry(report, now = Date.now()) {
    return transaction(() => {
      const row = db.prepare(`SELECT source,kind FROM inbox_queue
        WHERE report=? AND state='Failed' AND result IS NULL`).get(report)
      if (!row) return false
      admit(db, row.source, now, row.kind)
      db.prepare("UPDATE inbox_queue SET state='Retry',attempts=0,due=?,error=NULL WHERE report=?").run(now, report)
      return true
    })
  }
  return { enqueue, claim, complete, fail, defer, retry }
}
