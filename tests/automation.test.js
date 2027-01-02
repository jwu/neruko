import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { inbox } from '../src/core/inbox.js'
import { webhook } from '../src/adapters/webhook.js'
import { eventReader } from '../src/adapters/herdr.js'
import { watchReceiver } from '../src/host/sources.js'
import { DatabaseSync } from 'node:sqlite'

test('Herdr 快照不触发，忽略其他会话，重绑后停止旧订阅', t => {
  const { box } = setup(t)
  t.after(() => box.close())
  const project = box.registry.register('blog', 'local', '/tmp/blog', 't7')
  box.subscribe('blog', 'hc.blocked', 'ask')
  const read = eventReader(box, project)
  read({ terminals: [{ address: 't7', cwd: project.cwd, created_ms: 100, status: { app: 'pi', state: 'blocked' } }] })
  const frame = terminal => ({ method: 'event', params: { type: 'status', terminal, seq: 12, data: { state: 'blocked' } } })
  read(frame('t8'))
  assert.equal(box.pending().length, 0)
  assert.equal(read(frame('t7')).status, 'accepted')
  assert.equal(read(frame('t7')).status, 'duplicate')
  box.registry.register('blog', 'local', '/tmp/blog', 't8')
  assert.throws(() => read(frame('t7')))
})

test('同项目重试去重，不同项目可复用来源 ID', t => {
  const { box } = setup(t)
  t.after(() => box.close())
  const sample = { topic: 'ci.failed', id: 'build-17', body: '构建失败' }
  for (const project of ['demo', 'other']) {
    box.registry.register(project, 'local', '/tmp/' + project)
    box.subscribe(project, sample.topic, 'ask')
  }
  const emit = project => box.emit({ ...sample, project }).status
  assert.equal(emit('demo'), 'accepted')
  assert.equal(emit('demo'), 'duplicate')
  assert.equal(emit('other'), 'accepted')
  assert.deepEqual(box.pending().map(row => row.lead), ['demo', 'other'])
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-events-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const box = inbox(dir)
  box.registry.register('blog', 'local', '/tmp/blog')
  return { box, dir }
}

test('watch 记录无法重放的拒收，继续接收下次事件，只处理容量错误', () => {
  const gaps = []
  const receiver = watchReceiver({
    gap: project => gaps.push(project),
    emit(event) {
      if (event.id === 'ok') return { status: 'accepted' }
      throw Object.assign(Error('rejected'), { code: event.id })
    },
  })
  receiver.emit({ project: 'demo', id: 'inbox_busy' })
  assert.equal(receiver.emit({ project: 'demo', id: 'ok' }).status, 'accepted')
  assert.throws(() => receiver.emit({ project: 'demo', id: 'other' }), /rejected/)
  assert.deepEqual(gaps, ['demo'])
})

test('Webhook 和本地事件共享去重记录，只有订阅者能决定优先级', async t => {
  const { box, dir } = setup(t)
  const token = 'test'.repeat(8)
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  t.after(() => db.close())
  const server = webhook(box.emit, token)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); box.close() })
  const event = { project: 'blog', topic: 'ci.failed', id: 'run-1', body: '测试失败', kind: 'info' }
  const post = (body, key = token) => fetch(`http://127.0.0.1:${server.address().port}/events`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  })
  assert.equal((await post(event, 'invalid')).status, 401)
  assert.equal((await post({})).status, 400)
  assert.equal((await post({ ...event, body: 'x'.repeat(66000) })).status, 413)
  assert.equal(box.emit(event).status, 'ignored')
  box.subscribe('blog', 'ci.failed', 'ask')
  db.exec(`INSERT INTO inbox_load(source,active) VALUES ('blog',10100)`)
  const busy = await post(event)
  assert.equal(busy.status, 503)
  assert.equal(busy.headers.get('retry-after'), '1')
  assert.deepEqual(await busy.json(), { code: 'inbox_busy', retryable: true })
  db.exec(`UPDATE inbox_load SET active=0 WHERE source='blog'`)
  const accepted = await (await post({ ...event, mechanism: 'direct' })).json()
  assert.equal(accepted.status, 'accepted')
  assert.deepEqual(box.emit(event), { status: 'duplicate', report: accepted.report })
  assert.deepEqual(await (await post({ ...event, body: '变化' })).json(), { status: 'conflict', report: accepted.report })
  assert.equal(db.prepare('SELECT mechanism FROM inbox_queue WHERE report=?').get(accepted.report).mechanism, 'hook')
  assert.equal(box.pending().length, 1)
  box.unsubscribe('blog', 'ci.failed')
  assert.equal(box.emit({ ...event, id: 'run-2' }).status, 'ignored')
  assert.equal(box.recent().length, 1)
})

test('重启补发一次，周期不漂移，多个进程轮询也不重复', t => {
  const { box, dir } = setup(t)
  box.schedule('blog', 1000, 0, '一次')
  const id = box.schedule('blog', 2000, 1000, '周期')
  box.close()
  const a = inbox(dir), b = inbox(dir)
  t.after(() => { a.close(); b.close() })
  assert.deepEqual(a.tick(999), [])
  assert.equal(a.tick(9500).length, 2)
  assert.equal(b.tick(9500).length, 0)
  assert.equal(Date.parse(b.timers()[0].due), 10000)
  assert.equal(b.tick(10000).length, 1)
  assert.equal(a.cancel(id), 1)
  assert.equal(a.tick(20000).length, 0)
  assert.equal(b.pending().length, 3)
})
