import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inbox } from '../src/core/inbox.js'

const event = { project: 'demo', topic: 'ci.failed', id: 'build-17', body: '构建失败' }
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-receive-'))
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  let box = inbox(dir)
  t.after(() => { box.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  box.registry.register('demo', 'local', '/tmp/demo')
  box.subscribe('demo', event.topic)
  return { box, db, reopen() { box.close(); return box = inbox(dir) } }
}

test('订阅重开复用原回报，同键异文持久记录，退订后不核对原键', t => {
  const { box, db, reopen } = setup(t)
  const { report } = box.emit({ ...event, mechanism: 'hook' })
  const second = reopen()
  assert.deepEqual(second.emit(event), { status: 'duplicate', report })
  const changed = { ...event, body: '其他内容' }
  assert.deepEqual(second.emit(changed), { status: 'conflict', report })
  second.unsubscribe(event.project, event.topic)
  assert.deepEqual(second.emit(changed), { status: 'ignored' })
  assert.deepEqual(reopen().recent().map(r => r.body), ['[ci.failed] 构建失败'])
  assert.equal(db.prepare('SELECT conflicts FROM delivery_receipts').get().conflicts, 1)
  assert.deepEqual(db.prepare('SELECT report,source,mechanism,event FROM inbox_queue').all().map(r => ({ ...r })),
    [{ report, source: 'demo', mechanism: 'subscription', event: event.id }])
})

test('旧版三列去重记录不推断关联，也不重放', t => {
  const { db, reopen } = setup(t)
  db.exec(`DROP TABLE IF EXISTS delivery_receipts;
    INSERT INTO deliveries VALUES ('demo','ci.failed','build-17');
    INSERT INTO reports(lead,kind,body) VALUES ('demo','info','[ci.failed] 构建失败')`)
  assert.deepEqual(reopen().emit(event), { status: 'duplicate' })
  assert.equal(db.prepare('SELECT count(*) n FROM inbox_queue').get().n, 0)
})

test('入队失败回滚原件和去重键，再投可接收', t => {
  const { db, box } = setup(t)
  db.exec(`CREATE TRIGGER reject_queue BEFORE INSERT ON inbox_queue BEGIN SELECT RAISE(ABORT, 'stop'); END`)
  assert.throws(() => box.emit(event), /stop/)
  assert.deepEqual(box.recent(), [])
  db.exec('DROP TRIGGER reject_queue')
  assert.equal(box.emit(event).status, 'accepted')
})

test('订阅容量不足只记一次拒收，释放后沿用原键，满载时仍可查回执', t => {
  const { db, box } = setup(t)
  db.exec(`INSERT INTO inbox_load(source,active) VALUES ('demo',10000)`)
  assert.throws(() => box.emit(event), { code: 'inbox_busy', retryable: true })
  assert.deepEqual(box.recent(), [])
  assert.equal(db.prepare('SELECT rejected FROM inbox_load').get().rejected, 1)
  db.exec('UPDATE inbox_load SET active=9999')
  const { report } = box.emit(event)
  assert.deepEqual(box.emit(event), { status: 'duplicate', report })
  assert.equal(db.prepare('SELECT rejected FROM inbox_load').get().rejected, 1)
})

test('单来源拥塞保留到期项，其他来源可触发，每轮限制总数', t => {
  const { db, box } = setup(t)
  box.registry.register('other', 'local', '/tmp/other')
  for (let i = 0; i < 40; i++) box.schedule('demo', 1000, 0, '一次')
  const id = box.schedule('other', 2000, 1000, '周期')
  db.exec(`INSERT INTO inbox_load(source,active) VALUES ('demo',10100)`)
  assert.equal(box.tick(9500).length, 1)
  assert.equal(db.prepare(`SELECT rejected FROM inbox_load WHERE source='demo'`).get().rejected, 1)
  db.exec(`UPDATE inbox_load SET active=0 WHERE source='demo'`)
  assert.equal(box.timers().length, 41)
  assert.equal(Date.parse(box.timers().find(row => row.id === id).due), 10000)
  assert.equal(db.prepare('SELECT mechanism FROM inbox_queue').get().mechanism, 'timer')
  assert.equal(box.tick(9500).length, 32)
  assert.equal(box.tick(9500).length, 8)
})

test('定时提醒重开后从上一轮未覆盖的来源继续', t => {
  const { box, db, reopen } = setup(t)
  for (let i = 0; i < 33; i++) {
    const project = `demo${String(i).padStart(2, '0')}`
    box.registry.register(project, 'local', `/tmp/${project}`)
    box.schedule(project, 1000, 0, '第一次')
    box.schedule(project, 2000, 0, '第二次')
  }
  const source = db.prepare('SELECT source FROM inbox_queue WHERE report=?')
  const first = box.tick(2000)
  assert.equal(new Set(first.map(id => source.get(id).source)).size, 32)
  const second = reopen().tick(2000)
  assert.equal(source.get(second[0]).source, 'demo32')
})
