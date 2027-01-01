import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { terminalTheme } from '../src/terminal-settings.js'

function terminal(t, depth = 24, noColor = '') {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-theme-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.getter(process, 'stdout', () => ({ getColorDepth: () => depth }))
  for (const [key, value] of Object.entries({ HOME: dir, NERUKO_HOME: dir, TERM: 'xterm', NO_COLOR: noColor })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const file = join(dir, 'terminal.json')
  function save(data) {
    writeFileSync(file + '.tmp', typeof data === 'string' ? data : JSON.stringify(data))
    renameSync(file + '.tmp', file)
  }
  return { dir, save }
}

test('原子替换配置时只刷新配色，旧 paint 引用跟随主题，停止监听后保持原色', async t => {
  const { dir, save } = terminal(t)
  const theme = terminalTheme(dir)
  const { paint } = theme
  const fg = () => paint('fg', '字')
  assert.equal(theme.scrollbarColor(), undefined)
  save({ theme: 'one-dark' })
  await delay(450)
  assert.equal(fg(), '字')
  const frames = []
  const stop = theme.watchColors(() => frames.push(fg()))
  t.after(stop)
  await t.waitFor(() => assert.equal(frames.length, 1))
  const other = { avatar: false, logo: false, mouse: false, highlight: false, bubbles: { user: 'plain' } }
  save({ ...other, theme: 'one-dark' })
  await delay(450)
  save({ ...other, theme: 'one-dark', colors: { fg: '#123456' } })
  await t.waitFor(() => assert.equal(fg(), '\x1b[38;2;18;52;86m字\x1b[39m'))
  assert.equal(theme.scrollbarColor(), '#123456')
  assert.equal(theme.avatarDepth, 24)
  assert.equal(theme.bubbles.user, 'rounded')
  assert.ok(theme.logo && theme.mouse && theme.highlight)
  save({ theme: 'system' })
  await t.waitFor(() => assert.equal(fg(), '字'))
  assert.equal(theme.scrollbarColor(), undefined)
  stop()
  save({ theme: 'one-dark' })
  await delay(450)
  assert.equal(fg(), '字')
  assert.deepEqual(frames, ['\x1b[38;2;171;178;191m字\x1b[39m', '\x1b[38;2;18;52;86m字\x1b[39m', '字'])
  assert.equal(terminalTheme(dir).paint('fg', '字'), frames[0])
})

test('无效文件和错误配色不打断全屏，修复后继续刷新', async t => {
  const { dir, save } = terminal(t)
  save({ colors: { fg: 'red' } })
  const { paint, watchColors } = terminalTheme(dir)
  const warn = t.mock.method(console, 'warn', () => {})
  const refresh = t.mock.fn()
  t.after(watchColors(refresh))
  for (const data of ['{', [], { theme: 'missing' }, { colors: { fg: 'bad' } }]) {
    save(data)
    await delay(450)
    assert.equal(paint('fg', '字'), '\x1b[31m字\x1b[39m')
  }
  assert.equal(warn.mock.callCount(), 0)
  assert.equal(refresh.mock.callCount(), 0)
  save({})
  await t.waitFor(() => assert.equal(paint('fg', '字'), '字'))
})

for (const [depth, noColor, expected] of [[8, '', '\x1b[38;5;196m字\x1b[39m'], [24, '1', '字'], [1, '', '字']]) {
  test(`从 mono 切换时遵守色深 ${depth} 和 NO_COLOR=${noColor}`, async t => {
    const { dir, save } = terminal(t, depth, noColor)
    const colors = { fg: '#ff0000' }
    save({ theme: 'mono', colors })
    const { paint, watchColors } = terminalTheme(dir)
    assert.equal(paint('fg', '字'), '字')
    const refresh = t.mock.fn()
    t.after(watchColors(refresh))
    save({ theme: 'one-dark', colors })
    await t.waitFor(() => assert.equal(refresh.mock.callCount(), 1))
    assert.equal(paint('fg', '字'), expected)
    save({ theme: 'mono', colors })
    await t.waitFor(() => assert.equal(refresh.mock.callCount(), 2))
    assert.equal(paint('fg', '字'), '字')
  })
}
