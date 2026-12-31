import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const old = 'a'.repeat(40), next = 'b'.repeat(40)

// Both releases run the real CLI and IPC protocol. No socket or user installation.
function fixture(t, mode) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'terminal-update-')))
  const base = join(home, '.local/share/neruko')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(base, { recursive: true })
  symlinkSync('releases/' + (mode === 'stale' ? next : old), join(base, 'current'))
  for (const sha of [old, next]) {
    const dir = join(base, 'releases', sha), src = join(dir, 'src')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(dir, '.neruko-release.json'), JSON.stringify({ commit: sha }))
    for (const name of ['cli.js', 'terminal-update.js', 'version.js', 'paths.js'])
      copyFileSync(new URL('../src/' + name, import.meta.url), join(src, name))
    if (mode === 'legacy' && sha === next) rmSync(join(src, 'terminal-update.js'))
    if (mode === 'dev' && sha === old) rmSync(join(dir, '.neruko-release.json'))
    writeFileSync(join(dir, 'neruko.js'), `
      process.stdin.isTTY = process.env.MODE !== 'stdin'
      process.stdout.isTTY = process.env.MODE !== 'pipe'
      if (!process.send) process.env.TEST_SUPERVISOR = String(process.pid)
      if (process.env.MODE === 'hang' && !process.send) {
        const schedule = global.setTimeout
        global.setTimeout = fn => schedule(fn, 1000)
      }
      await import('./src/cli.js')`)
    writeFileSync(join(src, 'local.js'), `
      export function localHost() {
        return {
          connect() { console.log('connect'); return { call() {}, close() {} } },
          observe() { return {} },
        }
      }`)
    writeFileSync(join(src, 'terminal-session.js'), 'export const terminalSession = observe => observe()')
    writeFileSync(join(src, 'terminal-settings.js'), 'export const terminalTheme = () => null')
    writeFileSync(join(src, 'terminal.js'), `
      import assert from 'node:assert/strict'
      import { mkdirSync, renameSync, unlinkSync, symlinkSync } from 'node:fs'
      export async function runTerminal(client, command, args, theme, preview, update) {
        if (!update) return console.log('direct')
        const state = { draft: '未发送', cursor: 1, anchor: { id: 45 } }
        assert.equal(update.previous, '${sha}' === '${next}' ? '${old}' : null)
        assert.deepEqual(args, [])
        if ('${sha}' === '${next}') {
          assert.deepEqual(update.state, state)
          assert.equal(update.blocked, null)
          console.log('candidate')
          if (process.env.MODE === 'fail') throw Error('startup failed')
          if (process.env.MODE === 'hang') await new Promise(resolve => setTimeout(resolve, 10000))
          if (process.env.MODE === 'signal') {
            assert.equal(String(process.ppid), process.env.TEST_SUPERVISOR)
            process.kill(process.ppid, 'SIGTERM')
            await new Promise(resolve => setTimeout(resolve, 10000))
          }
          update.ready()
          if (process.env.MODE === 'late') throw Error('after ready')
        } else if (update.blocked) {
          assert.deepEqual(update.state, state)
          assert.equal(update.blocked, '${next}')
          update.ready()
          assert.equal(update.request('${next}', state), false)
          console.log('restored')
        } else {
          update.ready()
          assert.equal(update.request('${next}', state), false)
          const link = process.env.HOME + '/.local/share/neruko/current'
          unlinkSync(link)
          symlinkSync('releases/${next}', link)
          if (process.env.MODE === 'legacy') {
            assert.equal(update.request('${next}', state), false)
            return console.log('unsupported')
          }
          assert.equal(update.request('${next}', state), true)
          if (process.env.MODE === 'race') {
            unlinkSync(link)
            symlinkSync('releases/${old}', link)
          }
          if (process.env.MODE === 'replace') {
            renameSync(process.env.NERUKO_HOME, process.env.NERUKO_HOME + '.old')
            mkdirSync(process.env.NERUKO_HOME)
          }
          assert.equal(update.request('${next}', state), false)
          console.log('switch')
        }
      }`)
  }
  const result = spawnSync(process.execPath, [join(base, 'releases', old, 'neruko.js'), 'chat'], {
    env: { HOME: home, NERUKO_HOME: join(home, 'data'), MODE: mode }, encoding: 'utf8', timeout: 20000,
  })
  if (mode === 'replace') assert.match(result.stderr, /Host 数据目录已改变/)
  const expected = { replace: 1, late: 1, signal: 143 }
  assert.equal(result.status, expected[mode] ?? 0, result.stderr + String(result.error ?? ''))
  return result.stdout.trim().split('\n')
}

test('only the first CLI attaches, then a ready replacement owns the terminal', t => {
  assert.deepEqual(fixture(t, 'success'), ['connect', 'switch', 'candidate'])
})
for (const mode of ['fail', 'hang']) test(`restore state and block failed version on ${mode}`, t => {
  assert.deepEqual(fixture(t, mode), ['connect', 'switch', 'candidate', 'restored'])
})
for (const mode of ['late', 'signal']) test(`no restart on ${mode} exit`, t => {
  const cleanup = mode === 'signal' ? ['\x1b[?2004l'] : []
  assert.deepEqual(fixture(t, mode), ['connect', 'switch', 'candidate', ...cleanup])
})
for (const mode of ['pipe', 'stdin', 'stale', 'dev']) test(`no supervisor for ${mode}`, t => {
  assert.deepEqual(fixture(t, mode), ['connect', 'direct'])
})
test('a release without the IPC handshake cannot take over', t => {
  assert.deepEqual(fixture(t, 'legacy'), ['connect', 'unsupported'])
})
test('recheck deployment after the previous child exits', t => {
  assert.deepEqual(fixture(t, 'race'), ['connect', 'switch', 'restored'])
})
test('never reconnect to a replaced data directory', t => {
  assert.deepEqual(fixture(t, 'replace'), ['connect', 'switch', '\x1b[?2004l'])
})
