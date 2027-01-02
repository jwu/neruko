import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dailyLead } from '../src/adapters/daily-lead.js'

function project(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'daily-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'demo')
  const prompts = join(cwd, '.pi/prompts')
  mkdirSync(prompts, { recursive: true })
  writeFileSync(join(cwd, '.pi/settings.json'), '{}')
  const path = join(prompts, 'daily-note.md')
  writeFileSync(path, '---\ndescription: Demo\n---\nSynthetic $1text.$1\n')
  return { home, path, cwd, day: '2026-04-12', command: '/daily-note', beforeSend: () => true }
}

test('real Pi uses a fresh session on the same private pipe and expands the project prompt', {
  skip: !process.env.NERUKO_TEST_PI, timeout: 30000,
}, async t => {
  const input = project(t)
  writeFileSync(input.path, 'Synthetic [$1][$@][$ARGUMENTS][${1:-today}][${@:-all}][${ARGUMENTS:-none}]' +
    '[${@:1:1}][${@:0}][${@:1:0}][${@:2}][$2][${2:-$1}]')
  writeFileSync(join(input.cwd, 'AGENTS.md'), 'UNTRUSTED_CHILD')
  writeFileSync(join(input.home, 'CLAUDE.md'), 'UNTRUSTED_ANCESTOR')
  writeFileSync(join(input.cwd, 'sample.txt'), 'READ_FIXTURE_OK')
  const requests = [], reads = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    assert.doesNotMatch(text, /UNTRUSTED_CHILD|UNTRUSTED_ANCESTOR/)
    const { messages } = JSON.parse(text)
    const tool = messages.find(m => m.role === 'tool')
    if (tool) reads.push(tool)
    else requests.push(messages.filter(m => m.role === 'user'))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const reply = tool ? { role: 'assistant', content: 'Done' } : { role: 'assistant',
      tool_calls: [{ index: 0, id: 'call_demo', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) } }] }
    for (const [delta, finish_reason] of [[reply, null], [{}, tool ? 'stop' : 'tool_calls']]) {
      res.write(`data: ${JSON.stringify({id: 'fake', choices: [{ index: 0, delta, finish_reason }]})}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const agent = join(input.home, '.pi/agent')
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(agent, 'prompts'))
  writeFileSync(join(agent, 'prompts/daily-note.md'), 'Wrong global template.')
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { demo: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fake',
    models: [{ id: 'demo' }],
  } } }))
  const identities = []
  input.beforeSend = identity => !!identities.push(identity)
  let exit
  const lead = dailyLead({ spawnPi(file, args, options) {
    assert.equal(file, 'pi')
    assert.equal(options.cwd, input.cwd)
    assert.deepEqual(args, ['--mode', 'rpc', '--no-session', '--no-approve', '--no-extensions',
      '--no-context-files', '--no-skills', '--no-mcp', '--no-prompt-templates', '--prompt-template', input.path])
    const child = spawn(process.env.NERUKO_TEST_PI, [...args, '--offline', '--tools', 'read', '--model', 'demo/demo'], {
      ...options, env: { HOME: input.home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent },
    })
    exit = once(child, 'exit')
    return child
  } })
  t.after(() => lead.close())
  const tomorrow = '2026-04-13'
  for (const [day, argument] of [[input.day, ''], [tomorrow, tomorrow]]) {
    const result = await lead.run({ ...input, day, argument })
    assert.deepEqual(result, { status: 'completed', reason: 'settled' })
  }
  assert.equal(identities[0].pid, identities[1].pid)
  assert.notEqual(identities[0].session, identities[1].session)
  assert.equal(requests.length, 2)
  assert.equal(reads.length, 2)
  for (const read of reads) assert.match(JSON.stringify(read), /READ_FIXTURE_OK/)
  const expected = ['Synthetic [][][][today][all][none][][][][][][$1]',
    `Synthetic ${`[${tomorrow}]`.repeat(8)}[][][][$1]`]
  for (const [index, messages] of requests.entries()) {
    assert.equal(messages.length, 1)
    assert.ok(JSON.stringify(messages).includes(expected[index]))
    assert.doesNotMatch(JSON.stringify(messages), /\/daily-note/)
  }
  lead.close()
  await exit
})

function fixture(t, options = {}) {
  const input = project(t)
  const state = { sessionId: 'first', messageCount: 0, isStreaming: false, isCompacting: false, pendingMessageCount: 0 }
  const commands = [{ name: 'daily-note', source: 'prompt', sourceInfo: {
    path: input.path, source: 'local', scope: 'project', origin: 'top-level',
  } }]
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough() })
  const records = [], starts = []
  const lead = dailyLead({ ...options, spawnPi(...args) { starts.push(args); return child } })
  t.after(() => lead.close())
  function emit(event) { child.stdout.write(JSON.stringify(event) + '\n') }
  const accepted = Promise.withResolvers()
  child.stdin.on('data', chunk => {
    const record = JSON.parse(chunk.toString())
    records.push(record)
    const { type, id } = record
    const data = { get_state: state, get_commands: { commands }, new_session: { cancelled: false }, prompt: { disposition: 'started' } }[type]
    emit({ type: 'response', command: type, id, success: true, data })
    if (type === 'prompt') accepted.resolve()
  })
  function finish({ text = 'Synthetic text.', stopReason = 'stop', error = false, settle = true, partial, unfinished } = {}) {
    const message = { role: 'user', content: [{ type: 'text', text }] }
    const assistant = { role: 'assistant', stopReason }
    emit({ type: 'agent_start' })
    emit({ type: 'message_end', message })
    if (unfinished) emit({ type: 'tool_execution_start', toolCallId: 'unfinished' })
    if (error) emit({ type: 'tool_execution_end', isError: true })
    emit({ type: 'message_end', message: assistant })
    state.messageCount = 2
    emit({ type: 'agent_end', messages: [message, assistant], willRetry: false })
    if (settle) emit({ type: 'agent_settled', aborted: partial ? undefined : false })
  }
  return { input, lead, child, commands, state, starts, records, emit, finish, accepted: accepted.promise }
}

test('a dated run cannot use a template which ignores the requested date', async t => {
  const input = project(t)
  writeFileSync(input.path, 'Use today instead.')
  const lead = dailyLead({ spawnPi: () => assert.fail('must reject before launch') })
  assert.equal((await lead.run({ ...input, argument: input.day })).reason, 'template')
})

test('rejects any argument except the exact canonical day before launch', async t => {
  const { input, lead, starts } = fixture(t)
  for (const argument of [null, false, 0, [input.day], '2026-04-13', ' 2026-04-12', '2026-04-12\n', '2026-04-12 extra']) {
    assert.equal((await lead.run({ ...input, argument, beforeSend: () => false })).reason, 'unavailable')
  }
  for (const day of ['2026-4-12', '2026-02-29', '2026-13-01', '2026-04-12\n/other']) {
    assert.equal((await lead.run({ ...input, day, argument: day, beforeSend: () => false })).reason, 'unavailable')
  }
  assert.equal(starts.length, 0)
})

for (const argument of ['', '2026-04-12']) test(`checks exact command and expansion with argument '${argument}'`, async t => {
  const { input, lead, records, accepted, finish } = fixture(t)
  const result = lead.run({ ...input, argument })
  await accepted
  const message = records.at(-1).message
  assert.equal((await lead.run(input)).status, 'blocked')
  finish({ text: `Synthetic ${argument}text.${argument}` })
  assert.equal(message, argument ? '/daily-note 2026-04-12' : '/daily-note')
  assert.deepEqual(await result, { status: 'completed', reason: 'settled' })
  assert.equal((await lead.run(input)).status, 'blocked')
})

test('rejects a template whose expansion is indistinguishable from the dated command', async t => {
  const { input, lead, starts } = fixture(t)
  writeFileSync(input.path, '/daily-note $1')
  assert.equal((await lead.run({ ...input, argument: input.day, beforeSend: () => false })).reason, 'template')
  assert.equal(starts.length, 0)
})

test('a dated request cannot settle on the undated expansion or replay', async t => {
  const { input, lead, accepted, finish } = fixture(t)
  const result = lead.run({ ...input, argument: input.day })
  await accepted
  finish()
  assert.equal((await result).status, 'unknown')
  assert.equal((await lead.run(input)).status, 'blocked')
})

test('rejects chat, busy state, wrong identity, shadowing, changed template and missing authorization', async t => {
  const { input, lead, commands, starts, state, records } = fixture(t)
  const blocked = async () => assert.equal((await lead.run(input)).status, 'blocked')
  await lead.run({ ...input, command: 'please /daily-note' })
  assert.equal(starts.length, 0)
  state.isStreaming = true
  await blocked()
  state.isStreaming = false
  state.pendingMessageCount = 1
  await blocked()
  state.pendingMessageCount = 0
  commands.push({ name: 'daily-note', source: 'extension' })
  await blocked()
  commands.pop()
  commands[0].sourceInfo.scope = 'user'
  await blocked()
  commands[0].sourceInfo.scope = 'project'
  const path = commands[0].sourceInfo.path
  commands[0].sourceInfo.path = '/other/path'
  await blocked()
  commands[0].sourceInfo.path = path
  input.beforeSend = () => false
  await blocked()
  input.beforeSend = () => true
  state.sessionId = 'other'
  await blocked()
  state.sessionId = 'first'
  writeFileSync(input.path, 'changed')
  await blocked()
  assert.equal(starts.length, 1)
  assert.ok(!records.some(r => r.type === 'prompt'))
})

test('one exact prompt follows the synchronous check, close waits for settled', async t => {
  const { input, lead, starts, records, child, emit, accepted, finish } = fixture(t)
  let check
  input.beforeSend = identity => {
    check = { identity, index: records.length }
    return true
  }
  const result = lead.run(input)
  await accepted
  assert.deepEqual(check.identity, { pid: 123, session: 'first' })
  assert.deepEqual(records.slice(check.index), [{ id: String(check.index + 1), type: 'prompt', message: '/daily-note' }])
  assert.equal((await lead.run(input)).status, 'blocked')
  assert.equal(starts.length, 1)
  const env = starts[0][2].env
  assert.equal(env.HC_TERMINAL_ID, undefined)
  assert.equal(env.NERUKO_HOME, undefined)
  lead.close()
  finish({ settle: false })
  assert.equal(child.stdin.writableEnded, false)
  emit({ type: 'agent_settled', aborted: false })
  assert.equal((await result).status, 'completed')
  assert.equal(child.stdin.writableEnded, true)
})

for (const [name, turn, status] of [
  ['plain chat', { text: '/daily-note' }, 'unknown'],
  ['wrong expansion', { text: 'private body' }, 'unknown'],
  ['missing aborted', { partial: true }, 'unknown'],
  ['missing tool end', { unfinished: true }, 'unknown'],
  ['tool failure', { error: true }, 'failed'],
  ['assistant failure', { stopReason: 'error' }, 'failed'],
]) test(`does not claim success or replay after ${name}`, async t => {
  const { input, lead, records, accepted, finish } = fixture(t)
  const result = lead.run(input)
  await accepted
  finish(turn)
  const value = await result
  assert.equal(value.status, status)
  assert.doesNotMatch(JSON.stringify(value), /private body/)
  assert.equal((await lead.run(input)).status, 'blocked')
  assert.equal(records.filter(r => r.type === 'prompt').length, 1)
})

test('an unconfirmed session switch cannot carry yesterday’s messages into a new prompt', async t => {
  const { input, lead, accepted, finish, records } = fixture(t)
  const result = lead.run(input)
  await accepted
  finish()
  assert.equal((await result).status, 'completed')
  assert.equal((await lead.run({ ...input, day: '2026-04-13' })).status, 'blocked')
  assert.equal(records.filter(record => record.type === 'new_session').length, 1)
  assert.equal(records.filter(record => record.type === 'prompt').length, 1)
})

test('a lost response after prompt acceptance retires the instance across days', async t => {
  const { input, lead, accepted, child, starts } = fixture(t)
  const result = lead.run(input)
  await accepted
  child.emit('exit', 1)
  assert.equal((await result).status, 'unknown')
  assert.equal((await lead.run({ ...input, day: '2026-04-13' })).status, 'blocked')
  assert.equal(starts.length, 1)
})

test('abort before authorization prevents sending and abort after sending leaves Pi running', async t => {
  const { input, lead, accepted, child, starts, finish } = fixture(t)
  assert.equal((await lead.run({ ...input, signal: AbortSignal.abort() })).status, 'blocked')
  assert.equal(starts.length, 0)
  const controller = new AbortController()
  const result = lead.run({ ...input, signal: controller.signal })
  await accepted
  controller.abort()
  assert.equal((await result).status, 'unknown')
  assert.equal(child.stdin.writableEnded, false)
  finish()
  assert.equal(child.stdin.writableEnded, true)
})

test('deadline retires the pipe without aborting a running prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { input, lead, accepted, child, starts, finish } = fixture(t, { timeout: 100 })
  const result = lead.run(input)
  await accepted
  t.mock.timers.tick(100)
  assert.equal((await result).status, 'unknown')
  assert.equal(child.stdin.writableEnded, false)
  assert.equal((await lead.run({ ...input, day: '2026-04-13' })).status, 'blocked')
  assert.equal(starts.length, 1)
  finish()
  assert.equal(child.stdin.writableEnded, true)
})

test('a confirmed launch failure permits a new child on the next day', async t => {
  const input = project(t)
  let launches = 0
  const lead = dailyLead({ spawnPi() {
    launches++
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    queueMicrotask(() => { child.emit('error', Error('private')); child.emit('close', -1) })
    return child
  } })
  t.after(() => lead.close())
  for (const day of [input.day, '2026-04-13']) assert.equal((await lead.run({ ...input, day })).status, 'blocked')
  assert.equal(launches, 2)
})
