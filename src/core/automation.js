import { rejected } from './delivery-metrics.js'

const tickLimit = 32

export function automation(db, projects, report) {
  db.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
    project TEXT REFERENCES projects(name), topic TEXT, kind TEXT, PRIMARY KEY(project,topic));
    CREATE TABLE IF NOT EXISTS deliveries (
    project TEXT, topic TEXT, event TEXT, PRIMARY KEY(project,topic,event));
    CREATE TABLE IF NOT EXISTS delivery_receipts (
    project TEXT, topic TEXT, event TEXT, report INTEGER NOT NULL REFERENCES reports(id),
    conflicts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,topic,event));
    CREATE TABLE IF NOT EXISTS timer_cursor (id INTEGER PRIMARY KEY, project TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS timers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT REFERENCES projects(name),
    due INTEGER NOT NULL, period INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS timers_due ON timers(due);
    CREATE INDEX IF NOT EXISTS timers_source ON timers(project,due)`)
  function atomic(fn, source) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      if (source && error.code === 'inbox_busy') rejected(db, source)
      throw error
    }
  }
  function topicName(topic) {
    if (typeof topic !== 'string' || !/^[a-z][a-z0-9._-]{0,79}$/.test(topic)) throw Error('事件名无效')
  }
  const subscriptions = () => db.prepare('SELECT * FROM subscriptions ORDER BY project,topic').all()
  function subscribe(project, topic, kind = 'info') {
    projects.get(project)
    topicName(topic)
    if (!['info', 'ask'].includes(kind)) throw Error('请指定 info 或 ask')
    db.prepare('INSERT OR REPLACE INTO subscriptions VALUES (?,?,?)').run(project, topic, kind)
    return subscriptions()
  }
  function emit({ project, topic, id, body }, mechanism = 'subscription') {
    if (![project, id, body].every(x => typeof x === 'string' && x.trim()) || id.length > 256) throw Error('需要 project、topic、id、body')
    projects.get(project)
    topicName(topic)
    return atomic(() => {
      const sub = db.prepare('SELECT kind FROM subscriptions WHERE project=? AND topic=?').get(project, topic)
      if (!sub) return { status: 'ignored' }
      const text = `[${topic}] ${body}`
      const key = [project, topic, id]
      const saved = db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?,?,?)').run(...key)
      if (!saved.changes) {
        const prior = db.prepare(`SELECT report, body=? AS matched FROM delivery_receipts
          JOIN reports ON reports.id=report WHERE project=? AND topic=? AND event=?`).get(text, ...key)
        // Legacy writers stored only the key. Never infer a report from its text.
        if (!prior) return { status: 'duplicate' }
        if (prior.matched) return { status: 'duplicate', report: prior.report }
        db.prepare(`UPDATE delivery_receipts SET conflicts=conflicts+1
          WHERE project=? AND topic=? AND event=?`).run(...key)
        return { status: 'conflict', report: prior.report }
      }
      const number = report(project, sub.kind, text, null, null, { mechanism, event: id })
      db.prepare('INSERT INTO delivery_receipts(project,topic,event,report) VALUES (?,?,?,?)').run(...key, number)
      return { status: 'accepted', report: number }
    }, project)
  }
  function schedule(project, due, period, body) {
    projects.get(project)
    if (!Number.isSafeInteger(due) || !Number.isSafeInteger(period) || period < 0 || !body.trim())
      throw Error('请指定有效时间和提醒内容')
    return db.prepare('INSERT INTO timers(project,due,period,body) VALUES (?,?,?,?)').run(project, due, period, body).lastInsertRowid
  }
  function tick(now = Date.now()) {
    return atomic(() => {
      if (!db.prepare('SELECT 1 FROM timers WHERE due<=? LIMIT 1').get(now)) return []
      const next = db.prepare('SELECT * FROM timers WHERE project>? AND due<=? ORDER BY project,due,id LIMIT 1')
      let cursor = db.prepare('SELECT project FROM timer_cursor WHERE id=1').get()?.project ?? ''
      const ids = [], blocked = new Map()
      // A full project keeps its due time. Wrap after the last project and resume across ticks.
      for (let i = 0; i < tickLimit; i++) {
        const t = next.get(cursor, now) ?? next.get('', now)
        if (!t) break
        cursor = t.project
        if (blocked.has(cursor)) {
          if (blocked.get(cursor) === ids.length) break // Full round without progress.
          blocked.set(cursor, ids.length)
          continue
        }
        try {
          ids.push(report(cursor, 'ask', `[提醒 #${t.id}] ${t.body}`, null, null,
            { mechanism: 'timer', event: `${t.id}/${t.due}` }))
        } catch (error) {
          if (error.code !== 'inbox_busy') throw error
          blocked.set(cursor, ids.length)
          rejected(db, cursor)
          continue
        }
        // Coalesce missed intervals and keep the original cadence.
        if (t.period) db.prepare('UPDATE timers SET due=? WHERE id=?').run(now + t.period - (now - t.due) % t.period, t.id)
        else db.prepare('DELETE FROM timers WHERE id=?').run(t.id)
      }
      db.prepare('INSERT OR REPLACE INTO timer_cursor VALUES (1,?)').run(cursor)
      return ids
    })
  }
  return { subscriptions, subscribe, emit, schedule, tick,
    unsubscribe: (project, topic) => db.prepare('DELETE FROM subscriptions WHERE project=? AND topic=?').run(project, topic).changes,
    timers: () => db.prepare('SELECT * FROM timers ORDER BY due').all().map(t => ({ ...t, due: new Date(t.due).toISOString() })),
    cancel: id => db.prepare('DELETE FROM timers WHERE id=?').run(id).changes,
  }
}
