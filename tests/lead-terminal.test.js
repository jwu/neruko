import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectLead } from '../src/adapters/lead-terminal.js'

const listed = { address: 't7', state: 'live', agent: 'pi', cwd: '/launch', status: 'working' }
const detail = {
  address: 't7', state: 'live', status: { app: 'pi', state: 'done', hint: 'PRIVATE' },
  foreground: { cwd: '/repo' }, created_ms: 42,
  labels: { 'pi-herdr-agents.session': 's7', 'pi-herdr-agents.session-file': '/fake/s7.jsonl', extra: 'PRIVATE' }
}

function fakeHc(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-terminal-'))
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.PATH = dir
  writeFileSync(join(dir, 'calls'), '')
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}
    const fs = require('node:fs')
    fs.appendFileSync(__dirname + '/calls', JSON.stringify(process.argv.slice(2)) + '\\n')
    const data = fs.readFileSync(__dirname + '/' + process.argv[2], 'utf8')
    if (data === 'fail') { console.error('PRIVATE'); process.exitCode = 3 }
    else if (data === 'large') process.stdout.write('x'.repeat(5 << 20))
    else if (data === 'wait') setTimeout(() => {}, 10000)
    else process.stdout.write(data)
  `, { mode: 0o700 })
  function reply(command, data) {
    writeFileSync(join(dir, command), typeof data === 'string' ? data : JSON.stringify(data))
  }
  reply('ls', { terminals: [listed] })
  reply('get', detail)
  return { reply, calls: () => readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) }
}

test('inspectLead uses only ls and get and returns selected foreground metadata', async t => {
  const hc = fakeHc(t)
  const expected = { address: 't7', machine: 'local', cwd: '/repo', createdMs: 42,
    session: 's7', file: '/fake/s7.jsonl', status: 'done' }
  assert.deepEqual(await inspectLead('t7'), expected)
  hc.reply('get', { ...detail, labels: { 'pi-herdr-agents.session-file': '' }, status: { app: 'pi' } })
  assert.deepEqual(await inspectLead('t7'), { ...expected, session: undefined, file: undefined, status: null })
  const commands = [['ls', '--json'], ['get', '--json', '--', 't7']]
  assert.deepEqual(hc.calls(), [...commands, ...commands])
})

test('inspectLead rejects unsupported addresses before spawning and checks the listed Pi before get', async t => {
  const hc = fakeHc(t)
  for (const address of ['m/t7', 'direct:t7', 't7;echo', '', null])
    await assert.rejects(inspectLead(address), { message: 'unsupported_target' })
  assert.deepEqual(hc.calls(), [])
  for (const [terminals, code] of [
    [[], 'offline'], [[listed, listed], 'invalid_response'],
    [[{ ...listed, state: 'finished' }], 'offline'], [[{ ...listed, agent: 'other' }], 'unsupported_target'],
    [[{ ...listed, machine: 'remote' }], 'unsupported_target']
  ]) {
    hc.reply('ls', { terminals })
    await assert.rejects(inspectLead('t7'), { message: code })
  }
  assert.deepEqual(hc.calls(), Array(5).fill(['ls', '--json']))
})

test('inspectLead rejects mismatched identity and malformed metadata', async t => {
  const hc = fakeHc(t)
  hc.reply('ls', { terminals: [{ ...listed, created_ms: 43 }] })
  await assert.rejects(inspectLead('t7'), { message: 'binding_changed' })
  hc.reply('ls', { terminals: [listed] })
  for (const [patch, code] of [
    [{ address: 't8' }, 'binding_changed'], [{ machine: 'm' }, 'unsupported_target'],
    [{ state: 'finished' }, 'offline'], [{ status: { app: 'other' } }, 'unsupported_target'],
    [{ foreground: null, cwd: '/repo' }, 'invalid_response'], [{ foreground: { cwd: 'relative' } }, 'invalid_response'],
    [{ created_ms: undefined }, 'binding_changed'], [{ created_ms: 0 }, 'binding_changed'],
    [{ labels: { 'pi-herdr-agents.session': {} } }, 'invalid_response']
  ]) {
    hc.reply('get', { ...detail, ...patch })
    await assert.rejects(inspectLead('t7'), { message: code })
  }
})

test('inspectLead sanitizes command failures and enforces output and time limits', async t => {
  const hc = fakeHc(t)
  for (const [reply, message] of [['PRIVATE', 'invalid_response'], ['fail', 'offline'],
    ['large', 'output_limit'], ['wait', 'timeout']]) {
    hc.reply('ls', reply)
    await assert.rejects(inspectLead('t7'), { message })
  }
})

test('inspectLead propagates cancellation before and during execution without further commands', async t => {
  const hc = fakeHc(t)
  const reason = Error('cancelled')
  await assert.rejects(inspectLead('t7', AbortSignal.abort(reason)), error => error === reason)
  hc.reply('ls', 'wait')
  const controller = new AbortController()
  const cancelled = assert.rejects(inspectLead('t7', controller.signal), error => error === reason)
  for (let attempt = 0; attempt < 100 && !hc.calls().length; attempt++) await delay(10)
  controller.abort(reason)
  await cancelled
  assert.deepEqual(hc.calls(), [['ls', '--json']])
})
