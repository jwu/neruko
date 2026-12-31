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
  return [...ids]
}

export function taskNotifications(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracked_sends (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, direct TEXT,
      labels TEXT NOT NULL, cursor INTEGER NOT NULL, completed INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS tracked_project ON tracked_sends(project, cursor);
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, reportId INTEGER UNIQUE, project TEXT, taskId TEXT,
      status TEXT, summary TEXT, shown INTEGER DEFAULT 0, identity TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS unread_notifications ON notifications(shown,id)`)
  const watermark = () => db.prepare('SELECT coalesce(max(id),0) AS id FROM reports').get().id
  function track({ project, text, actionId }, receipt, cursor) {
    const parent = text.match(/^\[任务 ([a-f0-9-]{36})\]/)?.[1]
    const original = parent && db.prepare('SELECT task,labels FROM tracked_sends WHERE project=? AND task=?').get(project, parent)
    const task = original?.task ?? actionId ?? receipt.id ?? crypto.randomUUID()
    db.prepare('INSERT INTO tracked_sends(project,task,direct,labels,cursor) VALUES (?,?,?,?,?)')
      .run(project, task, receipt.id ?? null, original?.labels ?? JSON.stringify(labels(text)), cursor)
  }
  function match(row) {
    const direct = row.body.match(/^\[直连 ([a-f0-9-]{36})\]\s*/)?.[0]
    const body = row.body.slice(direct?.length ?? 0).trim()
    const header = body.match(/^[【\[]([^\]】\n]{1,180})[】\]]/)?.[1]
    const title = header ?? body.split(/[\n。:：]/, 1)[0].slice(0, 160)
    const ids = labels(title)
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
    if (!tasks.size || (!ids.length && tasks.size !== 1)) return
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
    const taskId = ids.length && /^[A-Z\d、，, ～~至–—-]+$/.test(title) ? title :
      (ids.length ? ids : [...known]).join('、') || matched[0].task
    // A replay without an identifier must not be attributed to the next open task.
    const identified = direct || ids.length || explicit
    const identity = JSON.stringify([row.lead, identified ? matched.map(s => s.task) : null, ids, result.status, result.summary])
    const saved = db.prepare(`INSERT OR IGNORE INTO notifications(reportId,project,taskId,status,summary,identity)
      VALUES (?,?,?,?,?,?)`).run(row.id, row.lead, taskId, result.status, result.summary, identity)
    if (saved.changes && result.status === 'completed') for (const send of matched) {
      db.prepare('UPDATE tracked_sends SET completed=1 WHERE task=?').run(send.task)
    }
  }
  function unread() {
    const end = watermark()
    const start = db.prepare('SELECT min(cursor) AS id FROM tracked_sends').get().id
    if (start !== null && start < end) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of db.prepare('SELECT * FROM reports WHERE id>? AND id<=? ORDER BY id').iterate(start, end)) {
          if (!row.reply) match(row)
        }
        db.prepare('UPDATE tracked_sends SET cursor=? WHERE cursor<?').run(end, end)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    }
    return db.prepare(`SELECT id,reportId,project,taskId,status,summary FROM notifications WHERE shown=0 AND NOT EXISTS (
      SELECT 1 FROM reports WHERE reports.id=notifications.reportId AND reply IS NOT NULL) ORDER BY id LIMIT 20`).all()
  }
  function acknowledge(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || !ids.every(id => Number.isSafeInteger(id) && id > 0))
      throw Object.assign(Error('无效的通知编号'), { code: 'invalid_input' })
    return db.prepare(`UPDATE notifications SET shown=1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids).changes
  }
  return { watermark, track, unread, acknowledge }
}
