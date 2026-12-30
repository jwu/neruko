import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { root } from '../src/paths.js'

// Use a disposable repository. Its npm stand-in resolves installed dependencies
// from the parent checkout, without fetching packages or running personal code.
test('按需预览隔离演示和真实配置，更新保留已处理项，重置仅归档指定模式', { timeout: 30000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'neruko-preview-cli-'))
  const base = join(cwd, '.preview')
  const env = { HOME: cwd, PATH: `${cwd}:${process.env.PATH}`, NERUKO_HOME: join(cwd, 'personal'),
    NERUKO_MODEL: 'fake', NERUKO_MODELS: join(cwd, 'fake.json'), HC_TERMINAL_ID: 'example' }
  const run = (name, args, input = '') => execFileSync(name, args, { cwd, env, input, encoding: 'utf8',
    stdio: 'pipe', timeout: 20000 })
  const preview = (...args) => run(process.execPath, ['scripts/preview.js', ...args])
  const chat = input => run(process.execPath, ['neruko.js', 'preview'], input + '\n/quit\n')
  t.after(() => {
    try { preview('stop') } finally { rmSync(cwd, { recursive: true, force: true }) }
  })
  for (const file of ['src', 'scripts', 'neruko.js', 'NERUKO.md', 'assets/neruko-perch.json', 'package.json', 'package-lock.json', '.gitignore'])
    cpSync(join(root, file), join(cwd, file), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'))
  const tool = (name, body) => writeFileSync(join(cwd, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  tool('npm', 'mkdir node_modules')
  tool('hc', `echo '{"labels":{"herdr.space":"test-space"}}'`)
  tool('herdr-app', 'test "$2" = tab.new && echo "$3"')
  writeFileSync(env.NERUKO_MODELS, JSON.stringify({ providers: { magpie: { api: 'openai-completions', apiKey: 'fake',
    baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'fake', name: 'Fake', input: ['text'], contextWindow: 64000, maxTokens: 1000 }] } } }))
  run('git', ['init', '-q'])
  run('git', ['add', 'NERUKO.md'])
  run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Test'])
  assert.throws(() => chat(''), /just preview/)
  assert.equal(existsSync(base), false)
  // Interrupt the starter during dependency installation. A concurrent command
  // must refuse the live lock, and the next start must not need manual cleanup.
  const ready = join(cwd, 'installing')
  tool('npm', `touch '${ready}'\nexec sleep 15`)
  const starter = spawn(process.execPath, ['scripts/preview.js', 'start', 'demo'], { cwd, env, detached: true, stdio: 'ignore' })
  const exited = once(starter, 'exit')
  try {
    await t.waitFor(() => assert.ok(existsSync(ready)), { timeout: 5000 })
    assert.throws(() => preview('stop'), /另一个预览维护命令/)
  } finally {
    if (starter.exitCode === null && !starter.signalCode) process.kill(-starter.pid, 'SIGINT')
    await exited
  }
  tool('npm', 'mkdir node_modules')
  const first = preview('start', 'demo')
  const info = () => JSON.parse(readFileSync(join(base, 'active.json')))
  const initial = info()
  assert.match(first, /PREVIEW · demo/)
  assert.equal(preview('status').includes(initial.digest), true)
  const wrong = initial.digest.slice(0, -1) + (initial.digest.endsWith('a') ? 'b' : 'a')
  writeFileSync(join(base, 'active.json'), JSON.stringify({ ...initial, digest: wrong }))
  try { assert.throws(() => preview('stop'), /不匹配/) }
  finally { writeFileSync(join(base, 'active.json'), JSON.stringify(initial)) }
  const tab = JSON.parse(preview('tab'))
  assert.equal(tab.space, 'test-space')
  assert.deepEqual(tab.argv.slice(2), ['chat', initial.digest, 'demo'])
  assert.match(chat('/reply 2 好\n/send album test\n你好'), /【本地模拟】/)
  preview('start', 'demo')
  assert.deepEqual(info(), initial)
  assert.throws(() => preview('reset', 'demo'), /preview-stop/)
  assert.throws(() => preview('start', 'live'), /preview-stop/)
  writeFileSync(join(cwd, 'NERUKO.md'), '新的测试人格')
  preview('start', 'demo')
  assert.notEqual(info().digest, initial.digest)
  assert.throws(() => run(process.execPath, tab.argv.slice(1)), /预览已更换/)
  assert.match(chat('/pending'), /2 件待决/)
  const selected = info()
  preview('stop')
  assert.throws(() => chat(''), /just preview/)
  // Losing the starter before it confirms publication must not leave a Host.
  const child = fork(join(base, 'builds', selected.digest, 'scripts/preview-host.js'), ['demo', selected.commit],
    { cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ended = once(child, 'exit')
  try {
    assert.deepEqual((await once(child, 'message'))[0], { ready: true })
    child.disconnect()
    assert.equal((await ended)[0], 1)
  } finally { if (child.exitCode === null) child.kill() }
  env.NERUKO_MODELS = './fake.json'
  preview('start', 'live')
  assert.match(chat('/pending'), /PREVIEW live .*\nNeruko · 0 件待决/)
  preview('stop')
  preview('reset', 'demo')
  assert.ok(readdirSync(base).some(name => name.startsWith('demo-')))
  assert.ok(existsSync(join(base, 'live', 'inbox.sqlite')))
  preview('start', 'demo')
  assert.match(chat('/pending'), /3 件待决/)
  preview('stop')
  assert.equal(existsSync(env.NERUKO_HOME), false)
  assert.equal(existsSync(join(cwd, '.data')), false)
  mkdirSync(env.NERUKO_HOME)
  symlinkSync(env.NERUKO_HOME, join(base, 'demo', 'terminal.json'))
  assert.throws(() => preview('start', 'demo'), /链接/)
  assert.deepEqual(readdirSync(env.NERUKO_HOME), [])
})
