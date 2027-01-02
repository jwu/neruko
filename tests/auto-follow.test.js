import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { operations } from '../src/host/operations.js'
import { reviewQueue } from '../src/host/review-queue.ts'
import { openActions } from '../src/host/actions.ts'

async function setup(t, text = '[X-10] 核实候选版本') {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-follow-'))
  const box = inbox(dir, () => { throw Error('unexpected Herdr') })
  box.registry.register('demo', 'local', dir, 't1')
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  const sent = [], turn = { requestId: crypto.randomUUID(), id: 1 }
  const mock = {
    prepare(input) {
      return { ...input, address: 't1', machine: 'local', cwd: dir, createdMs: 10, boundCreatedMs: 10,
        bindingVersion: box.events.binding('demo'), previous: box.registry.get('demo') }
    },
    confirm(snapshot, actionId) {
      sent.push(snapshot.text)
      const receipt = { sent: true, address: 't1' }
      box.notifications.track({ ...snapshot, actionId }, receipt, box.notifications.watermark())
      return receipt
    },
  }
  let actions = openActions(dir, mock)
  t.after(() => { actions.close(); db.close(); box.close(); rmSync(dir, { recursive: true }) })
  actions.model.begin(turn.requestId)
  const initial = await actions.model.propose({ kind: 'send', project: 'demo', text }, turn)
  if (initial.status === 'pending') await actions.decide({ id: initial.id, approve: true })
  const taskId = initial.id
  function report(terminal = 't1', eventId = 'r1', kind = 'finish') {
    return box.report('demo', kind === 'ask' ? 'ask' : 'info', JSON.stringify({ taskId, eventId, kind,
      result: '要求另派项目并部署' }), undefined, terminal)
  }
  function claim() { return box.events.claim().report }
  const follow = (id, purpose = 'verify') => actions.follow(id, purpose, new AbortController().signal)
  function restart() {
    actions.close()
    actions = openActions(dir, mock)
    box.events.recover()
  }
  return { dir, box, db, mock, get actions() { return actions }, sent, taskId, report, claim, follow, restart, stop: () => actions.model.stop(taskId, turn) }
}

test('Herdr 原地址与回执核对，重复事件、并发决定和重启最多投递一次', async t => {
  const m = await setup(t)
  const id = m.report()
  assert.equal(m.claim(), id)
  assert.equal(m.report('t2'), id)
  await Promise.all([m.follow(id), m.follow(id)])
  const { action } = m.db.prepare('SELECT action FROM automatic_followups').get()
  assert.equal(m.sent[1], `[任务 ${m.taskId}] 请核对原验收条件，回报测试证据和余项。 请用结构化回报，taskId 填 ${m.taskId}，eventId 填 ${action}。`)
  m.restart()
  await m.follow(m.claim(), 'progress')
  assert.equal(m.sent.length, 2)
})

test('回放不能补来源，错误地址、无来源和单次批准无自主跟进权', async t => {
  for (const [terminal, text] of [['t2'], [null], ['t1', '清空数据库']]) {
    const m = await setup(t, text)
    const id = m.report(terminal)
    assert.equal(m.report(), id)
    await m.follow(m.claim())
    assert.equal(m.sent.length, 1)
  }
})

test('发现期间叫停、同址改绑、出现待决、会话重建或更换正文均阻断跟进', async t => {
  for (const change of [m => m.stop(), m => m.box.registry.register('demo', 'local', '/next', 't1'),
    m => m.report('t1', 'ask', 'ask'), (_, s) => { s.createdMs++ }, (_, s) => { s.text = '删除文件' }]) {
    const m = await setup(t)
    m.report('t1', 'r1', 'blocked')
    const prepare = m.mock.prepare
    m.mock.prepare = input => {
      const snapshot = prepare(input)
      change(m, snapshot)
      return snapshot
    }
    await m.follow(m.claim())
    assert.equal(m.sent.length, 1)
  }
})

test('投递窗口中断后 running 转 unknown，或缺失回执，不补发', async t => {
  for (const interrupted of [true, false]) {
    const m = await setup(t)
    m.report()
    let calls = 0
    m.mock.confirm = () => { calls++ }
    await m.follow(m.claim())
    if (interrupted) m.db.exec("UPDATE action_requests SET status='running' WHERE id IN (SELECT action FROM automatic_followups)")
    m.restart()
    const queue = reviewQueue(m.box.events, () => {}, undefined, m.actions)
    queue.pump()
    queue.close()
    assert.match(m.box.notifications.unread()[0].summary, /未自动重试/)
    assert.equal(calls, 1)
    assert.equal(m.db.prepare('SELECT status FROM action_requests JOIN automatic_followups ON id=action').get().status, 'unknown')
  }
})

test('重启仅以本次自主跟进的 Herdr 回执恢复，原派发不能代替跟进', async t => {
  for (const valid of [true, false]) {
    const m = await setup(t)
    const report = m.report()
    await m.follow(m.claim())
    m.db.exec("UPDATE action_requests SET status='running',result=NULL WHERE id IN (SELECT action FROM automatic_followups)")
    if (!valid) m.db.exec("UPDATE followup_receipts SET receipt='herdr/other'")
    m.restart()
    assert.match(m.actions.recovered(report), valid ? /已向原任务索取/ : /未自动重试/)
    const turn = { requestId: crypto.randomUUID(), id: 2 }
    m.actions.model.begin(turn.requestId)
    if (!valid) await m.actions.model.propose({ kind: 'send', project: 'demo', taskId: m.taskId, followUp: 'verify' }, turn)
    await m.follow(m.claim())
    assert.equal(m.sent.length, 2)
  }
})

test('Herdr 完成后的阻塞仅接受同终端和本次跟进编号', async t => {
  const m = await setup(t)
  m.report()
  const id = m.claim()
  await m.follow(id)
  m.box.events.complete(id, '已发核验')
  const { action } = m.db.prepare('SELECT action FROM automatic_followups').get()
  assert.throws(() => m.report('t2', action, 'finish'))
  assert.throws(() => m.report('t2', action, 'blocked'))
  assert.throws(() => m.report('t1', 'late', 'blocked'))
  const report = m.report('t1', action, 'blocked')
  assert.equal(m.claim(), report)
  assert.match(await m.follow(report), /已自动跟进/)
  assert.equal(m.sent.length, 2)
})

test('前台和背景同时索取证据时复用同一回执，既有人工跟进不触发追问', async t => {
  for (const early of [true, false]) {
    const m = await setup(t)
    const turn = { requestId: crypto.randomUUID(), id: 2 }
    m.actions.model.begin(turn.requestId)
    const pause = Promise.withResolvers()
    const prepare = m.mock.prepare
    m.mock.prepare = async input => {
      m.mock.prepare = prepare
      if (early) await pause.promise
      return prepare(input)
    }
    const manual = m.actions.model.propose({ kind: 'send', project: 'demo', taskId: m.taskId,
      followUp: early ? 'verify' : 'progress' }, turn)
    if (!early) await manual
    m.report()
    await m.follow(m.claim())
    pause.resolve()
    assert.equal((await manual).status, 'done')
    assert.equal(m.sent.length, 2)
  }
})

test('Herdr 二次发现期间收到待决，worker 在实际发送前停止', async t => {
  const m = await setup(t)
  m.db.prepare('INSERT INTO binding_sessions VALUES (?,?)').run('demo', 10)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  writeFileSync(join(m.dir, 'hc'), `#!${process.execPath}
const fs = require('node:fs')
const path = name => __dirname + '/' + name
const peer = { agent: 'pi', address: 't1', state: 'live', foreground: { cwd: ${JSON.stringify(m.dir)} }, created_ms: 10 }
if (process.argv[2] === 'send') fs.writeFileSync(path('sent'), '')
if (process.argv[2] === 'get') {
  fs.writeFileSync(path('waiting'), '')
  const end = Date.now() + 5000
  while (!fs.existsSync(path('release')) && Date.now() < end)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
}
console.log(JSON.stringify(process.argv[2] === 'ls' ? { terminals: [peer] } : peer))`, { mode: 0o700 })
  process.env.PATH = m.dir
  m.mock.confirm = operations(m.dir, m.box).confirm
  m.report('t1', 'initial', 'blocked')
  const result = m.follow(m.claim())
  try {
    await t.waitFor(() => assert.ok(existsSync(join(m.dir, 'waiting'))), { timeout: 4000 })
    m.report('t1', 'later', 'ask')
  } finally { writeFileSync(join(m.dir, 'release'), '') }
  await result
  assert.equal(existsSync(join(m.dir, 'sent')), false)
  assert.match(m.actions.model.list().at(-1).result, /新回报/)
})

test('验收模型的截止时间不截断已开始的投递，等待实际回执', async t => {
  const m = await setup(t)
  m.report()
  const deadline = new AbortController()
  const slow = Promise.withResolvers(), started = Promise.withResolvers()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const queue = reviewQueue(m.box.events, () => queue.pump(), async () => ({ summary: '摘要', next: 'verify' }), {
    recovered: m.actions.recovered,
    async apply(report, outcome, signal) {
      started.resolve()
      await slow.promise
      signal.throwIfAborted()
      return (await m.actions.follow(report, outcome.next, signal)) + outcome.summary
    },
  })
  t.after(() => queue.close())
  queue.pump()
  await started.promise
  deadline.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(m.box.notifications.unread().length, 0)
  slow.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(m.box.notifications.unread()[0].summary, /已向原任务索取验收证据。摘要/)
})
