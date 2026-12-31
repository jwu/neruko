import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { inbox } from '../src/core/inbox.js'
import { operations } from '../src/host/operations.js'
import { openActions } from '../src/host/actions.ts'
import { reviewQueue } from '../src/host/review-queue.ts'

function fixture(t, review = async () => '已核对') {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-queue-'))
  const box = inbox(dir), project = 'demo', address = `direct:${crypto.randomUUID()}`
  const rebind = () => box.registry.register(project, 'local', dir, address)
  rebind()
  const execute = operations(dir, box, { link: {
    list: () => [{ address, project, machine: 'local', cwd: dir }],
    send: () => ({ sent: true, address, id: crypto.randomUUID() }),
  } })
  const actions = openActions(dir, execute)
  let id = 0
  function begin() {
    const turn = { id: ++id, requestId: crypto.randomUUID() }
    actions.model.begin(turn.requestId)
    return turn
  }
  function pump() { box.notifications.ingest(); queue.pump() }
  const queue = reviewQueue(box.events, pump, review)
  t.after(() => { queue.close(); actions.close(); box.close(); rmSync(dir, { recursive: true, force: true }) })
  const report = body => box.report(project, 'info', body)
  function post(taskId, kind, eventId = kind) {
    return box.report(project, kind === 'ask' ? 'ask' : 'info', JSON.stringify({ taskId, kind, eventId, result: '结果' }))
  }
  return { box, rebind, pump, report, post, stop: taskId => actions.model.stop(taskId, begin()),
    send: async text => (await actions.model.propose({ kind: 'send', project, text }, begin())).taskId }
}

for (const change of ['stop', 'rebind', 'finish']) {
  test(`EVT-04 ${change} 使未决问题失效，不能回复或再展示`, async t => {
    const f = fixture(t)
    const task = await f.send('[UI-04] 确定字号')
    const ask = f.post(task, 'ask')
    f.pump()
    await tick()
    assert.equal(f.box.pending()[0].id, ask)
    if (change === 'finish') f.post(task, 'finish')
    else {
      f[change](task)
      f.report('已完成。')
      f.report('[UI-04] 已完成。')
      assert.throws(() => f.post(task, 'failed'), { code: 'invalid_input' })
    }
    f.pump()
    await tick()
    assert.deepEqual(f.box.pending(), [])
    assert.throws(() => f.box.reply(ask, '决定'), { code: 'not_pending' })
    assert.deepEqual(f.box.replies('demo'), [])
    assert.deepEqual(f.box.notifications.unread().map(r => r.status), change === 'finish' ? ['completed'] : [])
  })
}

test('EVT-04 旧式待决重放不生成第二个问题，叫停后两个编号均不能回复', async t => {
  const f = fixture(t)
  const task = await f.send('[UI-04] 检查字号')
  const ids = [1, 2].map(() => f.box.report('demo', 'ask', '[UI-04] 保留字号吗？'))
  f.pump()
  await tick()
  assert.deepEqual(f.box.pending().map(r => r.id), [ids[0]])
  f.stop(task)
  assert.deepEqual(f.box.pending(), [])
  for (const id of ids) assert.throws(() => f.box.reply(id, '保留'), { code: 'not_pending' })
})

test('EVT-04 结构化阻塞不能抢在已入库的旧式完成回报前面', async t => {
  const f = fixture(t)
  const taskId = await f.send('[UI-04] 检查字号')
  f.report('[UI-04] 已完成。')
  assert.throws(() => f.report(JSON.stringify({ taskId, eventId: 'later', kind: 'blocked',
    sequence: 1, result: '过时' })), { code: 'invalid_input' })
  f.pump()
  await tick()
  assert.deepEqual(f.box.notifications.unread().map(r => r.status), ['completed'])
})

test('EVT-04 同标签不能完成两项，明确编号可独立验收', async t => {
  const f = fixture(t)
  const a = await f.send('[UI-04] 检查字号'), b = await f.send('[UI-04] 检查颜色')
  f.report('[UI-04] 已完成。')
  f.pump()
  assert.deepEqual(f.box.notifications.unread(), [])
  assert.throws(() => f.post('UI-04', 'finish'), { code: 'invalid_input' })
  f.post(a, 'finish')
  f.report('已完成。')
  f.pump()
  await tick()
  assert.deepEqual(f.box.notifications.unread().map(r => r.status), ['completed', 'completed'])
  assert.notEqual(a, b)
})

test('EVT-04 审核中叫停会取消模型，迟到的成功结果不推送', async t => {
  const gate = Promise.withResolvers()
  let observed
  const f = fixture(t, async (_, signal) => { observed = signal; return gate.promise })
  const task = await f.send('检查字号')
  f.post(task, 'blocked')
  f.pump()
  f.stop(task)
  f.pump()
  assert.ok(observed.aborted)
  gate.resolve('迟到结果')
  await tick()
  assert.deepEqual(f.box.notifications.unread(), [])
})

test('EVT-04 慢取消也保持串行，内部编号不与来源冲突，保存失败只重试写入', async t => {
  const gate = Promise.withResolvers(), calls = []
  const f = fixture(t, async ({ kind }) => {
    calls.push(kind)
    return kind === 'blocked' ? gate.promise : '候选验证通过'
  })
  const task = await f.send('[UI-04] 检查字号')
  f.post(task, 'blocked', 'report:2')
  f.pump()
  f.report('[UI-04] 已完成。')
  f.pump()
  assert.deepEqual(calls, ['blocked'])
  const complete = f.box.events.complete
  let retry = true
  f.box.events.complete = (id, summary) => {
    if (id === 2 && retry) { retry = false; throw Error('暂时无法写入') }
    complete(id, summary)
  }
  gate.resolve('迟到的阻塞')
  await tick()
  assert.equal(retry, false)
  f.pump()
  assert.deepEqual(calls, ['blocked', 'finish'])
  assert.deepEqual(f.box.notifications.unread().map(r => r.summary), ['候选验证通过'])
})
