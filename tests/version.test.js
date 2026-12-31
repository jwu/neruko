import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { stripVTControlCharacters as plain } from 'node:util'
import width from 'string-width'
import { setImmediate as flush } from 'node:timers/promises'
import { versionStatus } from '../src/terminal-version.js'
import { painter, themes } from '../src/terminal-colors.js'
import { deployedVersion, releasePath, runningVersion } from '../src/version.js'

const a = 'a'.repeat(40), b = 'b'.repeat(40)
function install(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'neruko-version-')))
  const original = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    if (original === undefined) delete process.env.HOME
    else process.env.HOME = original
    rmSync(home, { recursive: true, force: true })
  })
  const base = join(home, '.local/share/neruko')
  const dir = id => join(base, 'releases', id)
  const marker = id => join(dir(id), '.neruko-release.json')
  for (const id of [a, b]) {
    mkdirSync(join(dir(id), 'src'), { recursive: true })
    writeFileSync(marker(id), JSON.stringify({ commit: id }))
  }
  for (const name of ['version.js', 'terminal-version.js']) copyFileSync(resolve('src', name), join(dir(a), 'src', name))
  symlinkSync(resolve('node_modules'), join(home, 'node_modules'))
  const current = join(base, 'current')
  function activate(target) {
    rmSync(current, { force: true })
    symlinkSync(target, current)
  }
  activate(`releases/${a}`)
  return { base, dir, marker, activate, current }
}

test('running identity stays pinned when current moves or the marker changes', async t => {
  const { base, current, marker, dir, activate } = install(t)
  assert.equal(runningVersion, null)
  const loaded = await import(join(current, 'src/version.js'))
  assert.equal(loaded.runningVersion, a)
  assert.equal(releasePath(a, base), dir(a))
  assert.equal(deployedVersion(base), a)
  activate(dir(b))
  writeFileSync(marker(a), JSON.stringify({ commit: b }))
  assert.equal(loaded.runningVersion, a)
  assert.equal(loaded.deployedVersion(), b)
  assert.equal(releasePath(a, base), null)
  assert.equal((await import(join(dir(a), 'src/version.js') + '?reload')).runningVersion, null)
})

test('rejects forged release paths, links and invalid metadata', async t => {
  const { base, marker, dir, activate } = install(t)
  for (const id of [null, [a], a.slice(0, 7), `../${a}`, a.toUpperCase()]) assert.equal(releasePath(id, base), null)
  const foreign = join(base, 'other', 'releases', a)
  mkdirSync(join(foreign, 'src'), { recursive: true })
  copyFileSync(marker(a), join(foreign, '.neruko-release.json'))
  copyFileSync(resolve('src/version.js'), join(foreign, 'src/version.js'))
  activate(foreign)
  assert.equal(deployedVersion(base), null)
  assert.equal((await import(join(foreign, 'src/version.js'))).runningVersion, null)
  symlinkSync(dir(a), join(base, 'alias'))
  activate('alias')
  assert.equal(deployedVersion(base), null)
  activate(dir(a))
  writeFileSync(marker(a), '{')
  assert.equal(deployedVersion(base), null)
  unlinkSync(marker(a))
  writeFileSync(join(base, 'fake'), JSON.stringify({ commit: a }))
  symlinkSync(join(base, 'fake'), marker(a))
  assert.equal(deployedVersion(base), null)
  rmSync(dir(a), { recursive: true })
  symlinkSync(dir(b), dir(a))
  assert.equal(deployedVersion(base), null)
})

test('version report and footer follow Host, running TUI and deployed release independently', async t => {
  const { current, activate, dir } = install(t)
  const { versionStatus } = await import(join(current, 'src/terminal-version.js'))
  const calls = []
  const session = { current: { call: async method => { calls.push(method); return { commit: a } } } }
  const status = versionStatus(session)
  const paint = painter(themes.system, 24)
  await status.describe()
  assert.deepEqual(calls, ['version'])
  assert.deepEqual(status.value, { host: a, tui: a, deployed: a, update: null })
  assert.equal(plain(status.footer(50, paint)), ' Host aaaaaaa · TUI aaaaaaa')
  for (const colors of [themes['one-dark'], { muted: 'blue', fg: 'green' }, themes.mono]) {
    const style = painter(colors, 24)
    assert.equal(status.footer(50, style), style('muted', ' Host ') + style('fg', 'aaaaaaa') +
      style('muted', ' · TUI ') + style('fg', 'aaaaaaa'))
  }
  activate(dir(b))
  session.current = { call: async () => ({ commit: b }) }
  assert.equal(status.value.host, null)
  const report = await status.describe()
  assert.ok(report.includes(a) && report.includes(b) && report.includes('更新'))
  assert.equal(status.value.update, b)
  assert.match(status.footer(50, paint), /\x1b\[33m↑/)
  assert.match(plain(status.footer(50, paint)), /不一致/)
  for (let n = 0; n <= 80; n++) assert.ok(width(status.footer(n, paint)) <= n)
  const mono = painter(themes.mono, 1)
  assert.equal(status.footer(50, mono), plain(status.footer(50, paint)))
  assert.match(status.footer(50, paint), /\x1b\[38;2;136;136;136m/)
  assert.equal(plain(status.footer(2, paint)), ' ↑')
  session.current = null
  assert.equal(status.value.host, null)
  assert.match(await status.describe(), /Host.*未知/)
  session.current = { call() { throw Error('unknown method') } }
  assert.match(await status.describe(), /Host.*未知/)
  session.current = { call: async () => ({ commit: 'invalid' }) }
  assert.match(await status.describe(), /Host.*未知/)
})

test('polling follows reconnects, ignores late replies, and stops refreshing', async t => {
  const { current, activate, dir } = install(t)
  const loaded = await import(join(current, 'src/terminal-version.js'))
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const old = Promise.withResolvers()
  const session = { current: { call: () => old.promise } }
  const status = loaded.versionStatus(session)
  let renders = 0
  status.start(() => renders++)
  await flush()
  assert.equal(status.value.host, null)
  activate(dir(b))
  session.current = { call: async () => ({ commit: b }) }
  t.mock.timers.tick(2000)
  await flush()
  old.resolve({ commit: a })
  await flush()
  assert.equal(status.value.host, b)
  assert.equal(status.value.update, b)
  assert.ok(renders > 1)
  session.current = { call: () => new Promise(() => {}) }
  const report = status.describe()
  t.mock.timers.tick(1500)
  assert.match(await report, /Host.*未知/)
  session.current.call = async () => ({ commit: a })
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(status.value.host, a)
  status.stop()
  const count = renders
  activate(dir(a))
  t.mock.timers.tick(4000)
  assert.equal(renders, count)
})

test('an unknown TUI never offers an update, even for a valid deployment', async t => {
  install(t)
  const client = { call: async () => ({ commit: b }), status: 'connected' }
  const status = versionStatus(client)
  assert.match(await status.describe(), /TUI.*未知/)
  assert.deepEqual(status.value, { host: b, tui: null, deployed: a, update: null })
  client.status = 'disconnected'
  assert.equal(status.value.host, null)
})
