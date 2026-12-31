import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai'
import { createRegistry, Harness, UserEntry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { channel, connect, endpoint, observe } from '../src/local.js'
import { createClient } from '../src/client.ts'
import { observeClient } from '../src/reconnect.js'
import { inbox } from '../src/core/inbox.js'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-host-'))
  const env = { ...process.env, NERUKO_HOME: dir, NERUKO_MODEL: 'mock', NERUKO_MODELS: join(dir, 'models.json') }
  const run = (...args) => promisify(execFile)(process.execPath, ['neruko.js', ...args], { env, timeout: 5000 })
  const clients = []
  async function client() {
    const c = await connect(dir)
    clients.push(c)
    return c
  }
  async function start() {
    const child = spawn(process.execPath, ['neruko.js', 'host'], { env })
    const exit = once(child, 'exit')
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill() })
    await Promise.race([once(child.stdout, 'data'), exit.then(() => { throw Error('Host 启动失败') })])
    return { exit }
  }
  t.after(async () => {
    for (const c of clients) c.close()
    try { await run('stop') } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, env, client, run, start }
}

function until(watch, condition) {
  if (condition(watch.value)) return Promise.resolve(watch.value)
  return new Promise(resolve => watch.start(value => { if (condition(value)) resolve(value) }))
}

async function mockModel(t, env) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let count = 0
  const model = createServer(async (req, res) => {
    req.resume()
    const index = ++count
    if (index === 1) { entered.resolve(); await release.promise }
    const chunk = { id: 'test', object: 'chat.completion.chunk', model: 'mock', created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: `答案${index}` }, finish_reason: 'stop' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => { release.resolve(); model.close(); model.closeAllConnections() })
  const magpie = { api: 'openai-completions', apiKey: 'mock-secret', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(env.NERUKO_MODELS, JSON.stringify({ providers: { magpie } }))
  return { entered, release, get count() { return count } }
}

test('同一 Host 中途接入、停止观察、排队和按编号恢复，重启不丢答复', { timeout: 15000 }, async t => {
  const { dir, env, client, run, start } = sandbox(t)
  const model = await mockModel(t, env)
  const { entered, release } = model
  const storage = await openNodeSqliteStorage(join(dir, 'chat.sqlite'))
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx)
  const root = await harness.root(ctx)
  const ids = await root.commit(async tx => {
    const result = []
    for (let i = 0; i < 261; i++) {
      const entry = await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: '同文', timestamp: 1 }] })
      result.push(entry.id)
    }
    return result
  }, ctx)
  await harness.close(ctx)
  const { exit } = await start()
  const a = await client(), b = await client()
  const watch = await b.watchConversation()
  const initial = watch.value
  const older = await b.history({ before: initial.before })
  assert.equal(older.entries.length, 50)
  for (const before of [null, 1, '', 'bad', 'v1:999999', 'v1:9007199254740992']) {
    await assert.rejects(b.history({ before }), { code: 'invalid_input' })
  }
  for (const limit of [0, 101, 1.5, '1', null]) {
    await assert.rejects(b.history({ before: initial.before, limit }), { code: 'invalid_input' })
  }
  assert.equal(statSync(endpoint(dir)).mode & 0o077, 0)
  await assert.rejects(run('host'), /已有对话写入者/)
  const input = { requestId: 'device-a-1', text: '/send demo 仅作文本' }
  const first = await a.submit(input)
  await entered.promise
  const view = await b.watchConversation()
  assert.equal(view.value.running, true)
  assert.equal(view.value.entries.at(-1).text, input.text)
  assert.deepEqual(await b.submit(input), first)
  const second = await b.submit({ text: input.text })
  assert.notEqual(first.submissionId, second.submissionId)
  await until(view, value => value.queued === 1)
  const refreshed = await until(watch, value => value.entries.at(-1).text === input.text)
  assert.equal(typeof refreshed.before, 'string')
  watch.stop()
  view.stop()
  a.close(); b.close()
  release.resolve()
  const c = await client()
  assert.deepEqual(await c.wait(second.submissionId), { text: '答案2' })
  assert.equal(model.count, 2)
  const middle = await c.history({ before: older.before, limit: 100 })
  assert.equal(middle.entries.length, 100)
  const oldest = await c.history({ before: middle.before })
  assert.equal(oldest.before, null)
  assert.deepEqual([oldest, middle, older, initial].flatMap(page => page.entries.map(e => e.id)), ids)
  const done = await c.watchConversation()
  assert.deepEqual(done.value.entries.slice(-4).map(e => e.text), [input.text, '答案1', input.text, '答案2'])
  assert.doesNotMatch(JSON.stringify(done.value), /mock-secret|pi\.live|lookup/)
  await run('stop')
  assert.ok(await done.closed instanceof Error)
  assert.deepEqual(await exit, [0, null])
  await start()
  const d = await client()
  assert.deepEqual(await d.submit(input), first)
  assert.deepEqual(await d.history({ before: initial.before }), older)
  assert.equal((await d.wait(first.submissionId)).text, '答案1')
  assert.equal(model.count, 2)
})

test('受理后丢回执，另一端完成回答并处理旧待决，恢复首帧包含两份新视图', { timeout: 12000 }, async t => {
  const { dir, env, client, start } = sandbox(t)
  const model = await mockModel(t, env)
  await start()
  const b = await client()
  const old = await b.call('report', { lead: 'demo', kind: 'ask', body: '旧问题' })
  const latest = await b.call('report', { lead: 'demo', kind: 'ask', body: '新问题' })
  const socket = createConnection(endpoint(dir))
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  const wire = channel(socket)
  const first = createClient({ ...wire, listen(receive, end) {
    wire.listen(frame => {
      // Drop only the receipt, after the Host has accepted the submission.
      if (frame.value?.submissionId) socket.destroy()
      else receive(frame)
    }, end)
  } })
  const initial = Promise.withResolvers(), offline = Promise.withResolvers()
  const resume = Promise.withResolvers(), restored = Promise.withResolvers()
  let attempts = 0
  const observation = observeClient(async signal => {
    if (++attempts === 1) return first
    await resume.promise
    return connect(dir, { signal })
  }, state => {
    if (state.status === 'disconnected') offline.resolve()
    else if (attempts === 1) initial.resolve(state)
    else restored.resolve(state)
  })
  t.after(() => { observation.stop(); resume.resolve() })
  const a = await initial.promise
  assert.deepEqual(a.inbox.map(row => row.id), [old, latest])
  const requestId = 'lost-receipt'
  await assert.rejects(a.client.submit({ text: '只提交一次', requestId }), { code: 'outcome_unknown', requestId })
  await offline.promise
  model.release.resolve()
  const view = await b.watchConversation()
  await until(view, value => value.entries.at(-1)?.text === '答案1')
  await b.call('reply', { id: old, body: '好' })
  resume.resolve()
  const next = await restored.promise
  assert.deepEqual(next.inbox.map(row => row.id), [latest])
  assert.deepEqual(next.conversation.entries.map(row => row.text), ['只提交一次', '答案1'])
  assert.equal(model.count, 1)
  observation.stop()
  assert.equal(await observation.closed, undefined)
  assert.deepEqual(await b.call('reply', { id: latest, body: '收到' }), { id: latest })
})

test('显式停止 Host 后只等待原目录恢复，软链改指不改变重连目标', { timeout: 12000 }, async t => {
  const { dir, env, start } = sandbox(t)
  await mockModel(t, env)
  const link = join(dir, 'home'), other = join(dir, 'other')
  mkdirSync(other); symlinkSync(dir, link)
  const { exit } = await start()
  const first = Promise.withResolvers(), unavailable = Promise.withResolvers(), restored = Promise.withResolvers()
  let previous
  const watch = observe(link, state => {
    if (state.status === 'disconnected') {
      if (state.error.code === 'ENOENT') unavailable.resolve()
    } else if (!previous) first.resolve(state.client)
    else if (state.client !== previous) restored.resolve(state)
  })
  t.after(() => watch.stop())
  previous = await first.promise
  unlinkSync(link); symlinkSync(other, link)
  await previous.call('shutdown')
  await exit
  await unavailable.promise
  assert.equal(existsSync(endpoint(dir)), false)
  await start()
  const next = await restored.promise
  assert.deepEqual(next.inbox, [])
  assert.equal(existsSync(join(other, '.host')), false)
  next.client.close()
  assert.equal(await watch.closed, undefined)
})

test('重试前重新核对本机套接字目录权限，权限放宽后终止观察', { timeout: 5000 }, async t => {
  const { dir } = sandbox(t)
  const base = dirname(endpoint(dir))
  let events = 0
  const watch = observe(dir, state => {
    assert.equal(state.status, 'disconnected')
    events++
    chmodSync(base, 0o755)
  })
  try {
    assert.match((await watch.closed).message, /当前用户独占/)
    assert.equal(events, 1)
  } finally {
    watch.stop()
    chmodSync(base, 0o700)
  }
})

test('临时目录并发自动启动，退出终端后仍观察外部写入和另一端回复', { timeout: 12000 }, async t => {
  const { dir, env, client, run } = sandbox(t)
  async function chat() {
    const child = spawn(process.execPath, ['neruko.js', 'chat'], { env })
    const exit = once(child, 'exit')
    child.stdin.end('/quit\n')
    assert.deepEqual(await exit, [0, null])
  }
  await Promise.all([chat(), chat()])
  const a = await client(), b = await client()
  assert.deepEqual(await a.call('attach'), await b.call('attach'))
  const watch = await a.watchInbox()
  assert.deepEqual(watch.value, [])
  const box = inbox(dir)
  const id = box.report('demo', 'ask', '今天？')
  box.close()
  await until(watch, rows => rows[0]?.id === id)
  const outcomes = await Promise.allSettled([a, b].map((c, i) => c.call('reply', { id, body: String(i) })))
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(outcomes.find(r => r.reason).reason.code, 'not_pending')
  await until(watch, rows => !rows.length)
  watch.stop()
  await a.call('pending')
  const other = inbox(dir)
  const later = other.report('demo', 'ask', '明天？')
  other.close()
  const rejoined = await b.watchInbox()
  assert.equal(rejoined.value[0].id, later)
  await a.call('reply', { id: later, body: '好' })
  await until(rejoined, rows => !rows.length)
  await assert.rejects(a.history({ before: 'bad' }), { code: 'invalid_input' })
  await assert.rejects(a.call('constructor'), { code: 'forbidden' })
  await assert.rejects(a.call('send', { project: 'demo' }), { code: 'invalid_input' })
  assert.equal((await run('brief')).stdout.trim(), '没有待你拍板的事。')
  assert.equal(JSON.parse((await run('replies', 'demo')).stdout).length, 2)
})

test('独立 tick 返回补发编号，临时 Host 自动退出', { timeout: 6000 }, async t => {
  const { dir, run } = sandbox(t)
  const box = inbox(dir)
  box.registry.register('demo', 'local', '/tmp')
  box.schedule('demo', 1, 0, '过期提醒')
  box.close()
  assert.deepEqual(JSON.parse((await run('tick')).stdout), [1])
  await new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      try { statSync(endpoint(dir)) } catch (error) {
        clearInterval(poll)
        if (error.code === 'ENOENT') resolve()
        else reject(error)
      }
    }, 30)
    t.after(() => clearInterval(poll))
  })
})

test('单个待决列表超过发送积压限制时仍可订阅、读取和回复', { timeout: 15000 }, async t => {
  const { dir, start, client } = sandbox(t)
  const box = inbox(dir)
  const body = 'a'.repeat(9 * 1024 * 1024)
  const id = box.report('demo', 'ask', body)
  box.report('demo', 'ask', body)
  box.report('demo', 'ask', body)
  box.close()
  const { exit } = await start()
  const c = await client()
  assert.equal((await c.call('pending')).length, 3)
  const watch = await c.watchInbox()
  assert.equal(watch.value[1].body.length, body.length)
  assert.deepEqual(await c.call('reply', { id, body: 'yes' }), { id })
  await until(watch, rows => rows.length === 2)
  // Stop reading after the first bytes so the Host cannot drain this socket.
  const slow = createConnection(endpoint(dir))
  t.after(() => slow.destroy())
  slow.on('error', () => slow.destroy())
  slow.write(JSON.stringify({ id: 1, method: 'watchInbox', params: {} }) + '\n')
  await once(slow, 'readable')
  await c.call('shutdown')
  assert.deepEqual(await exit, [0, null])
})

test('数据目录软链改指后，旧 Host 仍在原写锁目录打开对话', { timeout: 10000 }, async t => {
  const { dir, env, start } = sandbox(t)
  const a = join(dir, 'a'), b = join(dir, 'b'), link = join(dir, 'home')
  mkdirSync(a); mkdirSync(b); symlinkSync(a, link)
  env.NERUKO_HOME = link
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: 'http://127.0.0.1:1/v1',
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(env.NERUKO_MODELS, JSON.stringify({ providers: { magpie } }))
  const { exit } = await start()
  const c = await connect(link)
  try {
    unlinkSync(link); symlinkSync(b, link)
    await c.watchConversation()
    assert.ok(existsSync(join(a, 'chat.sqlite')))
    assert.ok(!existsSync(join(b, 'chat.sqlite')))
    await c.call('shutdown')
    await exit
  } finally { c.close() }
})

test('SDK 不加载 Node 或运行时，终端只依赖终端库', () => {
  const source = (name, extension = 'js') => readFileSync(new URL(`../src/${name}.${extension}`, import.meta.url), 'utf8')
  for (const name of ['client', 'protocol']) {
    assert.doesNotMatch(source(name, 'ts'), /\bimport\b(?!\s+type\s+\{)/)
  }
  assert.doesNotMatch(source('reconnect'), /\bimport\b/)
  assert.doesNotMatch(source('timeline'), /\bimport\b/)
  assert.doesNotMatch(source('terminal'), /(?:from\s*|import\s*\()(['"])(?!(?:node:readline|\.\/(?:timeline|terminal-(?:screen|input|notifications|version))\.js)\1)/)
  assert.doesNotMatch(source('terminal-screen'), /(?:from\s*|import\s*\()(['"])(?!(?:string-width|\.\/terminal-(?:avatar|highlight|scroll|input|decision|notifications)\.js|\.\/terminal-(?:selection|clipboard)\.ts)\1)/)
  assert.doesNotMatch(source('terminal-selection', 'ts'), /(?:from\s*|import\s*\()(['"])(?!(?:string-width|node:util)\1)/)
  assert.doesNotMatch(source('terminal-clipboard', 'ts'), /(?:from\s*|import\s*\()(['"])(?!node:child_process\1)/)
})
