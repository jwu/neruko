import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { runTerminal } from '../src/terminal.js'

function subscription(value) {
  const { promise, resolve } = Promise.withResolvers()
  return {
    value, closed: promise, disconnect: resolve, stops: 0,
    start(fn) { this.push = fn },
    stop() { this.stops++; resolve() },
  }
}

async function terminal(t, initial = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 })
  let text = ''
  output.on('data', chunk => { text += chunk })
  t.mock.getter(process, 'stdin', () => input)
  t.mock.getter(process, 'stdout', () => output)
  t.mock.method(console, 'log', line => { text += line + '\n' })
  const conversation = subscription({ entries: [], ...initial })
  const inbox = subscription([{ id: 1 }])
  const calls = []
  const done = runTerminal({
    watchConversation: async () => conversation,
    watchInbox: async () => inbox,
    async submit({ text }) { calls.push(text); return { submissionId: 'accepted' } },
    async wait() { calls.push('wait') },
    async call(method) { calls.push(method) },
  }, 'chat', [])
  t.after(() => input.end())
  await new Promise(resolve => setImmediate(resolve))
  return { conversation, inbox, input, done, calls, output: () => text }
}

test('TTY 按窗口去重，展示历史、在途回答、排队与待决变化，退出不取消工作', async t => {
  const first = { id: 1, role: 'user', text: '历史问题' }
  const second = { id: 2, role: 'assistant', text: '其他端的回答' }
  const view = { entries: [first, second], running: false, queued: 0 }
  const term = await terminal(t, { entries: [first], running: true, partial: '正在写', queued: 2 })
  term.conversation.push(view)
  term.conversation.push(view)
  term.conversation.push({ ...view, entries: [second] })
  term.conversation.push(view)
  term.inbox.push([{ id: 1 }, { id: 2 }])
  term.inbox.push([{ id: 2 }])
  term.input.write('继续\r/quit\r')
  await term.done
  const output = term.output()
  assert.match(output, /正在写.*排队 2/)
  assert.equal(output.match(/其他端的回答/g)?.length, 1)
  assert.equal(output.match(/历史问题/g)?.length, 2)
  assert.match(output, /新增 1 件待决/)
  assert.match(output, /还有 1 件待决/)
  assert.deepEqual(term.calls, ['继续'])
  term.conversation.push({ entries: [], running: true })
  term.inbox.push([])
  assert.equal(term.output(), output)
  assert.equal(term.input.isPaused(), true)
  assert.equal(term.conversation.stops, 1)
  assert.equal(term.inbox.stops, 1)
})

test('TTY 失败只提示一次，隐藏内部错误，显式中止才调用共享中止操作', async t => {
  const term = await terminal(t)
  const failed = { entries: [], failed: true, queued: 1, error: '内部异常' }
  term.conversation.push(failed)
  term.conversation.push({ ...failed, queued: 2 })
  assert.equal(term.output().match(/回答失败/g)?.length, 1)
  term.conversation.push({ entries: [], failed: false })
  term.conversation.push(failed)
  term.input.write('/abort\r/quit\r')
  await term.done
  assert.equal(term.output().match(/回答失败/g)?.length, 2)
  assert.doesNotMatch(term.output(), /内部异常/)
  assert.deepEqual(term.calls, ['abortConversation'])
})

test('上一轮失败后 CLI 和管道报告仍在排队的编号，管道继续处理 /abort', async t => {
  const calls = []
  const client = {
    async call(method) { calls.push(method); return [] },
    async submit() { return { submissionId: 42 } },
    async wait(id) { throw Object.assign(Error(`请求 ${id} 仍在排队，上一轮失败。请用新输入继续，或用 /abort 取消。`), { code: 'queued_after_failure' }) },
  }
  await assert.rejects(runTerminal(client, 'ask', ['继续']), { code: 'queued_after_failure', message: /42.*排队/ })
  const input = new PassThrough()
  t.mock.getter(process, 'stdin', () => input)
  t.mock.method(console, 'log', () => {})
  const errors = t.mock.method(console, 'error', () => {})
  input.end('继续\n/abort\n/quit\n')
  await runTerminal(client, 'chat')
  assert.deepEqual(calls, ['pending', 'abortConversation'])
  assert.equal(errors.mock.callCount(), 1)
  assert.match(errors.mock.calls[0].arguments[0], /42.*排队.*\/abort/)
})

for (const source of ['conversation', 'inbox']) {
  test(`TTY ${source} 断线时无需再输入即可退出并提示重连`, async t => {
    const term = await terminal(t)
    term[source].disconnect(Error('offline'))
    await assert.rejects(term.done, error => /重连/.test(error.message) && !error.message.includes('offline'))
    assert.equal(term.input.isPaused(), true)
    assert.equal(term.conversation.stops, 1)
    assert.equal(term.inbox.stops, 1)
    assert.deepEqual(term.calls, [])
  })
}
