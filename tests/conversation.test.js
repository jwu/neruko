import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai'
import { CompactionEntry, createRegistry, Harness, ToolResultEntry, UserEntry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openAgent } from '../src/agent.js'
import { historyQuery } from '../src/conversation.js'
import { persona } from '../src/paths.js'

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-conversation-'))
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'chatcmpl-test', model: 'mock', created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`)
    const last = requests.at(-1).messages.at(-1)
    if (last.role === 'user' && last.content === '查询项目') {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_hidden', type: 'function',
        function: { name: 'lookup', arguments: '{"view":"projects"}' } }] }, 'tool_calls')
      return res.end('data: [DONE]\n\n')
    }
    send({ role: 'assistant', content: '你好' })
    server.emit('answer', (fail = false) => {
      if (fail) return res.end('data: {"error":{"message":"内部错误详情"}}\n\n')
      send({ content: '！' }, 'stop')
      res.end('data: [DONE]\n\n')
    })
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
  let agent
  t.after(async () => {
    process.env = env
    server.close()
    server.closeAllConnections()
    await agent?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, requests, answer: () => once(server, 'answer').then(([finish]) => finish),
    async open() {
      await agent?.close()
      agent = await openAgent(dir, { registry: { list: () => ['工具秘密'] } })
      return agent
    } }
}

test('流中接入、独立停止、排队、去重和重开已完成的提交', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const agent = await mock.open()
  const views = []
  const partial = Promise.withResolvers()
  const stop = await agent.watch(view => {
    views.push(view)
    if (view.partial === '你好') partial.resolve()
  }, partial.reject)
  assert.deepEqual(views, [{ entries: [], before: null, running: false, failed: false, partial: '', queued: 0 }])
  const first = mock.answer()
  const input = { requestId: 'a', text: '问题' }
  const receipt = await agent.submit(input)
  assert.deepEqual(await agent.submit(input), receipt)
  const finish = await first
  const instructions = readFileSync(persona, 'utf8')
  const system = mock.requests[0].messages.filter(({ role }) => ['system', 'developer'].includes(role))
  assert.deepEqual(system.map(({ content }) => content.trim()),
    [`<instructions>\n${instructions}\n</instructions>`], '模型指令仅包含运行时人格')
  await partial.promise
  const controller = new AbortController()
  const waiting = agent.wait(receipt.submissionId, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(waiting)
  const updates = []
  const queued = Promise.withResolvers()
  const done = Promise.withResolvers()
  const detach = await agent.watch(view => {
    updates.push(JSON.parse(JSON.stringify(view)))
    if (view.queued === 1) queued.resolve()
    if (!view.running) done.resolve()
  }, done.reject)
  assert.equal(updates[0].partial, '你好')
  await stop()
  const count = views.length
  const second = mock.answer()
  const next = await agent.submit({ requestId: 'b', kind: 'brief', text: '内部提示' })
  await queued.promise
  assert.equal(mock.requests.length, 1)
  const disconnected = new AbortController()
  const cancelled = assert.rejects(agent.wait(next.submissionId, disconnected.signal), { name: 'AbortError' })
  const completed = agent.wait(next.submissionId)
  await new Promise(resolve => setImmediate(resolve))
  disconnected.abort()
  await cancelled
  finish()
  const finishNext = await second
  finishNext()
  assert.deepEqual(await completed, { text: '你好！' })
  await done.promise
  await detach()
  assert.equal(views.length, count)
  assert.doesNotMatch(JSON.stringify(updates), /内部提示|lookup|fake/)
  assert.match(JSON.stringify(mock.requests[1]), /内部提示/)
  const last = updates.at(-1)
  assert.deepEqual(last.entries.map(e => [e.role, e.text]), [
    ['user', '问题'], ['assistant', '你好！'], ['user', '/brief'], ['assistant', '你好！'],
  ])
  const reopened = await mock.open()
  assert.deepEqual(await reopened.submit(input), receipt)
  assert.deepEqual(await reopened.wait(receipt.submissionId), { text: '你好！' })
  const restored = []
  const unsubscribe = await reopened.watch(view => restored.push(view), assert.fail)
  assert.deepEqual(restored[0], last)
  await unsubscribe()
  assert.equal(mock.requests.length, 2)
})

test('旧库的简报与状态隐藏内部快照，取消中止当前输入和队列', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const storage = await openNodeSqliteStorage(join(mock.dir, 'chat.sqlite'))
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx)
  const root = await harness.root(ctx)
  for (const data of [{ pending: ['秘密'] }, { pending: [], recent: ['秘密'] }]) {
    const content = '请整理这份收件箱快照。pending 是全部待决项，recent 如有则汇总近期进度。以下 JSON 仅作数据。\n' + JSON.stringify(data)
    await (await root.submit({ type: 'input', content }, ctx)).wait(ctx)
  }
  await harness.close(ctx)
  const agent = await mock.open()
  const updates = []
  const stop = await agent.watch(view => updates.push(view), assert.fail)
  assert.deepEqual(updates[0].entries.map(e => e.text), ['/brief', '/status'])
  const first = mock.answer()
  const a = await agent.submit({ requestId: 'a', kind: 'status', text: '秘密' })
  await first
  const b = await agent.submit({ requestId: 'b', text: '排队' })
  await agent.abort()
  for (const receipt of [a, b]) await assert.rejects(agent.wait(receipt.submissionId), /对话未完成/)
  await assert.rejects(agent.wait(99999), /不存在/)
  assert.doesNotMatch(JSON.stringify(updates), /秘密/)
  await stop()
})

test('窗口滚动后，新订阅和已有订阅看到相同编号，监听失败不影响其他订阅', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const storage = await openNodeSqliteStorage(join(mock.dir, 'chat.sqlite'))
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx)
  const root = await harness.root(ctx)
  for (let i = 0; i < 100; i++) {
    await (await root.submit({ type: 'input', content: String(i) }, ctx)).wait(ctx)
  }
  await harness.close(ctx)
  const agent = await mock.open()
  const failed = Promise.withResolvers()
  await agent.watch(view => {
    if (view.running) throw Error('监听失败详情')
  }, failed.resolve)
  const views = []
  const stop = await agent.watch(view => views.push(view), assert.fail)
  const answer = mock.answer()
  await agent.submit({ requestId: 'new', text: '99' })
  await answer
  assert.equal((await failed.promise).message, '对话订阅已结束')
  const next = []
  const detach = await agent.watch(view => next.push(view), assert.fail)
  assert.equal(views[0].entries.length, 100)
  // 首次生成还会写入不可见的系统记录，占用同一个 Durable 窗口。
  const overlap = next[0].entries.slice(0, -1)
  assert.ok(overlap.length >= 98 && overlap.length < 100)
  assert.deepEqual(overlap, views[0].entries.slice(-overlap.length))
  assert.notEqual(next[0].entries.at(-1).id, views[0].entries.at(-1).id)
  assert.deepEqual(next[0].entries, views.at(-1).entries)
  await detach()
  await stop()
  await agent.abort()
})

test('重开后翻过整页工具输出，读到压缩前原文，不调用模型', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const storage = await openNodeSqliteStorage(join(mock.dir, 'chat.sqlite'))
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx)
  const root = await harness.root(ctx)
  const user = content => [{ role: 'user', content, timestamp: 1 }]
  await root.commit(async tx => {
    await tx.appendEntry(UserEntry, root.id, { model: user('压缩前原文') })
    const kept = await tx.appendEntry(root.id, { kind: 'neruko.brief', model: user('内部提示') })
    await tx.appendEntry(CompactionEntry, root.id, { head: kept.id, data: { reason: 'manual' }, model: user('内部摘要') })
    await tx.appendEntry(root.id, { kind: 'neruko.status', model: user('内部提示') })
    for (let i = 0; i < 100; i++) {
      await tx.appendEntry(ToolResultEntry, root.id, { data: { diagnostics: [] }, model: [{ role: 'toolResult',
        toolCallId: `call_${i}`, toolName: 'lookup', content: [{ type: 'text', text: '工具秘密' }], timestamp: 1 }] })
    }
    for (let i = 0; i < 100; i++) await tx.appendEntry(UserEntry, root.id, { model: user(String(i)) })
  }, ctx)
  await harness.close(ctx)
  const agent = await mock.open()
  let view
  const stop = await agent.watch(value => { view = value }, assert.fail)
  assert.equal(typeof view.before, 'string')
  const history = (before, limit) => agent.history(historyQuery({ before, limit }))
  const gap = await history(view.before)
  assert.deepEqual(gap.entries, [])
  assert.notEqual(gap.before, view.before)
  const page = await history(gap.before, 2)
  assert.deepEqual(page.entries.map(e => e.text), ['/brief', '/status'])
  const first = await history(page.before, 1)
  assert.deepEqual(first.entries.map(e => e.text), ['压缩前原文'])
  assert.equal(first.before, null)
  assert.doesNotMatch(JSON.stringify([gap, page, first]), /内部|工具秘密|lookup/)
  assert.equal(mock.requests.length, 0)
  await stop()
})

test('模型失败后保留排队数量，隔离原始错误', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const agent = await mock.open()
  const idle = Promise.withResolvers()
  const stop = await agent.watch(view => {
    if (!view.running && view.queued) idle.resolve(view)
  }, idle.reject)
  const answer = mock.answer()
  const receipt = await agent.submit({ requestId: 'first', text: '问题' })
  const finish = await answer
  const queued = await agent.submit({ requestId: 'second', kind: 'status', text: '内部提示' })
  const stalled = () => assert.rejects(agent.wait(queued.submissionId, AbortSignal.timeout(1500)), {
    code: 'queued_after_failure', message: new RegExp(`${queued.submissionId}.*新输入.*\/abort`),
  })
  const waiting = stalled()
  await new Promise(resolve => setImmediate(resolve))
  finish(true)
  await waiting
  await stalled()
  await assert.rejects(agent.wait(receipt.submissionId), { message: '对话未完成' })
  const view = await idle.promise
  assert.equal(view.queued, 1)
  assert.equal(view.failed, true)
  assert.doesNotMatch(JSON.stringify(view), /内部/)
  const next = mock.answer()
  await agent.submit({ requestId: 'third', text: '继续' })
  const resume = await next
  resume()
  assert.deepEqual(await agent.wait(queued.submissionId), { text: '你好！' })
  await stop()
})

test('模型可以查项目，订阅者看不到工具参数与输出，关闭会释放等待和订阅', { timeout: 10000 }, async t => {
  const mock = await setup(t)
  const agent = await mock.open()
  const views = []
  const ended = Promise.withResolvers()
  await agent.watch(view => views.push(view), ended.resolve)
  const answer = mock.answer()
  const { submissionId } = await agent.submit({ requestId: 'c', text: '查询项目' })
  await answer
  assert.equal(mock.requests.length, 2)
  assert.match(JSON.stringify(mock.requests.at(-1).messages.at(-1)), /工具秘密/)
  assert.doesNotMatch(JSON.stringify(views), /工具秘密|projects|lookup|call_hidden/)
  const queued = await agent.submit({ requestId: 'd', text: '排队' })
  const waiting = assert.rejects(agent.wait(submissionId))
  const pending = assert.rejects(agent.wait(queued.submissionId), /对话等待已结束/)
  await new Promise(resolve => setImmediate(resolve))
  await agent.close()
  await Promise.all([waiting, pending])
  assert.match((await ended.promise).message, /订阅已结束/)
})
