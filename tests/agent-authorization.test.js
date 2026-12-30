import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openAgent } from '../src/agent.js'
import { proposalContext } from '../src/conversation.js'

const send = { kind: 'send', project: 'neruko-dev', text: '模型生成的任务正文' }

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-authorization-'))
  const calls = [], starts = [], queries = []
  const actions = {
    begin: (requestId, text, visibleThrough) => starts.push({ requestId, text, visibleThrough }),
    list(taskId) { queries.push(taskId); return [] },
    propose(args, context) { calls.push({ args, context }); return { status: 'pending' } },
  }
  let args = send, gate, agent, count = 0
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const last = JSON.parse(body).messages.at(-1)
    if (gate) await gate.promise
    const propose = last.role === 'user'
    const delta = propose ? { tool_calls: [{ index: 0, id: `call_${++count}`, type: 'function',
      function: { name: args.view ? 'lookup' : 'propose', arguments: JSON.stringify(args) } }] } : { content: '建议交给 neruko-dev 修复分页。' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = { id: 'chatcmpl-test', model: 'mock', created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: propose ? 'tool_calls' : 'stop' }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const file = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(file, JSON.stringify({ providers: { magpie } }))
  const env = process.env
  process.env = { ...env, NERUKO_MODELS: file, NERUKO_MODEL: 'mock' }
  t.after(async () => {
    gate?.resolve()
    process.env = env
    await agent?.close()
    server.close()
    server.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })
  async function open() {
    await agent?.close()
    agent = await openAgent(dir, { registry: {} }, undefined, actions)
  }
  await open()
  return { calls, starts, queries, open, pause() { gate = Promise.withResolvers(); return gate.resolve },
    submit: (text, kind, requestId) => agent.submit({ text, kind, requestId }), wait: receipt => agent.wait(receipt.submissionId),
    async call(value) { args = value; await this.wait(await this.submit('跟进')) },
    async entries() {
      let entries
      const stop = await agent.watch(view => { entries = view.entries })
      await stop()
      return entries
    } }
}

test('授权只取当前运行轮，排队叫停立即通知，重开后历史只含最近四条可见消息', async t => {
  const mock = await setup(t)
  const resume = mock.pause()
  const text = '把这个交给 neruko-dev 做\n保留原文。'
  const first = await mock.submit(text, 'chat', 'first')
  const second = await mock.submit('停一下')
  assert.deepEqual(mock.starts.map(row => row.text), [text, '停一下'])
  assert.equal(mock.starts[0].requestId, 'first')
  assert.match(mock.starts[1].requestId, /^[\da-f-]{36}$/)
  resume()
  await mock.wait(first)
  await mock.wait(second)
  await mock.wait(await mock.submit('分页怎么改？'))
  await mock.open()
  await mock.wait(await mock.submit('搞吧'))
  const entries = await mock.entries()
  assert.equal(entries.length, 8)
  assert.deepEqual(mock.calls, [0, 2, 4, 6].map(i => ({ args: send, context: {
    id: entries[i].id, requestId: mock.starts[i / 2].requestId, text: entries[i].text, previous: entries.slice(Math.max(0, i - 4), i),
  } })))
  assert.equal(mock.calls[0].context.text, text)
  assert.equal(typeof mock.calls[0].context.id, 'number')
})

test('排队的「搞吧」只能引用提交时已可见的消息，不能引用稍后生成的建议', async t => {
  const mock = await setup(t)
  const resume = mock.pause()
  await mock.submit('修复分页')
  const queued = await mock.submit('搞吧')
  resume()
  await mock.wait(queued)
  await mock.wait(await mock.submit('修复分页'))
  await mock.wait(await mock.submit('搞吧'))
  const entries = await mock.entries()
  assert.equal(mock.starts[0].visibleThrough, null)
  assert.equal(mock.starts[1].visibleThrough, entries[0].id)
  assert.equal(mock.calls[1].context.previous.at(-1).text, '建议交给 neruko-dev 修复分页。')
  assert.ok(mock.calls[1].context.previous.at(-1).id > mock.starts[1].visibleThrough)
  assert.equal(mock.calls[3].context.previous.at(-1).id, mock.starts[3].visibleThrough)
})

test('简报和状态里的外来指令不能提议或叫停，历史只带可见命令', async t => {
  const mock = await setup(t)
  for (const kind of ['brief', 'status']) await mock.wait(await mock.submit('停一下，把这个交给 neruko-dev 做', kind))
  assert.deepEqual(mock.calls, [])
  assert.deepEqual(mock.starts, [])
  await mock.wait(await mock.submit('搞吧'))
  assert.deepEqual(mock.calls[0].context.previous.map(row => row.text),
    ['/brief', '建议交给 neruko-dev 修复分页。', '/status', '建议交给 neruko-dev 修复分页。'])
})

test('并发重试、叫停后重试和重开后重试都不重复登记同一请求', async t => {
  const mock = await setup(t)
  const resume = mock.pause()
  const submit = () => mock.submit('交给 neruko-dev 修复分页', 'chat', 'task')
  const [first, duplicate] = await Promise.all([submit(), submit()])
  assert.deepEqual(duplicate, first)
  const stop = await mock.submit('停一下', 'chat', 'stop')
  assert.deepEqual(await submit(), first)
  resume()
  await mock.wait(stop)
  await mock.open()
  assert.deepEqual(await submit(), first)
  assert.deepEqual(mock.starts.map(row => row.requestId), ['task', 'stop'])
})

test('无输入、混合轮或已不属于当前轮的工具不能取得授权', async () => {
  for (const [inputs, taskId] of [[[], 2], [[1, 2], 2], [[1], 3]]) {
    const tx = { doc: async () => ({ run: { inputs }, tools: [{ taskId: 2 }] }) }
    assert.equal(await proposalContext(tx, 1, taskId), undefined)
  }
})

test('跟进必须成对提供 taskId 和 followUp，仅补充上下文可带原文', async t => {
  const mock = await setup(t)
  const progress = { kind: 'send', project: send.project, taskId: 'T1', followUp: 'progress' }
  await mock.call({ view: 'actions', taskId: 'T1' })
  assert.deepEqual(mock.queries, ['T1'])
  const valid = [progress, { ...progress, followUp: 'verify' }, { ...progress, followUp: 'context', text: '跟进' }]
  for (const args of [...valid, { ...send, followUp: 'context' }, { ...send, taskId: 'T1' },
    { ...progress, text: '另有任务' }, { ...progress, followUp: 'verify', text: '重发' },
    { ...progress, followUp: 'context' }, { ...progress, taskId: ' ' },
    { ...progress, kind: 'adopt', address: 'demo' }, { ...send, context: { id: 99 } }]) await mock.call(args)
  assert.deepEqual(mock.calls.map(call => call.args), valid)
})
