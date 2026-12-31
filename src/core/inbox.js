import { DatabaseSync } from 'node:sqlite'
import { taskNotifications } from './task-notifications.js'
import { automation } from './automation.js'
import { projects } from './projects.js'
import { join } from 'node:path'

export function inbox(dir, runHerdr) {
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
  db.exec(`CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY, lead TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, reply TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
  )`)
  const registry = projects(db, runHerdr)
  function report(lead, kind, body) {
    if (!lead || !['info', 'ask'].includes(kind) || !body.trim())
      throw Error('用法 report <Lead> info|ask <内容>')
    return db.prepare('INSERT INTO reports (lead, kind, body) VALUES (?, ?, ?)')
      .run(lead, kind, body).lastInsertRowid
  }
  return {
    registry, report, notifications: taskNotifications(db), ...automation(db, registry, report),
    pending: () => db.prepare("SELECT * FROM reports WHERE kind='ask' AND reply IS NULL ORDER BY id").all(),
    recent: () => db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT 20').all(),
    reply(id, body) {
      if (typeof body !== 'string' || !body.trim())
        throw Object.assign(Error('请提供非空回复'), { code: 'invalid_input' })
      const saved = db.prepare("UPDATE reports SET reply=? WHERE id=? AND kind='ask' AND reply IS NULL").run(body, id)
      if (!saved.changes) throw Object.assign(Error('该编号已不在待决列表'), { code: 'not_pending' })
    },
    replies(lead) {
      if (!lead) throw Error('用法 replies <Lead>')
      return db.prepare('SELECT * FROM reports WHERE lead=? AND reply IS NOT NULL ORDER BY id').all(lead)
    },
    close: () => db.close(),
  }
}
