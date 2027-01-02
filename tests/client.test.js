import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createClient } from '../src/client.ts'
import { observeClient } from '../src/reconnect.js'
import { connect, observe } from '../src/local.js'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

function peer() {
  const frames = []
  let receive, end, closes = 0
  const client = createClient({
    listen(fn, done) { receive = fn; end = done },
    send(frame) { frames.push(frame) },
    close() { closes++ },
  })
  return {
    client, frames, receive, get closes() { return closes },
    drop() { end(Error('断线')) },
  }
}

test('丢失回执标记结果未知，保留各自编号，明确拒绝和断线后操作除外', async () => {
  const { client, receive, frames, drop } = peer()
  const rejected = client.submit({ text: '' })
  receive({ id: 1, error: { code: 'invalid_input', message: '空' } })
  await assert.rejects(rejected, { code: 'invalid_input' })
  const sent = [client.submit({ text: '问题' }), client.submit({ text: '二', requestId: 'custom' }),
    client.call('start', { project: 'a' }), client.call('send', { project: 'a', text: '您好' }),
    client.call('runNow'), client.call('recordProject'), client.call('enableDaily'), client.call('disableDaily'),
    client.call('decideManagement'), client.decideAction('one', true)]
  drop()
  await Promise.all(sent.map((result, index) => {
    const { id, method, params } = frames[index + 1]
    const expected = { code: 'outcome_unknown', method, frameId: id }
    if (method === 'submit') expected.requestId = params.requestId
    return assert.rejects(result, expected)
  }))
  await assert.rejects(client.submit({ text: '离线' }), /断线/)
  assert.equal(frames.length, 11)
  assert.deepEqual(frames.at(-1).params, { id: 'one', approve: true })
})

test('两种快照齐备才发布，重连后拒绝旧帧，也不重放操作', { timeout: 3000 }, async t => {
  const first = peer(), second = peer()
  const states = []
  const next = Promise.withResolvers()
  let calls = 0
  const session = observeClient(() => {
    if (++calls === 1) return first.client
    next.resolve()
    return second.client
  }, state => states.push(state))
  t.after(session.stop)
  await sleep(0)
  first.receive({ id: 1, value: '草稿' })
  await sleep(0)
  first.receive({ id: 1, value: '回答中' })
  assert.deepEqual(states, [])
  first.receive({ id: 2, value: [1, 2] })
  await sleep(0)
  assert.deepEqual(states, [{ status: 'connected', client: first.client, conversation: '回答中', inbox: [1, 2] }])
  const pending = [first.client.submit({ text: '问题' }), first.client.call('send'), first.client.call('start'),
    first.client.decideAction('two', true)]
  first.drop()
  await Promise.all(pending.map(p => assert.rejects(p, { code: 'outcome_unknown' })))
  await next.promise
  await sleep(0)
  assert.equal(first.closes, 1)
  assert.equal(states[1].status, 'disconnected')
  assert.deepEqual(second.frames.map(f => f.method), ['watchConversation', 'watchInbox'])
  second.receive({ id: 2, value: [2] })
  second.receive({ id: 1, value: '回答' })
  await sleep(0)
  first.receive({ id: 1, value: '旧' })
  first.receive({ id: 2, value: [1, 2] })
  second.receive({ id: 2, value: [] })
  second.receive({ id: 1, value: '新' })
  assert.deepEqual(states.slice(2).map(s => [s.conversation, s.inbox]), [['回答', [2]], ['回答', []], ['新', []]])
  states.at(-1).client.close()
  assert.equal(await session.closed, undefined)
  assert.equal(second.closes, 1)
  assert.equal(calls, 2)
})

test('停止观察取消拨号、半开的订阅及重试等待', { timeout: 2000 }, async () => {
  const late = peer(), dial = Promise.withResolvers()
  let signal
  const session = observeClient(s => { signal = s; return dial.promise }, assert.fail)
  session.stop()
  assert.ok(signal.aborted)
  dial.resolve(late.client)
  assert.equal(await session.closed, undefined)
  assert.equal(late.closes, 1)
  assert.deepEqual(late.frames, [])

  const partial = peer()
  const watch = observeClient(() => partial.client, assert.fail)
  await sleep(0)
  partial.receive({ id: 2, value: [] })
  watch.stop()
  assert.equal(await watch.closed, undefined)
  assert.equal(partial.closes, 1)

  let attempts = 0
  const waiting = Promise.withResolvers()
  const retry = observeClient(() => {
    attempts++
    throw Object.assign(Error('离线'), { code: 'ECONNREFUSED' })
  }, waiting.resolve)
  assert.equal((await waiting.promise).status, 'disconnected')
  retry.stop()
  assert.equal(await retry.closed, undefined)
  await sleep(150)
  assert.equal(attempts, 1)
})

test('订阅拒绝及观察回调失败终止并释放对端', { timeout: 2000 }, async () => {
  for (const rejected of [true, false]) {
    const host = peer()
    const watch = observeClient(() => host.client, () => { throw Error('回调') })
    await sleep(0)
    host.receive({ id: 1, value: '初始' })
    if (rejected) host.receive({ id: 1, error: { code: 'forbidden', message: '拒绝' } })
    else host.receive({ id: 2, value: [] })
    assert.equal((await watch.closed).message, rejected ? '拒绝' : '回调')
    assert.equal(host.closes, 1)
  }
})

test('本机拨号可取消，重试拒绝原目录被换成软链', { timeout: 2000 }, async t => {
  const root = mkdtempSync('/tmp/neruko-client-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'home'), other = join(root, 'other')
  mkdirSync(dir)
  mkdirSync(other)
  const controller = new AbortController()
  const dial = connect(dir, { signal: controller.signal })
  controller.abort()
  await assert.rejects(dial, { name: 'AbortError' })
  const events = []
  const watch = observe(dir, state => {
    events.push(state.status)
    renameSync(dir, join(root, 'original'))
    symlinkSync(other, dir)
  })
  t.after(watch.stop)
  assert.match((await watch.closed).message, /数据目录已改变/)
  assert.equal(existsSync(join(other, '.host')), false)
  assert.deepEqual(events, ['disconnected'])
})

test('重试拒绝原路径上的另一个真实目录，不创建通信目录', { timeout: 2000 }, async t => {
  const root = mkdtempSync('/tmp/neruko-client-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'home'), other = join(root, 'other')
  mkdirSync(dir)
  mkdirSync(other)
  const watch = observe(dir, () => {
    if (existsSync(join(root, 'saved'))) return watch.stop()
    renameSync(dir, join(root, 'saved'))
    renameSync(other, dir)
  })
  t.after(watch.stop)
  const error = await watch.closed
  assert.equal(existsSync(join(dir, '.host')), false)
  assert.match(error.message, /数据目录已改变/)
})
