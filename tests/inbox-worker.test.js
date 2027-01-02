import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { inbox } from '../src/core/inbox.js'
import { deliveryQueue } from '../src/core/delivery-queue.js'
import { inboxWorker } from '../src/host/inbox-worker.js'
import { runtime } from '../src/host/runtime.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-test-'))
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  const box = inbox(dir)
  t.after(() => { db.close(); box.close(); rmSync(dir, { force: true, recursive: true }) })
  return { dir, db, box }
}
const proposal = (report, next = 'record') => ({ report, next, summary: '核对项目进度' })

test('INBOX-03 分批逐项提交，模型缺项、重复编号和伪操作隔离，失败可恢复', async t => {
  const { box } = setup(t)
  let time = Date.now(), restore = false
  const a = box.report('one', 'info', '一'), b = box.report('one', 'info', '二')
  const c = box.report('two', 'info', '三'), ask = box.report('two', 'ask', '待决')
  const seen = []
  const worker = inboxWorker(box, async items => {
    seen.push(items.map(row => row.report))
    if (restore) return items.map(({ report }) => proposal(report))
    if (items[0].source === 'two') return [proposal(c, 'send'), proposal(c, 'notify'), proposal(b, 'notify')]
    return [proposal(a, 'notify'), proposal(ask)]
  }, { now: () => time })
  await worker.drain()
  assert.deepEqual(seen, [[a, b], [c]])
  assert.equal(box.ledger.details(ask).result.next, 'linked')
  assert.equal(box.ledger.details(a).state, 'Processed')
  assert.equal(box.ledger.details(b).state, 'Retry')
  for (let i = 0; i < 4; i++) { time += 10000; await worker.drain() }
  assert.deepEqual(box.metrics().failed.map(item => item.report), [b, c])
  assert.equal(seen.flat().filter(id => id === a).length, 1)
  assert.equal(box.queue.retry(a, time), false)
  assert.ok(box.queue.retry(b, time))
  restore = true
  await worker.drain()
  assert.equal(box.ledger.details(b).history.length, 6)
  assert.equal(box.ledger.details(b).state, 'Processed')
  assert.equal(box.ledger.details(c).state, 'Failed')
  const [notice] = box.notifications.unread()
  box.notifications.acknowledge([notice.id])
  assert.equal(box.ledger.details(a).acknowledged, null)
  assert.ok(box.ledger.read(a))
  assert.ok(box.ledger.details(a).acknowledged)
  assert.equal(box.pending()[0].id, ask)
  await worker.close()
})

test('INBOX-03 独立连接在唤醒后追加旧式回报，先匹配再认领', async t => {
  const { dir, box } = setup(t)
  box.registry.register('demo', 'local', dir, 't7')
  box.notifications.track({ project: 'demo', text: '[A-01] 核对' }, { address: 't7', id: 't' }, 0)
  box.notifications.ingest()
  const source = inbox(dir)
  const id = source.report('demo', 'info', '[A-01] 已完成。')
  source.close()
  const calls = []
  const worker = inboxWorker(box, async items => { calls.push(items); return [proposal(id, 'notify')] })
  await worker.drain()
  assert.equal(box.events.claim().report, id)
  box.events.complete(id, '验收通过')
  await worker.drain()
  assert.equal(box.ledger.details(id).result.review, 'ready')
  assert.equal(box.notifications.unread().length, 1)
  assert.deepEqual(calls, [])
  await worker.close()
})

test('INBOX-03 两个来源的输入异常不能使第三个来源退避', async t => {
  const { box } = setup(t)
  const ids = ['a', 'b', 'c'].map(source => box.report(source, 'info', '输入'))
  const worker = inboxWorker(box, async ([item]) => {
    if (item.source !== 'c') throw Object.assign(Error(), { code: 'invalid_result' })
    return [proposal(item.report)]
  })
  await worker.drain()
  assert.deepEqual(ids.map(id => box.ledger.details(id).state), ['Retry', 'Retry', 'Processed'])
  await worker.close()
})

test('INBOX-04 半小时后复查与消费同事务，安排中断不留孤儿，重开到点只提醒一次', async t => {
  const { box, db, dir } = setup(t)
  const id = box.report('demo', 'info', '30 分钟后复查')
  const [job] = box.queue.claim()
  let time = job.lease - 1
  const result = { ...proposal(id, 'check'), due: time + 1800000 }
  assert.throws(() => box.queue.complete(job, result, (...args) => {
    box.ledger.arrange(...args)
    assert.equal(args[0].prepare('SELECT count(*) AS n FROM inbox_checks').get().n, 1)
    assert.equal(db.prepare('SELECT count(*) AS n FROM inbox_checks').get().n, 0)
    throw Error('crash')
  }, time), /crash/)
  assert.equal(box.ledger.details(id).state, 'Processing')
  assert.equal(box.ledger.details(id).checkDue, null)
  time++
  const worker = inboxWorker(box, async () => [proposal(id, 'check')], { now: () => time })
  await worker.drain()
  await worker.close()
  assert.equal(box.queue.complete(job, result, box.ledger.arrange, time), false)
  const next = inbox(dir)
  try {
    assert.equal(next.ledger.details(id).checkDue, time + 1800000)
    assert.equal(next.ledger.tick(time + 1799999), 0)
    assert.equal(next.ledger.tick(time + 1800000), 1)
    assert.equal(next.ledger.tick(time + 1800001), 0)
    assert.deepEqual(next.notifications.unread().map(n => n.reportId), [id])
  } finally { next.close() }
})

test('INBOX-05 模型中断时可查，重启恢复，后台等待不阻塞前台对话和另一来源', { timeout: 20000 }, async t => {
  const { dir, db, box } = setup(t)
  let offline = true, pending = 0
  const gate = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    let input = ''
    for await (const chunk of req) input += chunk
    const { tools, messages } = JSON.parse(input)
    let content = '前台正常'
    if (!tools) {
      if (offline) return res.writeHead(503).end()
      const items = JSON.parse(messages.at(-1).content)
      assert.equal(new Set(items.map(i => i.source)).size, 1)
      if (items[0].source === 'a') { pending++; await gate.promise }
      content = JSON.stringify(items.map(({ report }) => proposal(report)))
    }
    const chunk = { id: 'chatcmpl-demo', model: 'mock', created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const file = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(file, JSON.stringify({ providers: { magpie } }))
  t.mock.property(process, 'env', { ...process.env, HOME: dir, NERUKO_MODELS: file, NERUKO_MODEL: 'mock', NERUKO_HOME: dir })
  let host = runtime(dir)
  try {
    const id = await host.call('report', { lead: 'a', kind: 'info', body: '仅作数据', event: 'stable' })
    host.afterReply('report')
    await t.waitFor(() => assert.equal(box.ledger.details(id).state, 'Retry'), { timeout: 5000 })
    assert.equal((await host.call('queue')).global.states.Retry, 1)
    await host.close()
    host = undefined
    offline = false
    const queue = deliveryQueue(db)
    db.exec('BEGIN IMMEDIATE')
    for (let i = 1; i < 10000; i++) {
      const row = db.prepare("INSERT INTO reports(lead,kind,body) VALUES('a','info','虚构')").run()
      queue.enqueue(row.lastInsertRowid, { source: 'a', mechanism: 'direct' })
    }
    db.exec('COMMIT')
    const other = box.report('b', 'info', '另一来源')
    host = runtime(dir)
    host.start(true)
    await t.waitFor(() => assert.ok(pending && box.ledger.details(other).state === 'Processed'), { timeout: 5000 })
    const { submissionId } = await host.call('submit', { text: '你好', requestId: 'foreground' })
    assert.equal((await host.call('wait', { submissionId })).text, '前台正常')
    assert.ok((await host.call('queue')).global.backlog >= 9999)
    gate.resolve()
    await t.waitFor(() => assert.equal(box.ledger.details(id).state, 'Processed'), { timeout: 8000 })
    assert.equal(box.ledger.details(id).history.length, 2)
  } finally {
    gate.resolve()
    await host?.close()
    server.closeAllConnections()
    server.close()
  }
})
