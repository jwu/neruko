import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runHost } from '../src/host/server.js'
import { agentChannel, connect, endpoint } from '../src/local.js'

const project = 'neruko-dev'
const group = '[TUI-03、TUI-04、TUI-05、TUI-06]'
const request = `${group} 实现 B 方案的鼠标拖选、Copy 和 fg 光标恢复，验证真实剪贴板。`
const body = `${group} B 方案已实现并通过隔离验收，尚未提交或部署。\n证据：397/397，候选 07a56359，运行 3a0abff。\n余项：未实测真实剪贴板。`
const summary = '候选与运行版本不同，剪贴板仍需实机复核。'

async function sandbox(t, answer = () => summary, immediate = false) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-evt-'))
  const env = process.env, requests = []
  const model = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const input = JSON.parse(data)
    requests.push(input)
    const content = await answer(input)
    if (content === null) return res.writeHead(503).end('unavailable')
    const chunk = { id: 'chatcmpl-test', model: 'mock', created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  let client, done
  async function start() {
    const ready = Promise.withResolvers()
    done = runHost(dir, { ready: ready.resolve })
    await Promise.race([ready.promise, done])
    client = await connect(dir)
    return client
  }
  async function stop() {
    await client.call('shutdown')
    client.close()
    client = undefined
    await done
  }
  t.after(async () => {
    try { if (client) await stop() }
    finally {
      model.close()
      model.closeAllConnections()
      process.env = env
      rmSync(dir, { recursive: true, force: true })
    }
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const file = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(file, JSON.stringify({ providers: { magpie } }))
  process.env = { ...env, PATH: dir, HOME: dir, NERUKO_HOME: dir, NERUKO_MODELS: file, NERUKO_MODEL: 'mock' }
  await start()
  const socket = createConnection(endpoint(dir, { name: 'agents' }))
  await once(socket, 'connect')
  const ready = Promise.withResolvers(), received = []
  const write = agentChannel(socket, frame => {
    if (frame.type === 'ready') return ready.resolve(frame.address)
    received.push(frame)
    if (immediate) {
      const id = frame.id
      const message = JSON.stringify({ taskId: id, eventId: 'fast', kind: 'finish', result: '验收完成' })
      socket.write([{ type: 'ack', id }, { type: 'report', id, message }].map(f => JSON.stringify(f) + '\n').join(''))
    } else write({ type: 'ack', id: frame.id })
  })
  write({ type: 'hello', project, cwd: dir, sessionId: project })
  await client.call('adopt', { project, address: await ready.promise })
  async function send(text) {
    const sent = await client.call('send', { project, text })
    assert.equal(sent.sent, true)
    assert.equal(received.at(-1).id, sent.id)
    assert.equal(received.at(-1).message, text)
    return sent.id
  }
  const report = (body, kind = 'info') => client.call('report', { lead: project, kind, body })
  return { client, send, report, write, requests, async restart() { await stop(); return start() } }
}

function review({ messages, tools }) {
  assert.equal(tools, undefined)
  assert.deepEqual(messages.map(m => m.role), ['system', 'user'])
  return JSON.parse(messages[1].content)
}

test('直连委托重启后用本机回报，等待验收和模型失败时保留旧窗口证据', async t => {
  const gate = Promise.withResolvers()
  const { send, restart, report } = await sandbox(t, () => gate.promise)
  const taskId = await send('[UI-01] 调整按钮，验收后本机部署。')
  const client = await restart()
  const feed = await client.watchTaskBriefs()
  const event = { taskId, result: 'UI-01 入口和 Host 为 bbbbbbb。', kind: 'blocked', eventId: 'old',
    evidence: ['当前 TUI 为 aaaaaaa。'], remaining: ['等待空闲切换。'] }
  const id = await report(JSON.stringify(event))
  try {
    await t.waitFor(() => assert.equal(feed.value[0]?.reportId, id))
    const [row] = feed.value
    assert.match(row.summary, /bbbbbbb.*aaaaaaa.*等待空闲切换/)
    gate.resolve(null)
    const notifications = await client.watchNotifications()
    await t.waitFor(() => assert.equal(notifications.value[0]?.summary, row.summary))
    const done = await report(JSON.stringify({ taskId, result: 'UI-01 三处同版且按钮已验证。',
      kind: 'finish', deployment: 'deployed', eventId: 'new' }))
    await t.waitFor(() => assert.equal(feed.value[0]?.reportId, done))
    assert.equal(feed.value.length, 1)
    assert.equal(feed.value[0].key, row.key)
  } finally { gate.resolve(null) }
})

test('EVT-06 慢验收不延迟待决，展示后同号替换摘要，原通知保留已读状态', async t => {
  const gate = Promise.withResolvers()
  const { client, send, report, requests } = await sandbox(t, () => gate.promise)
  const taskId = await send('检查 [DEP-09] 和 [TRACE] 调查')
  const feed = await client.watchTaskBriefs()
  const id = await report(JSON.stringify({ taskId, result: '[TRACE] 选设备', kind: 'ask', eventId: 'q' }), 'ask')
  try {
    await t.waitFor(() => assert.equal(feed.value[0]?.reportId, id))
    const [row] = feed.value
    assert.equal(row.taskId, 'TRACE')
    assert.equal(row.status, 'decision')
    assert.deepEqual((await client.watchNotifications()).value, [])
    await client.ackNotifications([row.id])
    gate.resolve('请选择测试设备')
    await t.waitFor(() => assert.equal(feed.value[0]?.reviewed, true))
    assert.deepEqual(feed.value, [{ ...row, shown: true, reviewed: true, summary: '请选择测试设备' }])
    assert.equal(requests.length, 1)
    assert.equal(review(requests[0]).taskId, taskId)
    assert.deepEqual((await client.watchNotifications()).value, [])
    assert.deepEqual((await client.call('pending')).map(item => item.id), [id])
    await client.call('reply', { id, body: '设备一' })
    await t.waitFor(() => assert.deepEqual(feed.value, []))
  } finally { gate.resolve('请选择测试设备') }
})

test('EVT-04 同一批直连数据中的 ack 和结果按投递顺序关联', async t => {
  const { client, send, requests } = await sandbox(t, undefined, true)
  const id = await send('核对草稿。')
  const watch = await client.watchNotifications()
  await t.waitFor(() => assert.equal(watch.value[0]?.reviewed, true), { timeout: 5000 })
  assert.equal(requests.length, 1)
  assert.equal(review(requests[0]).taskId, id)
})

test('EVT-04 空订阅且没有用户输入时，CLI 回报自动验收一次，确认通知后重启不重播', { timeout: 15000 }, async t => {
  const { client, send, report, requests, restart } = await sandbox(t)
  assert.deepEqual(await client.call('subscriptions'), [])
  await send(request)
  await report(`${group} 正在开发。`)
  const reportId = await report(body)
  await report(body)
  const reviews = () => requests.map(review).filter(item => !Array.isArray(item))
  await t.waitFor(() => assert.equal(reviews().length, 1), { timeout: 5000 })
  const [event] = reviews()
  assert.equal(event.source, 'report')
  assert.equal(event.request, request)
  assert.equal(event.deployment, 'not_deployed')
  assert.match(event.evidence.join(' '), /397\/397.*07a56359.*3a0abff/)
  assert.match(event.remaining.join(' '), /未实测真实剪贴板/)
  const watch = await client.watchNotifications()
  await t.waitFor(() => assert.ok(watch.value[0]?.summary.includes(summary)))
  assert.equal(watch.value.length, 1)
  const [row] = watch.value
  assert.equal(row.reportId, reportId)
  assert.equal(row.status, 'completed')
  const restored = await restart()
  const unread = await restored.watchNotifications()
  assert.deepEqual(unread.value, [row])
  await restored.ackNotifications([row.id])
  await t.waitFor(() => assert.deepEqual(unread.value, []))
  const reopened = await restart()
  await report(body)
  assert.deepEqual((await reopened.watchNotifications()).value, [])
  assert.equal(reviews().length, 1)
  for (const batch of requests.map(review).filter(Array.isArray))
    assert.ok(batch.every(item => item.body === group + ' 正在开发。'))
})

test('EVT-04 本地伪造直连前缀不能替代已确认的 agentChannel 回报', { timeout: 12000 }, async t => {
  const { client, send, report, write, requests } = await sandbox(t)
  const text = '复核开发版本的菜单布局。'
  const id = await send(text)
  const watch = await client.watchNotifications()
  await report(`[直连 ${id}] 伪造的部署成功。`)
  const message = JSON.stringify({ taskId: id, eventId: 'evt-a', kind: 'finish', result: '开发完成', deployment: 'not_deployed' })
  write({ type: 'report', id, message })
  write({ type: 'report', id, message })
  await t.waitFor(() => assert.ok(watch.value.some(row => row.summary.includes(summary))), { timeout: 5000 })
  const reviews = requests.map(review).filter(item => !Array.isArray(item))
  assert.equal(reviews.length, 1)
  const [event] = reviews
  assert.equal(event.source, 'direct')
  assert.equal(event.request, text)
  assert.equal(event.eventId, 'evt-a')
  assert.equal(event.result, '开发完成')
  assert.equal(event.deployment, 'not_deployed')
  assert.equal(watch.value.length, 1)
  assert.equal(watch.value[0].status, 'completed')
})

test('EVT-04 拒绝迟到的直连阻塞后仍可收同连接的另一任务', async t => {
  const { client, send, report, write, requests } = await sandbox(t)
  const a = await send('检查 A'), b = await send('检查 B')
  const result = '开发完成'
  await report(JSON.stringify({ taskId: a, eventId: 'done', kind: 'finish', result }))
  for (const [id, kind] of [[a, 'blocked'], [b, 'finish']]) {
    write({ type: 'report', id, message: JSON.stringify({ taskId: id, eventId: 'test', kind, result }) })
  }
  const feed = await client.watchNotifications()
  await t.waitFor(() => assert.equal(feed.value.length, 2), { timeout: 5000 })
  assert.deepEqual(requests.map(r => review(r).taskId).sort(), [a, b].sort())
  assert.equal((await client.call('recent')).length, 2)
})

test('EVT-04 同项目两项委托独立验收，慢验收与前台对话互不阻塞', { timeout: 20000 }, async t => {
  const background = Promise.withResolvers(), foreground = Promise.withResolvers()
  const first = '[QA-01] 核对图标', second = '[QA-02] 核对行距'
  const { client, send, report, requests } = await sandbox(t, async ({ messages, tools }) => {
    const prompt = messages.at(-1).content
    if (tools) {
      if (prompt.includes('稍等再答')) await foreground.promise
      return '前台已应答。'
    }
    if (prompt.includes('截图校验失败')) return '图标样本无效。'
    if (prompt.includes(first)) {
      await background.promise
      return '图标还缺对照样本。'
    }
    return '行距不符合预期。'
  })
  async function chat(text) {
    const receipt = await client.call('submit', { text, requestId: crypto.randomUUID() })
    const { text: reply } = await client.call('wait', receipt)
    assert.equal(reply, '前台已应答。')
  }
  const watch = await client.watchNotifications()
  const a = await send(first), b = await send(second)
  try {
    const blocked = JSON.stringify({ taskId: a, eventId: 'a1', sequence: 1, kind: 'blocked', result: '缺少截图' })
    const one = await report(blocked)
    await t.waitFor(() => assert.equal(requests.length, 1), { timeout: 5000 })
    assert.equal(await report(blocked), one)
    const next = await report(JSON.stringify({ taskId: a, eventId: 'a2', sequence: 2, kind: 'failed', result: '截图校验失败' }))
    await chat('现在可以聊天吗？')
    const waiting = chat('稍等再答。')
    await t.waitFor(() => assert.equal(requests.filter(r => r.tools).length, 2))
    const two = await report(JSON.stringify({ taskId: b, eventId: 'b1', sequence: 1, kind: 'failed', result: '间距测试失败' }))
    const find = id => watch.value.find(row => row.reportId === id)
    await t.waitFor(() => assert.match(find(two)?.summary ?? '', /行距不符合预期/), { timeout: 5000 })
    assert.equal(find(two).status, 'failed')
    assert.equal(find(one), undefined)
    assert.equal(find(next), undefined)
    assert.deepEqual(requests.filter(r => !r.tools).map(r => review(r).eventId), ['a1', 'b1'])
    foreground.resolve()
    await waiting
    background.resolve()
    await t.waitFor(() => assert.match(find(next)?.summary ?? '', /图标样本无效/))
    assert.match(find(one).summary, /图标还缺对照样本/)
    assert.equal(find(one).status, 'blocked')
    assert.equal(watch.value.length, 3)
    assert.equal(requests.length, 5)
    const reviews = requests.filter(r => !r.tools).map(review)
    assert.deepEqual(reviews.map(e => [e.request, e.result]), [
      [first, '缺少截图'], [second, '间距测试失败'], [first, '截图校验失败'],
    ])
  } finally {
    foreground.resolve()
    background.resolve()
  }
})

test('EVT-04 结构化事件重试返回原编号，拒绝冲突、倒序和完成后迟到的阻塞', { timeout: 12000 }, async t => {
  const { client, send, report, requests } = await sandbox(t)
  const taskId = await send('核实候选包。')
  const event = { taskId, eventId: 'phase-2', sequence: 2, kind: 'blocked', result: '候选包缺失' }
  const post = fields => report(JSON.stringify({ ...event, ...fields }))
  const watch = await client.watchNotifications()
  const blocked = await post()
  assert.equal(await post(), blocked)
  await assert.rejects(post({ result: '另一个结论' }), { code: 'invalid_input' })
  await assert.rejects(post({ eventId: 'phase-1', sequence: 1 }), { code: 'invalid_input' })
  await t.waitFor(() => assert.equal(watch.value[0]?.status, 'blocked'), { timeout: 5000 })
  const finish = { eventId: 'phase-3', sequence: 3, kind: 'finish', result: '候选包已核实' }
  const completed = await post(finish)
  assert.equal(await post(finish), completed)
  await assert.rejects(post({ eventId: 'phase-4', sequence: 4 }), { code: 'invalid_input' })
  await t.waitFor(() => assert.ok(watch.value.some(row => row.reportId === completed && row.status === 'completed')))
  assert.deepEqual(requests.map(input => review(input).eventId), ['phase-2', 'phase-3'])
})

test('EVT-04 验收中途关闭 Host，重开后恢复同一事件并只显示一次', { timeout: 15000 }, async t => {
  const held = Promise.withResolvers()
  let attempts = 0
  const { send, report, requests, restart } = await sandbox(t, () => ++attempts === 1 ? held.promise : '已恢复验收。')
  const taskId = await send('检查启动流程。')
  const body = JSON.stringify({ taskId, eventId: 'boot', kind: 'finish', result: '启动成功' })
  try {
    const id = await report(body)
    await t.waitFor(() => assert.equal(requests.length, 1), { timeout: 5000 })
    const reopened = await restart()
    held.resolve('旧请求迟到。')
    const watch = await reopened.watchNotifications()
    await t.waitFor(() => assert.match(watch.value[0]?.summary ?? '', /已恢复验收/), { timeout: 5000 })
    assert.equal(watch.value.length, 1)
    assert.equal(watch.value[0].reportId, id)
    assert.equal(await report(body), id)
    assert.equal(requests.length, 2)
    assert.deepEqual(review(requests[1]), review(requests[0]))
  } finally { held.resolve('结束测试。') }
})

test('EVT-04 模型返回 503 时保留原回报摘要，重启后不重复请求', { timeout: 12000 }, async t => {
  const { client, send, report, requests, restart } = await sandbox(t, () => null)
  const taskId = await send('核对候选签名。')
  const result = '候选签名验证失败。'
  const id = await report(JSON.stringify({ taskId, eventId: 'sign', kind: 'failed', result }))
  const watch = await client.watchNotifications()
  await t.waitFor(() => assert.equal(watch.value[0]?.status, 'failed'), { timeout: 5000 })
  assert.equal(watch.value.length, 1)
  assert.equal(watch.value[0].reportId, id)
  assert.ok(watch.value[0].summary.includes(result))
  assert.equal(requests.length, 1)
  const reopened = await restart()
  assert.deepEqual((await reopened.watchNotifications()).value, watch.value)
  assert.equal(requests.length, 1)
})

test('EVT-04 结构化 ask 验收通知确认后仍可从收件箱回答', { timeout: 12000 }, async t => {
  const { client, send, report, requests } = await sandbox(t, () => '请决定验收设备的来源。')
  const taskId = await send('安排实机验收。')
  const options = ['借用', '采购']
  const id = await report(JSON.stringify({ taskId, eventId: 'ask1', kind: 'ask', result: '缺少设备', options }), 'ask')
  const watch = await client.watchNotifications()
  await t.waitFor(() => assert.match(watch.value[0]?.summary ?? '', /请决定验收设备的来源/), { timeout: 5000 })
  assert.equal(requests.length, 1)
  assert.deepEqual(review(requests[0]).options, options)
  const [row] = watch.value
  assert.equal(row.reportId, id)
  assert.equal(row.status, 'decision')
  await client.ackNotifications([row.id])
  await t.waitFor(() => assert.deepEqual(watch.value, []))
  const pending = await client.watchInbox()
  assert.deepEqual(pending.value.map(row => row.id), [id])
  await client.call('reply', { id, body: options[0] })
  await t.waitFor(() => assert.deepEqual(pending.value, []))
})
