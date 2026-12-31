import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { copyText } from '../src/terminal-clipboard.ts'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'neruko-clipboard-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: home }
  const writes: string[] = []
  const output = { write: (data: string) => writes.push(data) }
  const record = join(home, 'calls')
  function tool(name: string, action = '') {
    writeFileSync(join(home, name), `#!${process.execPath}
      const fs = require('node:fs')
      const input = fs.readFileSync(0).toString('${name === 'clip' ? 'utf16le' : 'utf8'}')
      fs.appendFileSync(process.env.HOME + '/calls', JSON.stringify(['${name}', process.argv.slice(2), input]) + '\\n')
      ${action}
    `, { mode: 0o700 })
  }
  function calls() {
    return existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  }
  return { env, writes, output, tool, calls }
}

const text = ' 你好 🌕\n$(echo test)\x1b]52;c;\x07 '
const frame = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`

const posixOnly = { skip: process.platform === 'win32' && '命令替身需要 POSIX shebang 和 PATH 查找' }

for (const [platform, name] of [['darwin', 'pbcopy'], ['win32', 'clip']] as const) {
  test(`${name} 只通过标准输入接收原文`, posixOnly, async t => {
    const { env, writes, output, tool, calls } = fixture(t)
    tool(name)
    assert.equal(await copyText(text, output, { platform, env, timeoutMs: 5000 }), 'local')
    assert.deepEqual(calls(), [[name, [], text]])
    assert.deepEqual(writes, [])
  })
}

test('Wayland 和 X11 依次尝试，命令失败后继续', posixOnly, async t => {
  const { env, writes, output, tool, calls } = fixture(t)
  env.WAYLAND_DISPLAY = 'fake'
  env.DISPLAY = ':fake'
  tool('wl-copy', 'process.exit(1)')
  tool('xclip', 'process.exit(1)')
  tool('xsel')
  assert.equal(await copyText(text, output, { platform: 'linux', env, timeoutMs: 5000 }), 'local')
  assert.deepEqual(calls(), [
    ['wl-copy', ['-t', 'text/plain'], text],
    ['xclip', ['-selection', 'clipboard'], text],
    ['xsel', ['--clipboard', '--input'], text],
  ])
  assert.deepEqual(writes, [])
})

test('SSH 跳过远端剪贴板，只发一条编码后的 OSC 52', async t => {
  const { env, writes, output, tool, calls } = fixture(t)
  tool('pbcopy')
  env.SSH_CONNECTION = 'fake'
  assert.equal(await copyText(text, output, { platform: 'darwin', env }), 'osc52')
  assert.deepEqual(writes, [frame])
  assert.deepEqual(calls(), [])
})

test('命令缺失或挂起时回退', { ...posixOnly, timeout: 8000 }, async t => {
  const { env, writes, output, tool, calls } = fixture(t)
  const options = { platform: 'darwin', env, timeoutMs: 2000 } as const
  assert.equal(await copyText(text, output, options), 'osc52')
  tool('pbcopy', 'setInterval(() => {}, 1000)')
  assert.equal(await copyText(text, output, options), 'osc52')
  assert.deepEqual(calls(), [['pbcopy', [], text]])
  assert.deepEqual(writes, [frame, frame])
})

test('拒绝空文本和 NUL，避免清空或截断剪贴板', async t => {
  const { env, writes, output, tool, calls } = fixture(t)
  tool('pbcopy')
  for (const invalid of ['', '\0abc']) {
    await assert.rejects(copyText(invalid, output, { platform: 'darwin', env }))
  }
  assert.deepEqual(calls(), [])
  assert.deepEqual(writes, [])
})

test('OSC 52 按 UTF-8 字节限制长度，拒绝重定向，不泄露原文', async t => {
  const { env, writes, output } = fixture(t)
  const options = { platform: 'linux', env } as const
  const limit = '中'.repeat(25_000)
  assert.equal(await copyText(limit, output, options), 'osc52')
  await assert.rejects(copyText(limit + 'a', output, options), RangeError)
  await assert.rejects(copyText(text, { ...output, isTTY: false }, options))
  await assert.rejects(copyText(text, { write() { throw new Error(text) } }, options), error => !String(error).includes(text))
  assert.equal(writes.length, 1)
})
