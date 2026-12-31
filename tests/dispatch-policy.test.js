import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { ProjectError } from '../src/core/projects.js'
import { openActions } from '../src/host/actions.ts'
import { operations } from '../src/host/operations.js'

const task = '修复终端表格错位'
const send = { kind: 'send', project: 'demo', text: task }
const follow = (taskId, followUp) => ({ kind: 'send', project: 'demo', taskId, followUp })
const invalid = { code: 'invalid_input' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-dispatch-'))
  const box = inbox(dir)
  const peers = ['demo', 'demo', 'other'].map(project => ({
    project, machine: 'local', cwd: `/${project}`, address: `direct:${crypto.randomUUID()}`,
  }))
  function bind({ project, machine, cwd, address }) {
    box.registry.register(project, machine, cwd, address)
  }
  const [first, second, other] = peers
  bind(first)
  bind(other)
  const sent = []
  const link = {
    list: () => peers,
    send(...args) { sent.push(args); return { id: `receipt-${sent.length}` } },
  }
  const execute = operations(dir, box, { link })
  let actions = openActions(dir, execute)
  t.after(() => { actions.close(); box.close(); rmSync(dir, { recursive: true, force: true }) })
  let entry = 0
  function begin() {
    const id = ++entry, requestId = `request-${id}`
    actions.model.begin(requestId)
    return { requestId, id }
  }
  return {
    begin, sent, execute, link, registry: box.registry, address: first.address,
    propose: (...args) => actions.model.propose(...args),
    abort: () => actions.abort(),
    stop: (...args) => actions.model.stop(...args),
    decide: (id, approve) => actions.decide({ id, approve }),
    list: taskId => actions.model.list(taskId),
    rebind() { bind(second); bind(first) },
    reopen() { actions.close(); actions = openActions(dir, execute) },
  }
}

test('只按 Neruko 给出的目标和正文投递，不需要聊天文本或额外复核', async t => {
  const { begin, propose, list, address, sent } = fixture(t)
  for (const text of ['按 B 实现，参考 Pi。\n聊天区和输入框都支持。', '采用方案 A', '部署已验证的候选版本', '请编写授权审核测试']) {
    const turn = begin()
    const [first, retry] = await Promise.all([1, 2].map(() => propose({ ...send, text }, turn)))
    assert.equal(first.id, retry.id)
    assert.equal(first.status, 'done')
    assert.equal(first.confirmation.level, 'direct')
    assert.equal(first.text, text)
    assert.deepEqual(sent.at(-1), [address, text])
    assert.equal((await propose(send, turn)).id, first.id)
  }
  assert.equal(list().length, 4)
  assert.equal(sent.length, 4)
  await assert.rejects(propose(send), invalid)
  await assert.rejects(propose(send, { id: 99, requestId: 'forged' }), invalid)
})

for (const approve of [false, true]) test(`高风险实际正文只弹窗一次，决定后不重放 approve=${approve}`, async t => {
  const { begin, propose, decide, sent, address } = fixture(t)
  const dangerous = { ...send, text: '删除索引历史记录' }
  const turn = begin()
  const first = await propose(dangerous, turn)
  assert.equal(first.status, 'pending')
  assert.equal(first.confirmation.level, 'popup')
  assert.ok(first.confirmation.reason && first.confirmation.impact)
  assert.deepEqual(sent, [])
  const retry = begin()
  assert.equal((await propose(dangerous, retry)).id, first.id)
  const done = await decide(first.id, approve)
  assert.deepEqual(await propose(send, turn), done)
  assert.deepEqual(await propose(dangerous, retry), done)
  assert.deepEqual(sent, approve ? [[address, dangerous.text]] : [])
})

test('进度、证据和范围补充沿用原 taskId，跨轮和重开后不要求特定句式', async t => {
  const { begin, propose, sent, list, address, reopen, stop } = fixture(t)
  const row = await propose(send, begin())
  const { id } = row
  reopen()
  await propose({ ...send, project: 'other' }, begin())
  const context = { ...follow(id, 'context'), text: '补充 B 方案：聊天区和输入框都支持拖选。' }
  const turn = begin()
  const update = await propose(context, turn)
  assert.deepEqual(await propose(context, turn), update)
  assert.deepEqual(sent.at(-1), [address, `[任务 ${id}] 补充已知信息：${context.text}`])
  for (const purpose of ['progress', 'verify']) await propose(follow(id, purpose), begin())
  assert.deepEqual(list(id).map(r => r.purpose), ['dispatch', 'context', 'progress', 'verify'])
  for (const input of [{ ...context, project: 'other' }, { ...context, taskId: 'unknown' },
    { ...context, followUp: 'verify' }, { ...context, text: '' }, { ...send, taskId: id }])
    await assert.rejects(propose(input, begin()), invalid)
  stop(id, begin())
  reopen()
  await assert.rejects(propose(context, begin()), invalid)
  assert.ok(list(id).every(row => row.stopped))
  assert.equal(sent.length, 5)
})

for (const approve of [false, true]) test(`跨轮复用高风险跟进后两轮均返回同一决定 approve=${approve}`, async t => {
  const { begin, propose, decide, sent, list } = fixture(t)
  const { id } = await propose(send, begin())
  const input = { ...follow(id, 'context'), text: '删除历史记录' }
  const first = begin(), second = begin()
  const pending = await propose(input, first)
  assert.equal((await propose(input, second)).id, pending.id)
  const done = await decide(pending.id, approve)
  for (const turn of [first, second]) assert.deepEqual(await propose(input, turn), done)
  assert.equal(list().length, 2)
  assert.equal(sent.length, 1 + Number(approve))
})

test('同一轮不同任务不误报另一个任务的回执', async t => {
  const { begin, propose, sent } = fixture(t)
  const first = await propose(send, begin())
  const second = await propose({ ...send, text: '验证快捷键' }, begin())
  const turn = begin()
  await propose(follow(first.id, 'progress'), turn)
  await assert.rejects(propose(follow(second.id, 'progress'), turn), /其他任务/)
  assert.equal(sent.length, 3)
})

test('初发与跟进只按实际投递正文匹配', async t => {
  const { begin, propose, stop, list } = fixture(t)
  const { id } = await propose(send, begin())
  const text = '删除历史记录'
  const original = await propose({ ...send, text }, begin())
  const update = await propose({ ...follow(id, 'context'), text }, begin())
  assert.notEqual(update.id, original.id)
  stop(id, begin())
  assert.equal(list().find(row => row.id === original.id).status, 'pending')
  assert.equal(list().find(row => row.id === update.id).status, 'cancelled')
})

test('高风险补充不能借跟进直发，取消或停止后不能再执行', async t => {
  const { begin, propose, decide, sent, stop } = fixture(t)
  const { id } = await propose(send, begin())
  const input = { ...follow(id, 'context'), text: '修改管理员权限' }
  const turn = begin()
  const pending = await propose(input, turn)
  assert.equal(pending.confirmation.level, 'popup')
  assert.equal(pending.taskId, id)
  const cancelled = await decide(pending.id, false)
  assert.deepEqual(await propose(input, turn), cancelled)
  const next = await propose(input, begin())
  stop(id, begin())
  await assert.rejects(decide(next.id, true), { code: 'not_pending' })
  assert.equal(sent.length, 1)
})

test('中断对话时撤销尚在核验目标的操作', async t => {
  const { begin, propose, abort, sent, execute, list } = fixture(t)
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    abort()
    return snapshot
  }
  await assert.rejects(propose(send, begin()), invalid)
  assert.deepEqual(list(), [])
  assert.deepEqual(sent, [])
})

test('准备派发时叫停，已取得的快照也不能执行', async t => {
  const { begin, propose, list, execute, sent, abort } = fixture(t)
  const ready = Promise.withResolvers(), resume = Promise.withResolvers()
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    ready.resolve()
    await resume.promise
    return snapshot
  }
  const pending = propose(send, begin())
  await ready.promise
  abort()
  resume.resolve()
  await assert.rejects(pending, invalid)
  assert.deepEqual(list(), [])
  assert.deepEqual(sent, [])
})

test('跟进等待准备时叫停，原任务留下审计记录且不再发送', async t => {
  const { begin, propose, list, execute, sent, address, stop } = fixture(t)
  const row = await propose(send, begin())
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    stop(row.id, begin())
    return snapshot
  }
  await assert.rejects(propose(follow(row.id, 'progress'), begin()), invalid)
  assert.deepEqual(list(), [{ ...row, stopped: true }])
  assert.deepEqual(sent, [[address, task]])
})

test('项目 A→B→A 后，旧轮派发和已发送任务的跟进均失效', async t => {
  const { begin, propose, list, rebind, sent, address } = fixture(t)
  const dispatched = begin()
  const row = await propose(send, dispatched)
  const turn = begin()
  rebind()
  await assert.rejects(propose(send, turn), invalid)
  await assert.rejects(propose(follow(row.id, 'verify'), begin()), invalid)
  assert.deepEqual(list(), [row])
  assert.deepEqual(sent, [[address, task]])
})

test('Herdr 快照须能核对绑定时的会话创建时间才可直发', async t => {
  const { begin, propose, execute, registry, sent } = fixture(t)
  const previous = registry.register('demo', 'local', '/demo', 't1')
  const snapshot = registry.review({ ...send, address: 't1', previous }, previous)
  execute.confirm = ({ address, text }) => { sent.push([address, text]); return { id: 'receipt' } }
  execute.prepare = input => ({ ...snapshot, ...input, createdMs: 123, boundCreatedMs: null })
  const legacy = await propose(send, begin())
  assert.equal(legacy.status, 'pending')
  assert.equal(legacy.taskId, undefined)
  assert.deepEqual(sent, [])
  execute.prepare = input => ({ ...snapshot, ...input, createdMs: 123, boundCreatedMs: 123 })
  assert.equal((await propose({ ...send, text: '排查排序异常' }, begin())).status, 'done')
  assert.deepEqual(sent, [['t1', '排查排序异常']])
})

for (const status of ['unknown', 'failed']) {
  test(`投递${status === 'unknown' ? '超时' : '被拒'}记为 ${status}，同轮不重试，重开后不能跟进`, async t => {
    const { begin, propose, list, sent, address, reopen, link } = fixture(t)
    link.send = (...args) => {
      sent.push(args)
      if (status === 'unknown') throw Object.assign(new ProjectError('回执超时'), { code: 'outcome_unknown', id: 'lost-1' })
      throw new ProjectError('目标已离线')
    }
    const turn = begin()
    const row = await propose(send, turn)
    assert.equal(row.status, status)
    assert.match(row.result, status === 'unknown' ? /lost-1/ : /目标已离线/)
    assert.deepEqual(await propose(send, turn), row)
    reopen()
    assert.deepEqual(list(row.taskId), [row])
    assert.deepEqual(list('unrelated'), [])
    if (status === 'unknown') assert.deepEqual(await propose(send, begin()), row)
    await assert.rejects(propose(follow(row.id, 'progress'), begin()), invalid)
    assert.deepEqual(sent, [[address, task]])
  })
}
