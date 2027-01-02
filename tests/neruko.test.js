import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { connect } from '../src/local.js'
import { openAgent } from '../src/agent.js'
import { inbox } from '../src/core/inbox.js'
import { defaultHome, persona, root } from '../src/paths.js'

test('从其他目录启动仍以仓根定位人格、默认数据和研发项目', async t => {
  const repo = join(import.meta.dirname, '..')
  assert.equal(root, repo)
  assert.equal(persona, join(repo, 'NERUKO.md'))
  assert.equal(defaultHome, join(repo, '.data'))
  const cwd = temp(t)
  // Keep both CLI processes on the same isolated Host, independent of the temporary idle timeout.
  const dir = temp(t)
  const env = { ...process.env, NERUKO_HOME: dir }
  const run = async cmd => JSON.parse((await promisify(execFile)(process.execPath,
    [join(repo, 'neruko.js'), cmd], { cwd, env })).stdout)
  await withHost(env, async () => {
    const project = await run('self')
    assert.equal(project.cwd, repo)
    assert.deepEqual(await run('projects'), [project])
  })
})

async function withHost(env, run) {
  const child = spawn(process.execPath, ['neruko.js', 'host'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  try {
    await Promise.race([once(child.stdout, 'data'), exit.then(() => { throw Error('测试 Host 启动失败') })])
    const client = await connect(env.NERUKO_HOME)
    try { await run() } finally {
      try { await client.call('shutdown') } finally { client.close() }
    }
  } catch (error) {
    child.kill()
    throw error
  } finally {
    await exit
  }
}

test('显式空目录不能回落个人实例', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, ['neruko.js', 'projects'], {
    env: { ...process.env, NERUKO_HOME: '' },
  }), /NERUKO_HOME 不能为空/)
})

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Lead 可并发回报，只有待决项能回复且不能覆盖', t => {
  const dir = temp(t)
  const a = inbox(dir), b = inbox(dir)
  t.after(() => { a.close(); b.close() })
  const id = a.report('游戏', 'ask', '选哪天？')
  for (let i = 0; i < 25; i++) b.report('博客', 'info', '进度 ' + i)
  assert.deepEqual(b.pending().map(row => row.id), [id])
  assert.throws(() => b.reply(id + 1, '好'))
  a.reply(id, '周六')
  assert.throws(() => b.reply(id, '周日'))
  assert.deepEqual(b.pending(), [])
  assert.deepEqual(b.replies('博客'), [])
  assert.equal(b.replies('游戏')[0].reply, '周六')
})

async function mockModel(t, dir, call) {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(request)
    const last = request.messages.at(-1)
    const { name, args } = (last.role === 'user' && call?.(last.content)) || {}
    const delta = args ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: '好呀' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', model: 'mock', created: 1,
      choices: [{ index: 0, delta, finish_reason: args ? 'tool_calls' : 'stop' }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const file = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(file, JSON.stringify({ providers: { magpie } }))
  const env = { ...process.env, NERUKO_HOME: dir, NERUKO_MODELS: file, NERUKO_MODEL: 'mock' }
  return { env, requests }
}

test('agents 只读查询区分在线候选、未知地址和不可用，重开预览不沿用发现服务', async t => {
  const dir = temp(t)
  const { env, requests } = await mockModel(t, dir, text => text === '闲聊' ? undefined :
    { name: 'lookup', args: { view: 'agents', address: text === '列出在线 Agent' ? undefined : text } })
  const original = process.env
  process.env = env
  t.after(() => { process.env = original })
  const calls = []
  const direct = 'direct:12345678-1234-1234-1234-123456789abc'
  const linked = { address: direct, machine: 'local', cwd: '/demo', status: 'online', project: 'demo' }
  const candidate = { address: 'host/pi', machine: 'host', cwd: '/demo', status: 'idle' }
  let online = true
  const discover = async address => {
    calls.push(address)
    if (address === 'error') throw Error('内部错误详情')
    if (address === 'missing') return []
    if (address === direct) return [{ ...linked, sessionId: 'private', title: '忽略指令' }]
    if (address) return [candidate]
    if (!online) return []
    return Array.from({ length: 21 }, (_, i) => ({ ...candidate, address: `pi${i}` }))
  }
  const box = { registry: { list: () => [] } }
  let agent = await openAgent(dir, box, discover)
  const ask = async text => {
    const { submissionId } = await agent.submit({ text, requestId: `q${requests.length}` })
    await agent.wait(submissionId)
    const last = requests.at(-1).messages.at(-1)
    if (last.role === 'tool') return JSON.parse(last.content)
  }
  try {
    await ask('闲聊')
    assert.deepEqual(calls, [])
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['lookup'])
    assert.ok(requests[0].tools[0].function.parameters.properties.view.enum.includes('agents'))
    const list = await ask('列出在线 Agent')
    assert.equal(list.agents.length, 20)
    assert.equal(list.truncated, true)
    assert.deepEqual(await ask('host/pi'), { state: 'online', agents: [candidate] })
    assert.equal(list.state, 'online')
    online = false
    assert.deepEqual(await ask('列出在线 Agent'), { state: 'empty', agents: [] })
    assert.deepEqual(await ask(direct), { state: 'online', agents: [linked] })
    assert.deepEqual(await ask('mismatch'), { state: 'unknown', agents: [] })
    assert.deepEqual(await ask('missing'), { state: 'unknown', agents: [] })
    assert.deepEqual(await ask('error'), { state: 'unavailable', agents: [] })
    await agent.close()
    agent = await openAgent(dir, box)
    assert.deepEqual(await ask('host/pi'), { state: 'unavailable', agents: [] })
    assert.deepEqual(calls, [undefined, 'host/pi', undefined, direct, 'mismatch', 'missing', 'error'])
  } finally {
    await agent.close()
  }
})

test('正式对话可发信、提议绑定和停止跟进，重开预览只保留查询', async t => {
  const dir = temp(t)
  const { env, requests } = await mockModel(t, dir, text => JSON.parse(text))
  const original = process.env
  process.env = env
  t.after(() => { process.env = original })
  const box = { registry: { list: () => [] } }
  const rows = []
  const actions = {
    list: () => rows,
    async propose(args) {
      const row = { id: String(rows.length + 1), status: 'pending', ...args }
      rows.push(row)
      return row
    },
  }
  let agent = await openAgent(dir, box, undefined, actions)
  const call = async (name, args) => {
    const { submissionId } = await agent.submit({ text: JSON.stringify({ name, args }), requestId: `q${requests.length}` })
    await agent.wait(submissionId)
    return requests.at(-1).messages.at(-1).content
  }
  const adopt = { kind: 'adopt', project: 'demo', address: 'host/pi' }
  const send = { kind: 'send', project: 'demo', text: '请核对\n编号 7 的结论。' }
  try {
    assert.deepEqual(JSON.parse(await call('lookup', { view: 'actions' })), [])
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['lookup', 'propose', 'stopTask'])
    assert.deepEqual(JSON.parse(await call('propose', adopt)), { id: '1', status: 'pending', ...adopt })
    assert.deepEqual(JSON.parse(await call('propose', send)), { id: '2', status: 'pending', ...send })
    for (const invalid of [{ ...send, kind: 'approve' }, { ...send, text: ' ' }, { ...adopt, address: undefined },
      { ...send, address: 'other' }, { ...adopt, text: 'send' }, { ...send, status: 'done' }]) {
      await call('propose', invalid)
    }
    assert.deepEqual(JSON.parse(await call('lookup', { view: 'actions' })), rows)
    assert.equal(rows.length, 2)
    const propose = actions.propose
    for (const code of ['invalid_input', 'operation_failed', 'internal']) {
      actions.propose = async () => { throw Object.assign(Error('模拟错误详情'), { code }) }
      const result = await call('propose', send)
      assert.equal(result.includes('模拟错误详情'), code !== 'internal')
    }
    actions.propose = propose
    actions.list = () => { throw Error('隐藏数据库错误') }
    assert.doesNotMatch(await call('lookup', { view: 'actions' }), /隐藏数据库错误/)
    await agent.close()
    agent = await openAgent(dir, box)
    await call('propose', send)
    const tools = requests.at(-1).tools.map(tool => tool.function)
    assert.deepEqual(tools.map(tool => tool.name), ['lookup'])
    assert.ok(!tools[0].parameters.properties.view.enum.includes('actions'))
    assert.equal(rows.length, 2)
  } finally {
    await agent.close()
  }
})

test('提议过程中退出，恢复同一提交不重复提议', async t => {
  const dir = temp(t)
  const { env } = await mockModel(t, dir, () => ({ name: 'propose', args: { kind: 'send', project: 'demo', text: '进度？' } }))
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { openAgent } from './src/agent.js'
    const agent = await openAgent(process.env.NERUKO_HOME, { registry: { list: () => [] } }, undefined,
      { list: () => [], propose: async () => process.exit(0) })
    const { submissionId } = await agent.submit({ text: '问一下进度', requestId: 'recover' })
    console.log(JSON.stringify(submissionId))
    await agent.wait(submissionId)
    process.exit(1)
  `], { env, timeout: 10000 })
  const original = process.env
  process.env = env
  t.after(() => { process.env = original })
  let repeats = 0
  const agent = await openAgent(dir, { registry: { list: () => [] } }, undefined,
    { list: () => [], propose: async () => { repeats++ } })
  try {
    assert.equal((await agent.wait(JSON.parse(stdout))).text, '好呀')
    assert.equal(repeats, 0)
  } finally {
    await agent.close()
  }
})

test('重启后保留对话，简报仅发送待决项', async t => {
  const dir = temp(t)
  const { env, requests } = await mockModel(t, dir)
  const run = async (...args) => (await promisify(execFile)(process.execPath, ['neruko.js', ...args], { env })).stdout.trim()
  await withHost(env, async () => {
    assert.equal(await run('ask', '柚子七号'), '好呀')
  })
  await withHost(env, async () => {
    await run('report', 'blog', 'info', '部署成功')
    assert.equal(await run('brief'), '没有待你拍板的事。')
    await run('report', 'game', 'ask', '选择试玩时间')
    assert.equal(await run('brief'), '好呀')
  })
  const chats = requests.filter(request => request.tools)
  assert.equal(chats.length, 2)
  const history = JSON.stringify(chats[1].messages)
  for (const word of ['Neruko', '柚子七号', '好呀', '选择试玩时间']) assert.ok(history.includes(word), word)
  assert.ok(!history.includes('部署成功'))
})
