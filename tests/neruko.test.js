import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { connect } from '../src/local.js'
import { openAgent } from '../src/agent.js'
import { openActions } from '../src/host/actions.ts'
import { dailyScheduler } from '../src/host/daily-scheduler.js'
import { operations } from '../src/host/operations.js'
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
    const run = { kind: 'runNow', project: 'work', command: '/daily-note', argument: '' }
    for (const invalid of [{ ...run, argument: undefined }, { ...run, argument: '1-2' }, { ...run, argument: '01-02 --force' },
      { ...run, project: 'other' }, { ...run, command: '/other' }, { ...run, time: '23:50' }, { ...send, argument: '' },
      { ...send, kind: 'approve' }, { ...send, text: ' ' }, { ...adopt, address: undefined },
      { ...send, address: 'other' }, { ...adopt, text: 'send' }, { ...send, status: 'done' }]) {
      await call('propose', invalid)
    }
    assert.deepEqual(JSON.parse(await call('lookup', { view: 'actions' })), rows)
    assert.equal(rows.length, 2)
    for (const argument of ['', '01-02', '2026-01-02']) {
      const row = JSON.parse(await call('propose', { ...run, argument }))
      assert.equal(row.argument, argument)
    }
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
    const runs = t.mock.fn(() => [])
    agent = await openAgent(dir, { ...box, plans: { runs, list: () => [] } })
    await call('lookup', { view: 'runs' })
    assert.equal(runs.mock.callCount(), 0)
    await call('propose', send)
    const tools = requests.at(-1).tools.map(tool => tool.function)
    assert.deepEqual(tools.map(tool => tool.name), ['lookup'])
    assert.ok(!tools[0].parameters.properties.view.enum.includes('actions'))
    assert.ok(!tools[0].parameters.properties.view.enum.includes('runs'))
    assert.equal(rows.length, 5)
  } finally {
    await agent.close()
  }
})

test('前台聊天登记、启停计划和立即运行均需确认，按 runs 核对实际结果', async t => {
  const dir = realpathSync(temp(t))
  const cwd = join(dir, 'dev/jwu/work')
  mkdirSync(join(cwd, '.pi/prompts'), { recursive: true })
  writeFileSync(join(cwd, '.pi/prompts/daily-note.md'), 'fixture $1', { mode: 0o600 })
  const register = { kind: 'register', project: 'work', machine: 'local', cwd }
  const enable = { kind: 'enableDaily', project: 'work', time: '23:50', command: '/daily-note' }
  const disable = { kind: 'disableDaily', project: 'work', id: 1 }
  const run = { kind: 'runNow', project: 'work', command: '/daily-note', argument: '01-01' }
  const proposals = new Map([['现在补写 01-01 的日记', run], ['登记本机项目', register], ['每天晚上写日记', enable], ['停用每日计划', disable],
    ['混入消息', { ...enable, text: '正文' }], ['换项目', { ...disable, project: 'other' }],
    ['混入计划', { ...register, id: 3 }], ['无效编号', { ...disable, id: 0 }], ['混入跟进', { ...disable, taskId: 'a', followUp: 'progress' }]])
  const { env, requests } = await mockModel(t, dir, text => proposals.has(text)
    ? { name: 'propose', args: proposals.get(text) } : { name: 'lookup', args: { view: text === '运行结果如何' ? 'runs' : 'plans' } })
  const original = process.env
  const home = original.HOME
  original.HOME = dir
  process.env = { ...env, HOME: dir }
  t.after(() => {
    process.env = original
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
  })
  assert.equal(homedir(), dir)
  const box = inbox(dir, () => assert.fail('不应调用外部命令'), () => new Date(2026, 0, 2, 12).getTime())
  const path = join(cwd, '01-daily-日记/2026-01-01.md')
  const sends = []
  const createLead = t.mock.fn(() => ({ close() {}, async run(input) {
    if (!input.beforeSend({ pid: 21, session: 'fixture' })) return { status: 'blocked' }
    sends.push([input.cwd, input.command, input.argument, input.day])
    appendFileSync(path, '补写样本\n')
    return { status: 'completed', reason: 'settled' }
  } }))
  const daily = dailyScheduler(box, createLead)
  const queue = openActions(dir, operations(dir, box, { daily }))
  t.after(async () => { await daily.close(); queue.close(); box.close() })
  const agent = await openAgent(dir, box, undefined, queue.model)
  t.after(() => agent.close())
  async function ask(text) {
    const { submissionId } = await agent.submit({ text, requestId: `q${requests.length}` })
    await agent.wait(submissionId)
    return requests.at(-1).messages.at(-1).content
  }
  for (const text of ['混入消息', '换项目', '混入计划', '无效编号', '混入跟进']) await ask(text)
  assert.deepEqual(queue.model.list(), [])
  for (const text of ['登记本机项目', '每天晚上写日记', '停用每日计划']) {
    const before = box.plans.list()
    const row = JSON.parse(await ask(text))
    assert.equal(row.status, 'pending')
    assert.equal(row.kind, proposals.get(text).kind)
    assert.equal(row.cwd, cwd)
    if (row.kind === 'register') assert.deepEqual(box.registry.list(), [])
    assert.deepEqual(JSON.parse(await ask('查看每日计划')), before)
    const decided = await queue.decide({ id: row.id, approve: true })
    assert.equal(decided.status, 'done', `${row.kind} ${decided.result}`)
    if (row.kind === 'register') assert.equal(box.registry.get('work').address, null)
    else assert.equal(box.plans.list()[0].enabled, row.kind === 'enableDaily')
  }
  const plans = box.plans.list()
  assert.deepEqual(JSON.parse(await ask('查看每日计划')), plans)
  mkdirSync(join(cwd, '01-daily-日记'))
  writeFileSync(path, '## 日志\n原文样本\n')
  const row = JSON.parse(await ask('现在补写 01-01 的日记'))
  assert.equal(row.status, 'pending')
  assert.equal(row.day, '2026-01-01')
  assert.equal(createLead.mock.callCount(), 0)
  assert.deepEqual(JSON.parse(await ask('运行结果如何')), [])
  const receipt = await queue.decide({ id: row.id, approve: true }, true)
  assert.equal(receipt.status, 'done', receipt.result)
  await t.waitFor(() => assert.equal(daily.busy(), false))
  assert.deepEqual(sends, [[cwd, run.command, row.day, row.day]])
  assert.equal(readFileSync(path, 'utf8'), '## 日志\n原文样本\n补写样本\n')
  const runs = JSON.parse(await ask('运行结果如何'))
  assert.deepEqual(runs, box.plans.runs())
  assert.equal(runs.length, 1)
  assert.equal(runs[0].day, row.day)
  assert.equal(runs[0].argument, run.argument)
  assert.equal(runs[0].before.state, 'present')
  assert.notEqual(runs[0].before.logDigest, runs[0].artifact.logDigest)
  assert.equal(runs[0].invoked, true)
  assert.equal(runs[0].status, 'completed')
  assert.ok(receipt.result.includes(runs[0].runId))
  assert.match(receipt.result, /starting|sending|completed/)
  assert.equal(runs[0].artifact.state, 'present')
  assert.equal(runs[0].artifact.path, path)
  assert.equal(runs[0].artifact.logState, 'present')
  assert.doesNotMatch(JSON.stringify(runs), /原文样本|补写样本/)
  assert.match(row.confirmation.impact, /模型和工具.*按模板.*原文.*补写/)
  const description = requests[0].tools.find(tool => tool.function.name === 'propose').function.description
  assert.match(description, /runNow.*一次.*同日.*按模板.*原文.*补写.*Ctrl\+G/)
  const again = JSON.parse(await ask('现在补写 01-01 的日记'))
  assert.notEqual(again.id, row.id)
  const duplicate = await queue.decide({ id: again.id, approve: true }, true)
  assert.ok(duplicate.result.includes(runs[0].runId))
  assert.deepEqual(JSON.parse(await ask('运行结果如何')), runs)
  assert.equal(sends.length, 1)
  assert.deepEqual(box.plans.list(), plans)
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
