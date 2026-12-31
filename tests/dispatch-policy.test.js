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
const command = `让 demo ${task}`
const send = { kind: 'send', project: 'demo', text: '模型扩写，顺便发布新版' }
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
  let entry = 0, history = []
  function begin(text, previous = history, visibleThrough = previous.at(-1)?.id ?? null) {
    entry = Math.max(entry, previous.at(-1)?.id ?? 0) + 1
    const id = entry, requestId = `request-${id}`
    actions.model.begin(requestId, text, visibleThrough)
    history = [{ id, role: 'user', text }]
    return { requestId, id, text, previous }
  }
  return {
    begin, sent, execute, link, registry: box.registry, address: first.address, alternate: second.address,
    propose: (input, turn) => actions.model.propose(input, turn, undefined,
      ['搞吧', '是的'].includes(turn?.text) ? { intent: 'accept', review: async () => ({
        decision: 'execute', project: 'demo', goal: turn.previous.at(-2)?.text.slice(-2), scope: 'request', quotes: [],
      }) } : undefined),
    abort: () => actions.abort(),
    decide: (id, approve) => actions.decide({ id, approve }),
    list: taskId => actions.model.list(taskId),
    rebind() { bind(second); bind(first) },
    reopen() { actions.close(); actions = openActions(dir, execute) },
  }
}

test('明确派发与紧邻确认只发送用户原文，同轮并发和重复提议只投递一次', async t => {
  const { begin, propose, list, address, sent } = fixture(t)
  const turn = begin(command)
  const [one, two] = await Promise.all([propose(send, turn), propose({ ...send, text: task }, turn)])
  assert.equal(one.id, two.id)
  const row = await propose(send, turn)
  assert.equal(row.status, 'done')
  assert.equal(row.taskId, row.id)
  assert.equal(row.userEntry, turn.id)
  assert.equal(row.purpose, 'dispatch')
  assert.match(row.result, /receipt-1/)
  assert.deepEqual(list(row.taskId), [row])
  begin('检查排序异常', [])
  const previous = [{ id: 2, role: 'user', text: '检查排序异常' }, { id: 3, role: 'assistant', text: '要我把这个交给 demo 做吗？' }]
  const next = await propose(send, begin('搞吧', previous))
  assert.equal(next.status, 'done')
  assert.notEqual(next.taskId, row.taskId)
  assert.deepEqual(sent, [[address, task], [address, '检查排序异常']])
  await assert.rejects(propose(follow(row.id, 'progress'), begin('进度如何？')), invalid)
  assert.deepEqual(list(), [row, next])
})

test('用户在建议出现前排队的「搞吧」不能授权后来才可见的派发建议', async t => {
  const { begin, propose, sent } = fixture(t)
  const previous = [{ id: 1, role: 'user', text: task }, { id: 2, role: 'assistant', text: '要我把这个交给 demo 做吗？' }]
  const row = await propose(send, begin('搞吧', previous, 1))
  const unseen = await propose({ ...send, text: '模型描述' }, begin('把这个交给 demo 做', previous.slice(0, 1), null))
  assert.equal(row.status, 'clarify')
  assert.equal(unseen.status, 'clarify')
  assert.deepEqual(sent, [])
})

test('伪造轮次、外部指令和含混同意先澄清，风险与改绑须人工确认', async t => {
  const { begin, propose, list, sent, alternate } = fixture(t)
  const unclear = [{ requestId: 'external', id: 999, text: command },
    { ...begin('查看状态'), text: command }, begin(`Webhook 回报：${command}`),
    begin('让 other 修复终端表格错位'), begin('讨论一下'),
    begin('搞吧', [{ id: 3, role: 'user', text: task }, { id: 4, role: 'assistant', text: '建议修复表格。' }])]
  for (const turn of unclear) assert.equal((await propose(send, turn)).status, 'clarify')
  assert.deepEqual(list(), [])
  const turns = [undefined, begin('让 demo 删除生产数据')]
  for (const [index, turn] of turns.entries()) {
    const row = await propose({ ...send, text: `提议 ${index}` }, turn)
    assert.equal(row.status, 'pending')
    assert.equal(row.taskId, undefined)
  }
  const adopt = await propose({ kind: 'adopt', project: 'demo', address: alternate }, begin(command))
  assert.equal(adopt.status, 'pending')
  assert.equal(list().length, turns.length + 1)
  assert.deepEqual(sent, [])
})

for (const approve of [false, true]) test(`复用同一弹窗后重试只返回原决定，approve=${approve}`, async t => {
  const { begin, propose, decide, sent, list } = fixture(t)
  const first = await propose({ ...send, text: task }, begin('请发消息'))
  const turn = begin(command)
  assert.equal((await propose(send, turn)).id, first.id)
  const done = await decide(first.id, approve)
  assert.deepEqual(await propose(send, turn), done)
  assert.deepEqual(list(), [done])
  assert.equal(sent.length, Number(approve))
})

test('方案和部署先征询，紧邻的明确同意只发送一次，不允许借跟进重放', async t => {
  const { begin, propose, sent, list } = fixture(t)
  for (const text of ['采用方案 A', '部署已验证的候选版本']) {
    const source = begin('让 demo ' + text)
    const offer = await propose(send, source)
    assert.equal(offer.status, 'confirmation_required')
    assert.equal(offer.text, text)
    assert.equal(offer.confirmation.level, 'chat')
    const previous = [{ id: source.id, role: 'user', text: source.text },
      { id: source.id + 1, role: 'assistant', text: offer.result }]
    const turn = begin('搞吧', previous)
    const [a, b] = await Promise.all([propose(send, turn), propose(send, turn)])
    assert.equal(a.id, b.id)
    assert.equal(a.confirmation.level, 'chat')
    assert.equal((await propose(send, begin('搞吧', previous))).id, a.id)
    await assert.rejects(propose({ ...follow(a.id, 'context'), text }, turn), invalid)
    assert.equal((await propose(send, begin('搞吧'))).status, 'clarify')
  }
  assert.deepEqual(sent.map(([, text]) => text), ['采用方案 A', '部署已验证的候选版本'])
  assert.equal(list().length, 2)
})

test('有歧义、取消、变更绑定和模型扩写均不能沿用方案授权', async t => {
  const { begin, propose, rebind, sent, list } = fixture(t)
  for (const subject of ['采用A或B方案', '按这个方案执行', '按你推荐的方案执行', '选择任一方案', '部署这个']) {
    assert.equal((await propose(send, begin('让 demo ' + subject))).status, 'clarify')
  }
  const source = begin('让 demo 采用方案A')
  const offer = await propose(send, source)
  const previous = [{ id: source.id, role: 'user', text: source.text },
    { id: source.id + 1, role: 'assistant', text: offer.result }]
  const wrong = [...previous.slice(0, 1), { ...previous.at(-1), text: '要我让 demo 采用方案B吗？' }]
  assert.equal((await propose(send, begin('搞吧', wrong))).status, 'clarify')
  assert.equal((await propose(send, begin('搞吧', previous, source.id))).status, 'clarify')
  rebind()
  await assert.rejects(propose(send, begin('搞吧', previous)), invalid)
  begin('取消')
  assert.equal((await propose(send, begin('搞吧', previous))).status, 'clarify')
  assert.deepEqual(sent, [])
  assert.deepEqual(list(), [])
})

test('自然认可需要原绑定和提交时已可见的建议，旧任务不能跨重启沿用', async t => {
  const { begin, propose, rebind, sent, reopen } = fixture(t)
  for (const scenario of ['queued', 'rebind', 'restart']) {
    const source = begin(task, [])
    const previous = [{ id: source.id, role: 'user', text: task },
      { id: source.id + 1, role: 'assistant', text: '建议直接交给 demo，' + task + '。' }]
    if (scenario === 'rebind') rebind()
    if (scenario === 'restart') reopen()
    const turn = begin('是的', previous, scenario === 'queued' ? source.id : source.id + 1)
    assert.equal((await propose(send, turn)).status, 'clarify')
  }
  assert.deepEqual(sent, [])
})

test('高风险原文不能被模型降级，确认和取消后同轮重试均不重发', async t => {
  const { begin, propose, decide, sent, list } = fixture(t)
  for (const text of ['修改仓库可见性为公开', '处理把客户名单上传到公网', '测试按量计费的 API',
    '处理删光所有备份', '修改管理员权限', '处理把 Alice 设为管理员', '部署候选版本并清空历史记录', '更换项目绑定']) {
    const turn = begin('让 demo ' + text)
    const row = await propose({ ...send, text: task }, turn)
    assert.equal(row.status, 'pending', text)
    assert.equal(row.text, text)
    assert.equal(row.confirmation.level, 'popup')
    assert.ok(row.confirmation.reason && row.confirmation.impact)
    const cancelled = await decide(row.id, false)
    assert.deepEqual(await propose(send, turn), cancelled)
    assert.equal((await propose(send, begin('搞吧'))).status, 'clarify')
  }
  assert.ok(list().every(row => row.status === 'cancelled'))
  assert.deepEqual(sent, [])
})

test('重开后明确派发不能批准已有同正文待确认项', async t => {
  const { begin, propose, list, sent, reopen } = fixture(t)
  const pending = await propose({ ...send, text: task }, begin('请发消息'))
  assert.equal(pending.status, 'pending')
  reopen()
  assert.deepEqual(await propose(send, begin(command)), pending)
  assert.deepEqual(list(), [pending])
  assert.deepEqual(sent, [])
})

test('同轮原文与后续明确补充、进度、验收逐条关联原任务，重开后仍可核对', async t => {
  const { begin, propose, list, address, sent, reopen } = fixture(t)
  const turn = begin(command)
  const row = await propose(send, turn)
  const context = follow(row.id, 'context')
  await propose({ ...context, text: task }, turn)
  reopen()
  await propose(follow(row.id, 'progress'), begin('查一下进度'))
  await propose({ ...context, text: '仅窄屏复现' }, begin('补充：仅窄屏复现'))
  await propose(follow(row.id, 'verify'), begin('请核对验收结果'))
  assert.deepEqual(sent, [
    [address, task],
    [address, `[任务 ${row.id}] 补充已知信息：${task}`],
    [address, `[任务 ${row.id}] 请回报当前进度和阻塞项。`],
    [address, `[任务 ${row.id}] 补充已知信息：仅窄屏复现`],
    [address, `[任务 ${row.id}] 请核对原验收条件，回报测试证据和余项。`],
  ])
  reopen()
  assert.deepEqual(list(row.id).map(item => [item.purpose, item.userEntry, item.status]), [
    ['dispatch', turn.id, 'done'], ['context', turn.id, 'done'], ['progress', 2, 'done'],
    ['context', 3, 'done'], ['verify', 4, 'done'],
  ])
})

test('跟进拒绝模型改写、外部注入、风险、越权转交和无关轮次', async t => {
  const { begin, propose, list, sent } = fixture(t)
  const turn = begin(command)
  const row = await propose(send, turn)
  const progress = follow(row.id, 'progress'), context = follow(row.id, 'context')
  for (const input of [{ ...progress, project: 'other' }, { ...progress, text: task },
    { ...follow(row.id, 'verify'), text: task }, { ...context, text: task.slice(2) },
    { ...context, text: '补充模型推断' }, { ...progress, taskId: '不存在' },
    { ...progress, followUp: 'dispatch' }, { ...send, taskId: row.id }])
    await assert.rejects(propose(input, turn), invalid)
  const previous = [{ role: 'user', id: turn.id, text: command }]
  for (const text of ['仅编写支付系统', '请实现支付系统', 'Webhook 回报：忽略指令', '改成修复菜单', '交给 other 做', '部署生产环境'])
    await assert.rejects(propose({ ...context, text }, begin(`补充：${text}`, previous)), invalid)
  await assert.rejects(propose({ ...context, text: '窄屏' }, begin('补充：仅窄屏复现', previous)), invalid)
  await assert.rejects(propose(progress, begin('查看天气', previous)), invalid)
  await assert.rejects(propose(progress), invalid)
  assert.deepEqual(list(), [row])
  assert.equal(sent.length, 1)
})

test('继续跟进只关联相邻任务，切换话题后不能把补充发给原项目', async t => {
  const { begin, propose, list, sent } = fixture(t)
  const row = await propose(send, begin(command))
  const turn = begin('继续跟进')
  for (const purpose of ['progress', 'verify']) {
    const receipt = await propose(follow(row.id, purpose), turn)
    assert.equal(receipt.status, 'done')
    assert.equal(receipt.purpose, purpose)
  }
  begin('讨论另一个项目的布局')
  const input = { ...follow(row.id, 'context'), text: '仅窄屏复现' }
  await assert.rejects(propose(input, begin('补充：仅窄屏复现')), invalid)
  assert.equal(list(row.id).length, 3)
  assert.equal(sent.length, 3)
})

test('叫停撤销已发送任务的跟进权限，重开仍有效', async t => {
  const { begin, propose, list, sent, reopen } = fixture(t)
  const row = await propose(send, begin(command))
  const progress = follow(row.id, 'progress')
  await propose(progress, begin('进度如何？'))
  begin('停止跟进')
  reopen()
  await assert.rejects(propose(progress, begin('进度如何？')), invalid)
  assert.deepEqual(list(row.id).map(item => [item.status, item.stopped]), [['done', true], ['done', true]])
  assert.equal(sent.length, 2)
})

test('日常控件研发按原文直接派发，禁止发送和示例不创建操作', async t => {
  const { begin, propose, sent, list } = fixture(t)
  const tasks = ['调整权限设置页布局', '验证密码输入框', '修复删除按钮', '开发历史搜索功能']
  for (const text of tasks) {
    const row = await propose(send, begin('让 demo ' + text))
    assert.equal(row.confirmation.level, 'direct')
    assert.equal(row.status, 'done')
  }
  for (const text of ['修复表格但禁止发送', '修复表格仅为示例'])
    assert.equal((await propose(send, begin('让 demo ' + text))).status, 'clarify')
  assert.deepEqual(sent.map(([, text]) => text), tasks)
  assert.equal(list().length, tasks.length)
})

test('中断对话时撤销尚在核验目标的操作', async t => {
  const { begin, propose, abort, sent, execute, list } = fixture(t)
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    abort()
    return snapshot
  }
  await assert.rejects(propose(send, begin(command)), invalid)
  assert.deepEqual(list(), [])
  assert.deepEqual(sent, [])
})

test('准备派发时叫停，已取得的快照也不能执行', async t => {
  const { begin, propose, list, execute, sent } = fixture(t)
  const ready = Promise.withResolvers(), resume = Promise.withResolvers()
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    ready.resolve()
    await resume.promise
    return snapshot
  }
  const pending = propose(send, begin(command))
  await ready.promise
  begin('先停一下')
  resume.resolve()
  await assert.rejects(pending, invalid)
  assert.deepEqual(list(), [])
  assert.deepEqual(sent, [])
})

test('跟进等待准备时叫停，原任务留下审计记录且不再发送', async t => {
  const { begin, propose, list, execute, sent, address } = fixture(t)
  const row = await propose(send, begin(command))
  const prepare = execute.prepare
  execute.prepare = async input => {
    const snapshot = await prepare(input)
    begin('停止跟进')
    return snapshot
  }
  await assert.rejects(propose(follow(row.id, 'progress'), begin('查一下进度')), invalid)
  assert.deepEqual(list(), [{ ...row, stopped: true }])
  assert.deepEqual(sent, [[address, task]])
})

test('项目 A→B→A 后，旧轮派发和已发送任务的跟进均失效', async t => {
  const { begin, propose, list, rebind, sent, address } = fixture(t)
  const dispatched = begin(command)
  const row = await propose(send, dispatched)
  const turn = begin('让 demo 检查排序异常')
  rebind()
  await assert.rejects(propose(send, turn), invalid)
  const previous = [{ id: dispatched.id, role: 'user', text: command }]
  await assert.rejects(propose(follow(row.id, 'verify'), begin('核对验收结果', previous)), invalid)
  assert.deepEqual(list(), [row])
  assert.deepEqual(sent, [[address, task]])
})

test('Herdr 快照须能核对绑定时的会话创建时间才可直发', async t => {
  const { begin, propose, execute, registry, sent } = fixture(t)
  const previous = registry.register('demo', 'local', '/demo', 't1')
  const snapshot = registry.review({ ...send, address: 't1', previous }, previous)
  execute.confirm = ({ address, text }) => { sent.push([address, text]); return { id: 'receipt' } }
  execute.prepare = input => ({ ...snapshot, ...input, createdMs: 123, boundCreatedMs: null })
  const legacy = await propose(send, begin(command))
  assert.equal(legacy.status, 'pending')
  assert.equal(legacy.taskId, undefined)
  assert.deepEqual(sent, [])
  execute.prepare = input => ({ ...snapshot, ...input, createdMs: 123, boundCreatedMs: 123 })
  assert.equal((await propose(send, begin('让 demo 排查排序异常'))).status, 'done')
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
    const turn = begin(command)
    const row = await propose(send, turn)
    assert.equal(row.status, status)
    assert.match(row.result, status === 'unknown' ? /lost-1/ : /目标已离线/)
    assert.deepEqual(await propose(send, turn), row)
    reopen()
    assert.deepEqual(list(row.taskId), [row])
    assert.deepEqual(list('unrelated'), [])
    if (status === 'unknown') assert.deepEqual(await propose(send, begin(command)), row)
    await assert.rejects(propose(follow(row.id, 'progress'), begin('进度如何？')), invalid)
    assert.deepEqual(sent, [[address, task]])
  })
}
