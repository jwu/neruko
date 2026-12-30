import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inbox } from '../src/core/inbox.js'
import { operations } from '../src/host/operations.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-operations-'))
  const box = inbox(dir)
  t.after(() => { box.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, box, call: operations(dir, box) }
}
const project = 'demo'
const registration = { project, machine: 'local', cwd: '/repo' }

test('白名单与参数校验在访问项目、执行命令或写入前生效', async t => {
  const { call } = fixture(t)
  for (const method of ['constructor', '__proto__', 'close', 'registry', 'watch', 'ask'])
    await assert.rejects(call(method), { code: 'forbidden' })
  for (const [method, params] of [
    ['pending', null], ['projects', []], ['discover', { role: 'admin' }],
    ['register', { ...registration, cwd: 'relative' }], ['start', { project: 42 }],
    ['send', { project }], ['send', { project, text: '  ' }], ['send', { project, text: 2 }],
    ['report', { lead: 'a', kind: 'ask', body: ' ' }], ['reply', { id: '1', body: 'ok' }],
    ['every', { project, periodMs: 999, body: 'a' }], ['every', { project, periodMs: 1000.5, body: 'a' }],
    ['at', { project, iso: 'bad', body: 'a' }], ['unsubscribe', { project, topic: '?' }],
  ]) await assert.rejects(call(method, params), { code: 'invalid_input' })
  assert.deepEqual(await call('projects'), [])
  assert.deepEqual(await call('recent'), [])
})

test('普通 Host 忽略环境变量注入的预览标志', async t => {
  const previous = process.env.NERUKO_PREVIEW
  process.env.NERUKO_PREVIEW = 'demo abcdef12'
  t.after(() => {
    if (previous === undefined) delete process.env.NERUKO_PREVIEW
    else process.env.NERUKO_PREVIEW = previous
  })
  const { call } = fixture(t)
  await call('register', registration)
  assert.equal((await call('projects'))[0].name, project)
})

test('预览禁止真实项目操作，模拟列表、待决和提醒仍可用', async t => {
  const { dir, call } = fixture(t)
  await call('register', registration)
  const projects = await call('projects')
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = dir
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(__dirname + '/called', '')`, { mode: 0o700 })
  const box = inbox(dir)
  t.after(() => box.close())
  const preview = operations(dir, box, { preview: true })
  for (const [method, params] of [
    ['self'], ['register', { ...registration, cwd: '/other' }], ['discover'],
    ['adopt', { project, address: 't1' }], ['start', { project }], ['send', { project, text: '禁止投递' }],
  ]) await assert.rejects(preview(method, params), { code: 'forbidden', message: /预览/ })
  await assert.rejects(preview.prepare({ kind: 'adopt', project, address: 't1' }), { code: 'forbidden' })
  await assert.rejects(preview.confirm({}), { code: 'forbidden' })
  assert.ok(!existsSync(join(dir, 'called')))
  assert.deepEqual(await preview('projects'), projects)
  const id = await preview('report', { lead: project, kind: 'ask', body: '确认' })
  assert.equal((await preview('pending'))[0].id, id)
  await preview('reply', { id, body: '同意' })
  assert.equal((await preview('recent'))[0].reply, '同意')
  await preview('at', { project, iso: '2020-01-01', body: '提醒' })
  assert.equal((await preview('tick')).length, 1)
})

test('确认使用持久化快照，直连改绑或重连后拒绝投递', async t => {
  const { dir, box } = fixture(t)
  const first = `direct:${crypto.randomUUID()}`, second = `direct:${crypto.randomUUID()}`
  let peers = [first, second].map(address => ({ ...registration, address }))
  const sent = []
  const call = operations(dir, box, { link: { list: () => peers, send: (...args) => sent.push(args) } })
  const adopt = { kind: 'adopt', project, address: first }
  const send = { kind: 'send', project, text: '  --完整\n消息 ' }
  for (const input of [null, {}, { kind: 'start', project }, { kind: 'adopt', project },
    { ...adopt, previous: null }, { ...adopt, text: 'x' }, { ...send, address: first }, { ...send, text: ' ' }, send])
    await assert.rejects(call.prepare(input), { code: 'invalid_input' })
  peers[0].cwd = '/repo\n隐藏'
  await assert.rejects(call.prepare(adopt), { code: 'invalid_input' })
  peers[0].cwd = registration.cwd
  const binding = await call.prepare(adopt)
  assert.deepEqual(binding, { ...registration, ...adopt, previous: null, bindingVersion: 0 })
  await assert.rejects(call('confirm', binding), { code: 'forbidden' })
  await assert.rejects(call('adopt', { project, address: first, previous: null }), { code: 'invalid_input' })
  assert.deepEqual(await call('projects'), [])
  await call.confirm(binding)
  for (const text of ['a'.repeat(8193), '汉'.repeat(2731), 'x\r覆盖', 'x\x1b[2J', 'x\u202e', 'a\u200b', 'x\ud800'])
    await assert.rejects(call.prepare({ ...send, text }), { code: 'invalid_input' })
  const snapshot = await call.prepare(send)
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(snapshot)))
  assert.ok(snapshot.bindingVersion > 0)
  assert.equal(snapshot.previous.address, first)
  await assert.rejects(call.confirm({ ...snapshot, address: second }))
  await call('adopt', { project, address: second })
  await assert.rejects(call.confirm(snapshot), /绑定/)
  const next = await call.prepare(send)
  peers = peers.slice(0, 1)
  await assert.rejects(call.confirm(next), /断开/)
  await call('adopt', { project, address: first })
  await assert.rejects(call.confirm(snapshot), /绑定/)
  await call.confirm(JSON.parse(JSON.stringify(await call.prepare(send))))
  assert.deepEqual(sent, [[first, send.text]])
})

test('首次回复、事件去重和定时器兼容原数据库', async t => {
  const { dir, call } = fixture(t)
  assert.equal((await call('self')).name, 'neruko-dev')
  await call('register', registration)
  const id = await call('report', { lead: project, kind: 'ask', body: '决定' })
  await assert.rejects(call('reply', { id, body: ' ' }), { code: 'invalid_input' })
  const reply = body => call('reply', { id, body })
  await Promise.all([reply('是').then(result => assert.deepEqual(result, { id })),
    assert.rejects(reply('否'), { code: 'not_pending' })])
  assert.deepEqual(await call('pending'), [])
  const sub = { project, topic: 'build' }
  await call('subscribe', sub)
  assert.equal((await call('subscriptions'))[0].kind, 'info')
  const event = { ...sub, id: '1', body: '完成' }
  assert.equal((await call('emit', event)).status, 'accepted')
  const timer = await call('every', { project, periodMs: 60000, body: '检查' })
  await call('at', { project, iso: '2020-01-01', body: '提醒' })
  const other = inbox(dir)
  try {
    assert.throws(() => other.reply(id, '覆盖'), { code: 'not_pending' })
    assert.throws(() => other.reply(id, ' '), { code: 'invalid_input' })
    const reopened = operations(dir, other)
    assert.equal((await reopened('replies', { lead: project }))[0].reply, '是')
    assert.equal((await reopened('emit', event)).status, 'duplicate')
    assert.equal(await reopened('unsubscribe', sub), 1)
    assert.equal(await reopened('cancel', { id: timer }), 1)
    assert.equal((await reopened('tick')).length, 1)
    assert.deepEqual(await call('timers'), [])
  } finally { other.close() }
})

test('临时 hc 阻塞时仍能读取，重复启动复查绑定，改绑不误投', async t => {
  const { dir, call } = fixture(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
process.chdir(__dirname)
fs.appendFileSync('calls', JSON.stringify(args) + '\\n')
if (fs.existsSync('fail') || (args[0] === 'send' && fs.existsSync('unknown'))) throw Error('SECRET')
if (fs.existsSync('hold')) {
  fs.writeFileSync('waiting', '')
  const timeout = Date.now() + 5000
  while (fs.existsSync('hold') && Date.now() < timeout) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  if (fs.existsSync('hold')) process.exit(1)
}
const pi = { address: 't1', cwd: fs.existsSync('moved') ? '/other' : '/repo',
  created_ms: fs.existsSync('replaced') ? 2 : 1, agent: 'pi', state: 'live', status: 'idle', private: 'SECRET' }
if (fs.existsSync('missing')) delete pi.created_ms
console.log(JSON.stringify(args[0] === 'ls' ? { terminals: [pi] } : args[0] === 'send' ? { turn: 0 } : { ...pi, foreground: { cwd: pi.cwd } }))
`, { mode: 0o700 })
  process.env.PATH = dir
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(JSON.parse)
  async function hold(action, during) {
    const held = join(dir, 'hold'), waiting = join(dir, 'waiting')
    writeFileSync(held, '')
    const result = action()
    try {
      for (let i = 0; !existsSync(waiting) && i < 300; i++) await delay(10)
      assert.ok(existsSync(waiting))
      await during()
    } finally { rmSync(held); rmSync(waiting, { force: true }) }
    return result
  }
  await call('register', registration)
  const started = await hold(() => Promise.all([call('start', { project }), call('start', { project })]),
    async () => assert.deepEqual(await call('pending'), []))
  assert.deepEqual(started.map(row => row.address), ['t1', 't1'])
  assert.deepEqual(calls().map(args => args[0]), ['run', 'ls', 'get'])
  assert.equal(calls()[0].at(-1), '/skill:lead')
  assert.doesNotMatch(JSON.stringify(await call('discover')), /SECRET/)
  await call('adopt', { project, address: 't1' })
  const send = () => call('send', { project, text: '--hello' })
  assert.deepEqual(await send(), { address: 't1', sent: true })
  assert.deepEqual(calls().at(-1), ['send', '--json', '--', 't1', '--hello'])
  const adopt = { kind: 'adopt', project, address: 't1' }
  const message = { kind: 'send', project, text: '--完整\n消息 ' }
  for (const change of ['moved', 'replaced', 'missing']) {
    const binding = await call.prepare(adopt)
    const delivery = await call.prepare(message)
    writeFileSync(join(dir, change), '')
    await assert.rejects(call.confirm(binding), { code: 'invalid_input' })
    await assert.rejects(call.confirm(delivery), { code: 'invalid_input' })
    if (change === 'missing') await assert.rejects(call.prepare(adopt), /创建时间/)
    rmSync(join(dir, change))
  }
  assert.equal(calls().filter(args => args[0] === 'send').length, 1)
  const snapshot = await call.prepare(message)
  assert.ok(snapshot.bindingVersion > 0)
  assert.equal(snapshot.createdMs, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/)
  const reopened = inbox(dir)
  try { await operations(dir, reopened).confirm(JSON.parse(JSON.stringify(snapshot))) }
  finally { reopened.close() }
  assert.deepEqual(calls().slice(-3), [['ls', '--json'], ['get', 't1', '--json'], ['send', '--json', '--', 't1', message.text]])
  writeFileSync(join(dir, 'unknown'), '')
  await assert.rejects(call.confirm(JSON.parse(JSON.stringify(snapshot))), { code: 'outcome_unknown', message: /未知/ })
  rmSync(join(dir, 'unknown'))
  assert.equal(calls().filter(args => args[0] === 'send').length, 3)
  for (const input of [adopt, message]) {
    const pending = await call.prepare(input)
    await hold(() => assert.rejects(call.confirm(pending), /绑定已改变/), () => call('register', registration))
    assert.equal((await call('projects'))[0].address, null)
    await call.confirm(await call.prepare(adopt))
  }
  await hold(() => assert.rejects(send(), /绑定已改变/), () => call('register', registration))
  assert.equal(calls().at(-1)[0], 'get')
  await hold(() => assert.rejects(call('start', { project }), /未绑定 t1/),
    () => call('register', { ...registration, cwd: '/new' }))
  assert.equal((await call('projects'))[0].cwd, '/new')
  for (const name of [project, 'new-project']) {
    await hold(() => assert.rejects(call('adopt', { project: name, address: 't1' }), /绑定已改变/),
      () => call('register', { ...registration, project: name, cwd: '/other' }))
    const saved = (await call('projects')).find(row => row.name === name)
    assert.equal(saved.cwd, '/other')
    assert.equal(saved.address, null)
  }
  writeFileSync(join(dir, 'fail'), '')
  await assert.rejects(call('discover'), error => error.code === 'operation_failed' &&
    !error.message.includes('SECRET') && !error.message.includes(dir))
})
