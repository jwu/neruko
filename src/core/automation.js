export function automation(db, projects, report) {
  db.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
    project TEXT REFERENCES projects(name), topic TEXT, kind TEXT, PRIMARY KEY(project,topic));
    CREATE TABLE IF NOT EXISTS deliveries (
    project TEXT, topic TEXT, event TEXT, PRIMARY KEY(project,topic,event));
    CREATE TABLE IF NOT EXISTS timers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT REFERENCES projects(name),
    due INTEGER NOT NULL, period INTEGER NOT NULL, body TEXT NOT NULL)`)
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) { db.exec('ROLLBACK'); throw error }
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
  function emit({ project, topic, id, body }) {
    if (![project, id, body].every(x => typeof x === 'string' && x.trim()) || id.length > 256) throw Error('需要 project、topic、id、body')
    projects.get(project)
    topicName(topic)
    return atomic(() => {
      const sub = db.prepare('SELECT kind FROM subscriptions WHERE project=? AND topic=?').get(project, topic)
      if (!sub) return { status: 'ignored' }
      const saved = db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?,?,?)').run(project, topic, id)
      if (!saved.changes) return { status: 'duplicate' }
      return { status: 'accepted', report: report(project, sub.kind, `[${topic}] ${body}`) }
    })
  }
  function schedule(project, due, period, body) {
    projects.get(project)
    if (!Number.isSafeInteger(due) || !Number.isSafeInteger(period) || period < 0 || !body.trim())
      throw Error('请指定有效时间和提醒内容')
    return db.prepare('INSERT INTO timers(project,due,period,body) VALUES (?,?,?,?)').run(project, due, period, body).lastInsertRowid
  }
  function tick(now = Date.now()) {
    return atomic(() => db.prepare('SELECT * FROM timers WHERE due<=? ORDER BY due').all(now).map(t => {
      const id = report(t.project, 'ask', `[提醒 #${t.id}] ${t.body}`)
      // Coalesce missed intervals and keep the original cadence.
      if (t.period) db.prepare('UPDATE timers SET due=? WHERE id=?').run(now + t.period - (now - t.due) % t.period, t.id)
      else db.prepare('DELETE FROM timers WHERE id=?').run(t.id)
      return id
    }))
  }
  return { subscriptions, subscribe, emit, schedule, tick,
    unsubscribe: (project, topic) => db.prepare('DELETE FROM subscriptions WHERE project=? AND topic=?').run(project, topic).changes,
    timers: () => db.prepare('SELECT * FROM timers ORDER BY due').all().map(t => ({ ...t, due: new Date(t.due).toISOString() })),
    cancel: id => db.prepare('DELETE FROM timers WHERE id=?').run(id).changes,
  }
}
