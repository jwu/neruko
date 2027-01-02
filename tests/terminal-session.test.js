import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { PassThrough } from 'node:stream'
import { runTerminal } from '../src/terminal.js'
import { terminalSession } from '../src/terminal-session.js'
import { timeline } from '../src/timeline.js'

async function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = []
  const client = { call(...args) {
    const request = Promise.withResolvers()
    requests.push({ ...request, args })
    return request.promise
  } }
  const snapshot = { entries: [{ id: 2, text: '新' }], before: '2' }
  let publish
  const session = await terminalSession(onState => {
    publish = onState
    publish({ status: 'connected', client, conversation: snapshot, inbox: [] })
    return { closed: new Promise(() => {}), stop() {} }
  })
  const conversation = timeline(session.watchConversation(), async () => ({ entries: [{ id: 1, text: '旧' }], before: null }))
  t.after(() => conversation.stop())
  const tick = async ms => { t.mock.timers.tick(ms); await flush() }
  const update = (view = snapshot, peer = client) => publish({ status: 'connected', client: peer, conversation: view, inbox: [] })
  return { session, conversation, requests, tick, update, snapshot, client, disconnect: () => publish({ status: 'disconnected' }) }
}

test('新版终端只用专门的接口提交登记、计划和立即运行决定', async t => {
  const { session, update, snapshot } = await fixture(t)
  const calls = []
  update(snapshot, {
    watchActions: async () => ({ value: [{ id: 'plan', kind: 'enableDaily' }, { id: 'now', kind: 'runNow' }], start() {} }),
    call: (...args) => calls.push(args),
  })
  await flush()
  await session.decideAction('plan', true)
  await session.decideAction('now', true)
  assert.deepEqual(calls, ['plan', 'now'].map(id => ['decideManagement', { id, approve: true }]))
})

for (const [mode, rows, preview, expected] of [
  ['正式全屏', 24, '', 1], ['预览', 24, 'demo', 0], ['逐行', undefined, '', 0],
]) {
  test(`${mode}聊天的后台发现请求数为 ${expected}`, async t => {
    const { session, requests, tick } = await fixture(t)
    const input = Object.assign(new PassThrough(), { isTTY: true })
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows })
    const term = process.env.TERM
    process.env.TERM = 'xterm'
    t.after(() => { if (term === undefined) delete process.env.TERM; else process.env.TERM = term })
    t.mock.getter(process, 'stdin', () => input)
    t.mock.getter(process, 'stdout', () => output)
    t.mock.method(console, 'log', () => {})
    const done = runTerminal(session, 'chat', [], undefined, preview)
    await flush()
    await tick(1000)
    input.end('/quit\r')
    await done
    await tick(60_000)
    assert.equal(requests.filter(({ args }) => args[0] === 'discover').length, expected)
  })
}

test('按需发现在线 Pi 与直连，流式更新不重复查询，数量变化不改历史', async t => {
  const { session, conversation, requests, tick, update, snapshot } = await fixture(t)
  await tick(60_000)
  assert.equal(requests.length, 0)
  session.watchAgentCount()
  await tick(1000)
  assert.deepEqual(requests[0].args, ['discover'])
  await conversation.loadEarlier()
  update({ ...snapshot, partial: '思考' })
  assert.equal(conversation.value.agentCount, undefined)
  requests[0].resolve([{ address: 'a', status: 'idle' }, { address: 'direct:b', status: 'online' }])
  await flush()
  assert.equal(conversation.value.agentCount, 2)
  assert.equal(conversation.value.partial, '思考')
  update({ ...snapshot, partial: '继续' })
  assert.equal(conversation.value.agentCount, 2)
  assert.deepEqual(conversation.value.entries.map(row => row.id), [1, 2])
  assert.equal(Object.hasOwn(snapshot, 'agentCount'), false)
  await tick(29_999)
  assert.equal(requests.length, 1)
  await tick(1)
  requests[1].reject(Error('不可用'))
  await flush()
  assert.equal(conversation.value.agentCount, undefined)
  await tick(30_000)
  requests[2].resolve([])
  await flush()
  assert.equal(conversation.value.agentCount, 0)
  await tick(30_000)
  requests[3].resolve([null])
  await flush()
  assert.equal(conversation.value.agentCount, undefined)
  conversation.stop()
  await tick(60_000)
  assert.equal(requests.length, 4)
})

test('断线清空计数，重连忽略旧响应，慢查询和退出不再发起并行请求', async t => {
  const { session, conversation, requests, tick, update, disconnect, client } = await fixture(t)
  session.watchAgentCount()
  await tick(1000)
  requests[0].resolve([{ address: 'a' }])
  await flush()
  assert.equal(conversation.value.agentCount, 1)
  await tick(30_000)
  disconnect()
  assert.equal(conversation.value.agentCount, undefined)
  await tick(60_000)
  assert.equal(requests.length, 2)
  update(undefined, { ...client })
  await tick(1000)
  requests[2].resolve([])
  await flush()
  requests[1].resolve([{ address: 'old' }])
  await flush()
  assert.equal(conversation.value.agentCount, 0)
  await tick(30_000)
  await tick(60_000)
  assert.equal(requests.length, 4)
  assert.equal(conversation.value.agentCount, undefined)
  conversation.stop()
  requests[3].resolve([{ address: 'late' }])
  await flush()
  await tick(60_000)
  assert.equal(requests.length, 4)
})
