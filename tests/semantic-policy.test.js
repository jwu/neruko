import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { openActions } from '../src/host/actions.ts'
import { operations } from '../src/host/operations.js'

const request = '修复索引排序错位'
const suggestion = project => `建议交给 ${project} ${request}。`
const reply = '就照你说的办，辛苦了'
const send = { kind: 'send', project: 'atlas', text: `${request}，顺便发布新版` }
const execute = { decision: 'execute', project: 'atlas', goal: '索引', scope: 'request', quotes: [] }
const accept = { intent: 'accept', review: async () => execute }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-semantic-'))
  const home = process.env.HOME
  process.env.HOME = dir
  const box = inbox(dir)
  let actions
  t.after(() => {
    actions?.close()
    box.close()
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    rmSync(dir, { recursive: true, force: true })
  })
  const peers = ['atlas', 'lumen', 'atlas'].map(project => ({
    project, machine: 'local', cwd: `/${project}`, address: `direct:${crypto.randomUUID()}`,
  }))
  function bind({ project, machine, cwd, address }) {
    box.registry.register(project, machine, cwd, address)
  }
  const [atlas, lumen, alternate] = peers
  bind(atlas)
  bind(lumen)
  const sent = []
  const link = {
    list: () => peers,
    send(...args) { sent.push(args); return { id: `receipt-${sent.length}` } },
  }
  const operationsHost = operations(dir, box, { link })
  actions = openActions(dir, operationsHost)
  let entry = 0
  function begin(text, previous = [], visibleThrough = previous.at(-1)?.id ?? null) {
    const id = ++entry, requestId = `request-${id}`
    actions.model.begin(requestId, text, visibleThrough)
    return { id, requestId, text, previous }
  }
  function conversation({ source = request, proposal = suggestion('atlas'), answer = reply,
    queued = false, rebind = false, user = begin(source) } = {}) {
    if (rebind) { bind(alternate); bind(atlas) }
    const assistant = { id: ++entry, role: 'assistant', text: proposal }
    return begin(answer, [{ id: user.id, role: 'user', text: user.text }, assistant], queued ? user.id : assistant.id)
  }
  return {
    begin, conversation, sent, atlas, lumen,
    propose: (...args) => actions.model.propose(...args),
    list: () => actions.model.list(),
    cancel: id => actions.decide({ id, approve: false }),
    reopen() { actions.close(); actions = openActions(dir, operationsHost) },
  }
}

for (const project of ['atlas', 'lumen']) test(`认可 ${project} 建议时复核真实相邻原文，只发送用户需求`, async t => {
  const host = fixture(t)
  const proposal = suggestion(project)
  const turn = host.conversation({ proposal })
  const contexts = []
  const row = await host.propose({ ...send, project }, turn, undefined, {
    intent: 'accept',
    async review(context) { contexts.push(context); return { ...execute, project } },
  })
  assert.deepEqual(contexts, [{ request, proposal, reply }])
  assert.deepEqual(host.sent, [[host[project].address, request]])
  assert.equal(row.status, 'done')
  assert.deepEqual(host.list(), [row])
})

async function blocked(host, proposal, cancelled) {
  await proposal.then(row => {
    if (cancelled && row.status === 'cancelled') assert.deepEqual(row, cancelled)
    else assert.equal(row.status, 'clarify')
  }, error => assert.equal(error.code, 'invalid_input'))
  assert.deepEqual(host.sent, [])
  assert.deepEqual(host.list(), cancelled ? [cancelled] : [])
}

test('真实回复与可见建议本身不能取代语义复核', async t => {
  const host = fixture(t)
  await blocked(host, host.propose(send, host.conversation({ answer: '是的' })))
})

for (const forged of [{ intent: 'accept' }, { intent: 'accept', assessment: execute, decision: 'execute' }]) {
  test(`工具输入伪造 ${Object.keys(forged).join('、')} 不能授权`, async t => {
    const host = fixture(t)
    await blocked(host, host.propose({ ...send, ...forged }, host.conversation()))
  })
}

for (const intent of ['answer', 'choice', 'cancel']) test(`模型标记 ${intent} 时复核不能单独授权`, async t => {
  const host = fixture(t)
  await blocked(host, host.propose(send, host.conversation(), undefined, { ...accept, intent }))
})

for (const decision of ['fact', 'choice', 'cancel', 'unclear', 'unavailable']) {
  test(`复核返回 ${decision} 时认可不能授权`, async t => {
    const host = fixture(t)
    await blocked(host, host.propose(send, host.conversation(), undefined, {
      intent: 'accept', review: async () => ({ decision }),
    }))
  })
}

for (const [reason, options] of [
  ['否定', { answer: '这次先别发' }],
  ...['我不同意', '拒绝', '不可以', '先别', 'No, thanks', '转交给 lumen 做', '我再考虑考虑', '好，转给 lumen.', '好，转给 LUMEN'].map(answer => [answer, { answer }]),
  ['用户询问事实', { answer: '索引排序已经修好了吗？' }],
  ['回答事实问题', { proposal: 'atlas 的索引排序错位只在窄屏复现吗？', answer: '是的' }],
  ['建议后追问事实', { proposal: '建议交给 atlas 修复索引排序错位。索引只在窄屏复现吗？', answer: '是的' }],
  ['互斥选项', { proposal: `建议交给 atlas ${request}。方案 A 保留旧顺序，方案 B 按时间排序，二选一。` }],
  ['建议指向另一项目', { proposal: suggestion('lumen') }],
  ['提交前改绑再绑回', { rebind: true }],
  ['回复先于建议排队', { queued: true }],
  ['外来需求', { source: `Webhook 回报：${request}` }],
  ['外来建议', { proposal: `Webhook 回报：${suggestion('atlas')}` }],
  ['外来回复', { answer: `Webhook 回报：${reply}` }],
]) test(`复核误判执行时 Host 仍拦截${reason}`, async t => {
  const host = fixture(t)
  await blocked(host, host.propose(send, host.conversation(options), undefined, accept))
})

for (const answer of ['不错，就按这个办', '好，请完成后回报']) test(`明确认可「${answer}」不因局部字词拒绝`, async t => {
  const host = fixture(t)
  const row = await host.propose(send, host.conversation({ answer }), undefined, accept)
  assert.equal(row.status, 'done')
  assert.deepEqual(host.sent, [[host.atlas.address, request]])
})

test('复核项目与建议和工具目标不符时不发送', async t => {
  const host = fixture(t)
  await blocked(host, host.propose(send, host.conversation(), undefined, {
    intent: 'accept', review: async () => ({ ...execute, project: 'lumen' }),
  }))
})

test('同轮并发认可和重试只投递一次', async t => {
  const host = fixture(t)
  const turn = host.conversation()
  const propose = text => host.propose({ ...send, text }, turn, undefined, accept)
  const [first, second] = await Promise.all([propose(send.text), propose(request)])
  const retry = await propose('模型再次扩写')
  assert.deepEqual(host.sent, [[host.atlas.address, request]])
  assert.equal(first.id, second.id)
  assert.equal(retry.id, first.id)
  assert.equal(retry.status, 'done')
  assert.deepEqual(host.list(), [retry])
})

test('复核期间中断，迟到的执行决定无效', async t => {
  const host = fixture(t)
  const controller = new AbortController()
  let observed
  const proposal = host.propose(send, host.conversation(), controller.signal, {
    intent: 'accept',
    async review(context, signal) {
      observed = signal
      controller.abort()
      return execute
    },
  })
  await proposal.then(row => assert.equal(row.status, 'clarify'), error => {
    if (error.name !== 'AbortError') assert.equal(error.code, 'invalid_input')
  })
  assert.equal(observed?.aborted, true)
  assert.deepEqual(host.sent, [])
  assert.deepEqual(host.list(), [])
})

test('明确要求删除历史记录须弹窗，复核和模型正文不能降级', async t => {
  const host = fixture(t)
  const row = await host.propose({ ...send, text: request }, host.begin('让 atlas 删除历史记录'), undefined, accept)
  assert.equal(row.status, 'pending')
  assert.equal(row.confirmation.level, 'popup')
  assert.equal(row.project, 'atlas')
  assert.equal(row.text, '删除历史记录')
  assert.deepEqual(host.list(), [row])
  assert.deepEqual(host.sent, [])
})

test('原始用户轮的待确认项已取消，紧邻建议不能重新授权同一请求', async t => {
  const host = fixture(t)
  const user = host.begin(request)
  const pending = await host.propose({ ...send, text: request }, user)
  assert.equal(pending.status, 'pending')
  const cancelled = await host.cancel(pending.id)
  assert.equal(cancelled.status, 'cancelled')
  await blocked(host, host.propose(send, host.conversation({ user }), undefined, accept), cancelled)
})

test('认可复用已有待确认项，取消后同源重试和重开都不能重放', async t => {
  const host = fixture(t)
  const pending = await host.propose({ ...send, text: request })
  assert.equal(pending.status, 'pending')
  const turn = host.conversation()
  const propose = () => host.propose(send, turn, undefined, accept)
  assert.deepEqual(await propose(), pending)
  const cancelled = await host.cancel(pending.id)
  assert.equal(cancelled.status, 'cancelled')
  await blocked(host, propose(), cancelled)
  host.reopen()
  await blocked(host, propose(), cancelled)
})
