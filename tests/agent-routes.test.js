import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { connect, endpoint } from '../src/local.js'
import { runHost } from '../src/host/server.js'

test('同一项目从 Herdr 切换到直连，重名不猜，断线不转投，旧回复不串入新绑定', { timeout: 15000 }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neruko-route-')))
  const models = process.env.NERUKO_MODELS
  process.env.NERUKO_MODELS = join(dir, 'no-model.json')
  t.after(() => {
    if (models === undefined) delete process.env.NERUKO_MODELS
    else process.env.NERUKO_MODELS = models
  })
  const path = process.env.PATH
  process.env.PATH = dir
  const started = Promise.withResolvers()
  const done = runHost(dir, { ready: started.resolve })
  await Promise.race([started.promise, done])
  const client = await connect(dir)
  const sockets = []
  t.after(async () => {
    process.env.PATH = path
    for (const socket of sockets) socket.destroy()
    await client.call('shutdown')
    client.close()
    await done
    rmSync(dir, { recursive: true, force: true })
  })
  const project = 'album'
  const send = () => client.call('send', { project, text: '进展如何？' })
  async function peer(cwd = '/album') {
    const socket = createConnection(endpoint(dir, { name: 'agents' }))
    sockets.push(socket)
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    const next = async () => JSON.parse((await lines.next()).value)
    const write = frame => socket.write(JSON.stringify(frame) + '\n')
    write({ type: 'hello', project, cwd, sessionId: crypto.randomUUID() })
    const { address } = await next()
    return { address, write, next, socket }
  }
  const first = await peer()
  assert.equal((await client.call('discover'))[0].address, first.address)
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}
const fs = require('node:fs')
const method = process.argv[2]
fs.appendFileSync(__dirname + '/calls', method + '\\n')
const row = { cwd: '/old', address: 't1', agent: 'pi', state: 'live' }
console.log(JSON.stringify(method === 'ls' ? { terminals: [row] } : method === 'send' ? { turn: 0 } : { ...row, foreground: { cwd: '/album' } }))`, { mode: 0o700 })
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8')
  const adopt = address => client.call('adopt', { project, ...(address && { address }) })
  assert.equal((await client.call('discover', { address: 't1' }))[0].cwd, '/album')
  await adopt('t1')
  const cli = (...args) => promisify(execFile)(process.execPath, ['neruko.js', 'adopt', project, ...args],
    { env: { ...process.env, NERUKO_HOME: dir } })
  await assert.rejects(cli(''), /address/)
  await assert.rejects(promisify(execFile)(process.execPath, ['neruko.js', 'discover', ''],
    { env: { ...process.env, NERUKO_HOME: dir } }), /address/)
  assert.equal((await client.call('projects'))[0].address, 't1')
  await send()
  assert.equal(calls().split('\n').filter(m => m === 'send').length, 1)
  const log = calls()
  const wrong = await peer('/elsewhere')
  await assert.rejects(adopt(wrong.address), /位置/)
  assert.equal(JSON.parse((await cli()).stdout).address, first.address)
  assert.equal((await client.call('start', { project })).address, first.address)
  const second = await peer()
  await assert.rejects(adopt(), /唯一/)
  const receipt = send()
  const { id, message } = await first.next()
  assert.equal(message, '进展如何？')
  first.write({ type: 'ack', id })
  assert.deepEqual(await receipt, { address: first.address, id, sent: true })
  first.write({ type: 'report', id, message: '样片已完成' })
  await t.waitFor(async () => assert.match((await client.call('recent'))[0]?.body ?? '', /样片已完成/))
  const accepted = send()
  const late = await first.next()
  first.write({ type: 'ack', id: late.id })
  await accepted
  await adopt(second.address)
  first.write({ type: 'report', id: late.id, message: '已改绑' })
  const lost = assert.rejects(send(), { code: 'outcome_unknown' })
  assert.equal((await second.next()).message, message)
  second.socket.destroy()
  await lost
  await assert.rejects(send(), /断开/)
  await assert.rejects(client.call('start', { project }), /断开/)
  assert.equal((await client.call('recent')).length, 1)
  assert.equal(calls(), log)
})
