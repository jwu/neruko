import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import neruko from '../extensions/neruko.js'

const ready = () => ({ type: 'ready', address: `direct:${randomUUID()}` })
const request = () => ({ type: 'message', id: randomUUID(), message: '/quit\n项目进展？' })
const line = frame => JSON.stringify(frame) + '\n'

function load(home, project) {
  const handlers = {}, queue = [], tools = {}
  const original = process.env
  try {
    process.env = { ...original, NERUKO_HOME: home, NERUKO_AGENT_PROJECT: project }
    neruko({
      on(name, handler) { handlers[name] = handler },
      registerTool(tool) { tools[tool.name] = tool },
      sendMessage(message, options) { queue.push({ message, options }) },
    })
  } finally { process.env = original }
  return { handlers, queue, tools }
}

test('未显式指定合法项目名和绝对数据路径时不接入 Pi', () => {
  for (const [home, project] of [['', 'demo'], ['./data', 'demo'], ['/tmp', ''], ['/tmp', '../demo']]) {
    assert.deepEqual(load(home, project), { handlers: {}, queue: [], tools: {} })
  }
})

async function setup(t) {
  const home = mkdtempSync('/tmp/neruko-pi-')
  mkdirSync(join(home, '.host'), { mode: 0o700 })
  const server = createServer()
  const { handlers, queue, tools } = load(home, 'demo')
  t.after(() => {
    handlers.session_shutdown()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  server.listen(join(home, '.host', 'agents'))
  await once(server, 'listening')
  async function accept() {
    const [socket] = await once(server, 'connection')
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    async function read() {
      const { value, done } = await lines.next()
      if (!done) return JSON.parse(value)
    }
    assert.deepEqual(await read(), { type: 'hello', project: 'demo', cwd: '/demo', sessionId: 'test-session', reportAck: true })
    return { socket, read }
  }
  const first = accept()
  handlers.session_start({}, { cwd: '/demo', sessionManager: { getSessionId: () => 'test-session' } })
  const report = (id, message) => tools.neruko_report.execute('call', { id, message })
  return { ...await first, handlers, queue, report, accept, tool: tools.neruko_report }
}

test('Pi 排队后确认，独立回报指定请求一次，不转发私人回答', { timeout: 5000 }, async t => {
  const { socket, read, queue, handlers, report } = await setup(t)
  const a = request(), b = request()
  const data = Buffer.from(line(ready()) + line(a) + line(b))
  const split = data.indexOf('项') + 1
  socket.write(data.subarray(0, split))
  socket.write(data.subarray(split))
  for (const [i, { id, message }] of [a, b].entries()) {
    assert.deepEqual(await read(), { type: 'ack', id })
    assert.deepEqual(queue[i].options, { triggerTurn: true, deliverAs: 'followUp' })
    assert.equal(queue[i].message.display, true)
    for (const text of [id, message, 'neruko_report']) assert.ok(queue[i].message.content.includes(text))
  }
  await handlers.agent_end?.({ messages: [{ role: 'assistant', content: [{ type: 'text', text: '私人回答' }] }] })
  await assert.rejects(report('unknown', '无效编号'))
  await assert.rejects(report(a.id, '  '))
  await assert.rejects(report(a.id, '无效\0正文'))
  await assert.rejects(report(a.id, '超'.repeat(22000)))
  for (const { id } of [b, a]) {
    assert.match((await report(id, '已完成')).content[0].text, /尚未确认/)
    await assert.rejects(report(id, '重复'))
    assert.deepEqual(await read(), { type: 'report', id, message: '已完成' })
  }
})

test('Pi 结构化回报沿用请求编号，拒绝伪造字段且允许纠正后重试', { timeout: 5000 }, async t => {
  const { socket, read, tool } = await setup(t)
  const a = request()
  socket.write(line(ready()) + line(a))
  assert.deepEqual(await read(), { type: 'ack', id: a.id })
  const schema = tool.parameters.properties.event
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.taskId, undefined)
  const event = { eventId: 'decision-1', kind: 'ask', result: '是否切换？', options: ['立即', '稍后'] }
  const send = input => tool.execute('call', { id: a.id, ...input })
  for (const fields of [{ taskId: randomUUID() }, { source: 'cli' }, { sequence: 0 }])
    await assert.rejects(send({ event: { ...event, ...fields } }))
  await assert.rejects(send({ event, message: '私人内容' }))
  await send({ event })
  const { message, ...frame } = await read()
  assert.deepEqual(frame, { type: 'report', id: a.id })
  assert.deepEqual(JSON.parse(message), { taskId: a.id, ...event })
  await assert.rejects(send({ event }))
})

test('协商回执后等待收录编号，容量不足只允许显式同文重试', { timeout: 3000 }, async t => {
  const { socket, read, report } = await setup(t)
  const a = request(), { id } = a
  socket.write(line({ ...ready(), reportAck: true }) + line(a))
  assert.deepEqual(await read(), { type: 'ack', id })
  const frame = { type: 'report', id, message: '完成' }
  const first = assert.rejects(report(id, frame.message), { code: 'inbox_busy' })
  assert.deepEqual(await read(), frame)
  await assert.rejects(report(id, frame.message))
  socket.write(line({ type: 'report_ack', id, status: 'retry' }))
  await first
  await assert.rejects(report(id, '新消息'))
  const second = report(id, frame.message)
  assert.deepEqual(await read(), frame)
  socket.write(line({ type: 'report_ack', id, status: 'accepted', reportId: 17 }))
  assert.deepEqual((await second).details, { id, reportId: 17 })
  await assert.rejects(report(id, frame.message))
})

test('缺少入库编号、断线和超时均为未知，不重发', { timeout: 3000 }, async t => {
  const { socket, read, report } = await setup(t)
  const a = request(), b = request(), c = request()
  socket.write(line({ ...ready(), reportAck: true }) + line(a) + line(b) + line(c))
  for (const { id } of [a, b, c]) assert.deepEqual(await read(), { type: 'ack', id })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const item of [a, b, c]) {
    const { id } = item
    const unknown = assert.rejects(report(id, '原文'), { code: 'outcome_unknown' })
    assert.deepEqual(await read(), { type: 'report', id, message: '原文' })
    if (item === a) socket.write(line({ type: 'report_ack', id, status: 'accepted' }))
    if (item === b) t.mock.timers.tick(5001)
    if (item === c) socket.destroy()
    await unknown
    await assert.rejects(report(id, '原文'))
  }
})

test('握手前的消息不能排队或确认', { timeout: 5000 }, async t => {
  const { socket, queue, read } = await setup(t)
  socket.write(line(request()))
  assert.equal(await read(), undefined)
  assert.equal(queue.length, 0)
})

test('Pi 断线后只重新注册，旧请求失效，退出释放连接', { timeout: 5000 }, async t => {
  const { socket, read, accept, queue, handlers, report } = await setup(t)
  const a = request(), b = request()
  socket.write(line(ready()) + line(a))
  assert.deepEqual(await read(), { type: 'ack', id: a.id })
  const connected = accept()
  socket.destroy()
  const next = await connected
  next.socket.write(line(ready()) + line(b))
  assert.deepEqual(await next.read(), { type: 'ack', id: b.id })
  await assert.rejects(report(a.id, '迟到'))
  assert.equal(queue.length, 2)
  const closed = once(next.socket, 'close')
  handlers.session_shutdown()
  await closed
  await assert.rejects(report(b.id, '已退出'))
})
