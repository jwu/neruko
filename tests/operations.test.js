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
  return { dir, call: operations(dir, box) }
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
  assert.ok(!existsSync(join(dir, 'called')))
  assert.deepEqual(await preview('projects'), projects)
  const id = await preview('report', { lead: project, kind: 'ask', body: '确认' })
  assert.equal((await preview('pending'))[0].id, id)
  await preview('reply', { id, body: '同意' })
  assert.equal((await preview('recent'))[0].reply, '同意')
  await preview('at', { project, iso: '2020-01-01', body: '提醒' })
  assert.equal((await preview('tick')).length, 1)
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
if (fs.existsSync('fail')) throw Error('SECRET')
if (fs.existsSync('hold')) {
  fs.writeFileSync('waiting', '')
  const timeout = Date.now() + 5000
  while (fs.existsSync('hold') && Date.now() < timeout) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  if (fs.existsSync('hold')) process.exit(1)
}
const pi = { address: 't1', cwd: '/repo', agent: 'pi', state: 'live', status: 'idle', private: 'SECRET' }
console.log(JSON.stringify(args[0] === 'ls' ? { terminals: [pi] } : { ...pi, foreground: { cwd: pi.cwd } }))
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
