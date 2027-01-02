import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { inbox } from '../src/core/inbox.js'

function isolate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-migration-'))
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  let box
  function open() {
    box?.close()
    return box = inbox(dir)
  }
  t.after(() => { box?.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, db, open }
}

test('旧表升级与回退期间的写入保留原貌，恢复后只认领新版未处理项', t => {
  const { db, open } = isolate(t)
  // ede6611 writers insert directly into these tables without queue metadata.
  db.exec(`CREATE TABLE reports (id INTEGER PRIMARY KEY, lead TEXT NOT NULL, kind TEXT NOT NULL,
      body TEXT NOT NULL, reply TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE projects (name TEXT PRIMARY KEY, machine TEXT NOT NULL, cwd TEXT NOT NULL, address TEXT UNIQUE);
    CREATE TABLE subscriptions (project TEXT REFERENCES projects(name), topic TEXT, kind TEXT, PRIMARY KEY(project,topic));
    CREATE TABLE deliveries (project TEXT, topic TEXT, event TEXT, PRIMARY KEY(project,topic,event));
    CREATE TABLE timers (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT REFERENCES projects(name),
      due INTEGER NOT NULL, period INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE direct_reports(report INTEGER PRIMARY KEY, receipt TEXT NOT NULL);
    INSERT INTO projects VALUES ('demo','local','/tmp/demo',NULL);
    INSERT INTO subscriptions VALUES ('demo','ci','info');
    INSERT INTO deliveries VALUES ('demo','ci','old');
    INSERT INTO timers VALUES (1,'demo',60000,1000,'复查');
    INSERT INTO reports(lead,kind,body,reply) VALUES ('demo','ask','旧待决',NULL),
      ('demo','ask','旧问题','已答'),('demo','info','[直连 r1] 旧回报',NULL),('demo','info','[ci] 旧事件',NULL);
    INSERT INTO direct_reports VALUES (3,'r1')`)
  const history = db.prepare('SELECT * FROM reports ORDER BY id').all()
  const first = open()
  assert.deepEqual(first.queue.claim(), [])
  assert.deepEqual(first.emit({ project: 'demo', topic: 'ci', id: 'old', body: '旧事件' }), { status: 'duplicate' })
  const done = first.report('demo', 'info', '已处理')
  const [job] = first.queue.claim()
  assert.equal(job.report, done)
  assert.equal(first.queue.complete(job, { summary: '已核实' }), true)
  const waiting = first.report('demo', 'ask', '新版待决')
  db.exec(`INSERT INTO reports(lead,kind,body) VALUES ('demo','ask','回退期间待决')`)
  const second = open()
  assert.deepEqual(second.pending().map(r => r.body), ['旧待决', '新版待决', '回退期间待决'])
  assert.deepEqual(second.replies('demo'), [history[1]])
  assert.deepEqual(second.recent().slice(-4).reverse(), history)
  assert.deepEqual(second.subscriptions().map(r => [r.project, r.topic, r.kind]), [['demo', 'ci', 'info']])
  assert.deepEqual(second.timers(), [{ id: 1, project: 'demo', due: new Date(60000).toISOString(), period: 1000, body: '复查' }])
  assert.equal(db.prepare('SELECT receipt FROM direct_reports WHERE report=3').get().receipt, 'r1')
  assert.deepEqual(db.prepare('SELECT report,state FROM inbox_queue ORDER BY report').all().map(r => [r.report, r.state]),
    [[done, 'Processed'], [waiting, 'Pending']])
  assert.deepEqual(second.queue.claim().map(r => r.report), [waiting])
})

test('直接回报在回执丢失后按来源与事件号重投，无号同文各自保留', t => {
  const { open } = isolate(t)
  const send = (box, source, body) => box.report(source, 'info', body, null, null, { event: 'x' })
  const id = send(open(), 'demo', '原件')
  const box = open()
  assert.equal(send(box, 'demo', '原件'), id)
  assert.throws(() => send(box, 'demo', '异文'), { code: 'invalid_input' })
  const other = send(box, 'other', '原件')
  const a = box.report('demo', 'info', '原件')
  const b = box.report('demo', 'info', '原件')
  assert.equal(new Set([id, other, a, b]).size, 4)
  assert.deepEqual(box.recent().map(r => [r.id, r.body]), [b, a, other, id].map(n => [n, '原件']))
})

test('独立进程同时投递同号直接回报只保存一个原件和一项消费记录', async t => {
  const { dir, db, open } = isolate(t)
  const box = open()
  const module = new URL('../src/core/inbox.js', import.meta.url)
  const script = `import { inbox } from ${JSON.stringify(module.href)}
    const box = inbox(process.argv[1])
    console.log(box.report('demo', 'info', '原件', null, null, { event: 'x' }))
    box.close()`
  const send = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, dir])
  const results = await Promise.all([send(), send()])
  const [id, repeated] = results.map(r => Number(r.stdout.trim()))
  assert.equal(repeated, id)
  assert.deepEqual(box.recent().map(r => r.id), [id])
  assert.deepEqual(db.prepare('SELECT report FROM inbox_queue').all().map(r => r.report), [id])
})
