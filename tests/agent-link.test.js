import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { openAgentLink } from '../src/host/agent-link.js'

const hello = { type: 'hello', project: 'demo', cwd: '/demo', sessionId: 'session-1' }
const frame = value => JSON.stringify(value) + '\n'

function sandbox(t) {
  const dir = mkdtempSync('/tmp/neruko-link-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function setup(t, options) {
  const dir = sandbox(t), reports = []
  const link = await openAgentLink(dir, { report: value => reports.push(value), ...options })
  t.after(() => link.close())
  async function connect(identity = hello) {
    const socket = createConnection(join(dir, '.host', 'agents'))
    await once(socket, 'connect')
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    const read = async () => JSON.parse((await lines.next()).value)
    const write = value => socket.write(frame(value))
    write(identity)
    return { socket, read, write }
  }
  return { dir, link, reports, connect }
}

test('直连只列已登记的会话，按连接分配地址，断开后不能复用旧地址', { timeout: 3000 }, async t => {
  const { link, dir, connect } = await setup(t)
  assert.equal(statSync(join(dir, '.host')).mode & 0o777, 0o700)
  const peer = await connect()
  const legacy = await peer.read(), { address } = legacy
  assert.deepEqual(legacy, { type: 'ready', address })
  assert.match(address, /^direct:[a-f0-9-]{36}$/)
  assert.deepEqual(link.list(), [{ address, machine: 'local', cwd: '/demo', project: 'demo', sessionId: 'session-1', status: 'online' }])
  const duplicate = await connect()
  await once(duplicate.socket, 'close')
  assert.equal(link.list()[0].address, address)
  peer.socket.end()
  await once(peer.socket, 'close')
  const replacement = await connect()
  assert.notEqual((await replacement.read()).address, address)
  await assert.rejects(link.send(address, '旧地址'))
})

test('拒绝其他用户可进入的通信目录', async t => {
  const dir = sandbox(t)
  mkdirSync(join(dir, '.host'), { mode: 0o755 })
  chmodSync(join(dir, '.host'), 0o755)
  await assert.rejects(openAgentLink(dir, { report() {} }), /独占/)
})

test('同项目多会话按地址隔离，乱序确认后只接受本连接的一次显式回报', { timeout: 3000 }, async t => {
  const { link, reports, connect } = await setup(t)
  const a = await connect(), b = await connect({ ...hello, sessionId: 'session-2' })
  const { address } = await a.read(), other = await b.read()
  assert.equal(link.list().length, 2)
  const first = link.send(address, '第一条'), second = link.send(address, '第二条')
  const one = await a.read(), two = await a.read()
  assert.deepEqual(one, { type: 'message', id: one.id, message: '第一条' })
  assert.equal(two.message, '第二条')
  assert.notEqual(one.id, two.id)
  const report = { type: 'report', id: one.id, message: '完成' }
  a.write({ ...report, message: '未确认' })
  a.write({ type: 'ack', id: two.id })
  assert.deepEqual(await second, { address, sent: true, id: two.id })
  a.write({ type: 'ack', id: one.id })
  assert.deepEqual(await first, { address, sent: true, id: one.id })
  assert.deepEqual(reports, [])
  b.write({ ...report, message: '跨连接' })
  const third = link.send(other.address, '第三条')
  const three = await b.read()
  assert.equal(three.message, '第三条')
  b.write({ type: 'ack', id: three.id })
  await third
  a.socket.end(frame({ ...report, project: 'fake', address: other.address }) + frame(report))
  await once(a.socket, 'close')
  assert.deepEqual(reports, [{ address, project: 'demo', cwd: '/demo', id: one.id, message: '完成' }])
})

test('超时和断线均不重发，迟到回执不能授予回报权限', { timeout: 3000 }, async t => {
  const { link, reports, connect } = await setup(t, { timeoutMs: 80 })
  const peer = await connect(), { address } = await peer.read()
  const failed = assert.rejects(link.send(address, '超时'), { code: 'outcome_unknown' })
  const { id } = await peer.read()
  await failed
  peer.write({ type: 'ack', id })
  peer.write({ type: 'report', id, message: '超时回报' })
  const lost = assert.rejects(link.send(address, '断线'), { code: 'outcome_unknown' })
  assert.equal((await peer.read()).message, '断线')
  peer.socket.end()
  await lost
  assert.deepEqual(reports, [])
  assert.deepEqual(link.list(), [])
})

test('限长按 UTF-8 和换行计，拒绝超长发送后仍可用，超长输入只断开违规连接', { timeout: 3000 }, async t => {
  const { link, connect } = await setup(t)
  const a = await connect(), b = await connect({ ...hello, sessionId: 'session-2' })
  const { address } = await a.read()
  await b.read()
  const overhead = Buffer.byteLength(frame({ type: 'message', id: '0'.repeat(36), message: '中' }))
  const message = '中' + 'a'.repeat(65536 - overhead)
  await assert.rejects(link.send(address, message + 'a'), /64 KiB/)
  b.socket.write('中'.repeat(21845) + 'a')
  await once(b.socket, 'close')
  const sent = link.send(address, message)
  const request = await a.read()
  assert.equal(request.message, message)
  a.write({ type: 'ack', id: request.id })
  await sent
})

test('无效登记和回报处理失败只关闭对应连接', { timeout: 3000 }, async t => {
  const { link, connect } = await setup(t, { report() { throw Error('模拟失败') } })
  for (const invalid of [{ cwd: 'relative' }, { project: '/bad' }, { sessionId: '' }]) {
    const peer = await connect({ ...hello, ...invalid })
    await once(peer.socket, 'close')
  }
  const peer = await connect(), { address } = await peer.read()
  const sent = link.send(address, '回报测试')
  const { id } = await peer.read()
  peer.write({ type: 'ack', id })
  await sent
  peer.write({ type: 'report', id, message: '完成' })
  await once(peer.socket, 'close')
  const next = await connect()
  assert.equal((await next.read()).type, 'ready')
})

async function acknowledged(t, report) {
  const { link, connect } = await setup(t, { report })
  const peer = await connect({ ...hello, reportAck: true })
  const { address, reportAck } = await peer.read()
  assert.equal(reportAck, true)
  const sent = link.send(address, '核对结果')
  const { id } = await peer.read()
  peer.write({ type: 'ack', id })
  await sent
  return { ...peer, id, submit: message => peer.write({ type: 'report', id, message }) }
}

test('直连协商后等待提交，同号同文复用在途和已提交回执，同号异文拒收', { timeout: 3000 }, async t => {
  const db = Promise.withResolvers(), calls = []
  const { read, write, submit, id } = await acknowledged(t, event => {
    calls.push(event)
    return db.promise
  })
  submit('原文')
  submit('原文')
  submit('改写')
  const ack = { type: 'report_ack', id, status: 'accepted', reportId: 79 }
  assert.deepEqual(await read(), { type: 'report_ack', id, status: 'rejected' })
  db.resolve(79)
  assert.deepEqual(await read(), ack)
  assert.deepEqual(await read(), ack)
  submit('原文')
  assert.deepEqual(await read(), ack)
  submit('改写')
  assert.deepEqual(await read(), { type: 'report_ack', id, status: 'rejected' })
  write({ type: 'report', id: 'fake', message: '原文' })
  assert.deepEqual(await read(), { type: 'report_ack', id: 'fake', status: 'rejected' })
  assert.deepEqual(calls.map(event => event.message), ['原文'])
})

test('改绑和无效内容明确拒收，不能换正文再报', { timeout: 3000 }, async t => {
  for (const code of ['forbidden', 'invalid_input']) {
    let calls = 0
    const { read, submit, id } = await acknowledged(t, async () => {
      calls++
      throw Object.assign(Error('不向对端暴露'), { code })
    })
    for (const message of ['原文', '改写', '原文']) {
      submit(message)
      assert.deepEqual(await read(), { type: 'report_ack', id, status: 'rejected' })
    }
    assert.equal(calls, 1)
  }
})

test('容量不足允许同文显式重试，未知错误不释放回报权限', { timeout: 3000 }, async t => {
  let count = 0
  const { read, submit, id } = await acknowledged(t, async () => {
    if (++count === 1) throw Object.assign(Error(), { code: 'inbox_busy' })
    throw Error('内部信息')
  })
  for (const [text, status] of [['原文', 'retry'], ['改写', 'rejected'], ['原文', 'unknown'], ['原文', 'unknown']]) {
    submit(text)
    assert.deepEqual(await read(), { type: 'report_ack', id, status })
  }
  assert.equal(count, 2)
})

test('主动关闭立即清空在线会话，未确认发送结果未知', { timeout: 3000 }, async t => {
  const { link, connect } = await setup(t)
  const peer = await connect(), { address } = await peer.read()
  const lost = assert.rejects(link.send(address, '在途消息'), { code: 'outcome_unknown' })
  await peer.read()
  await link.close()
  assert.deepEqual(link.list(), [])
  await lost
})
