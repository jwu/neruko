import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { stripVTControlCharacters as plain } from 'node:util'
import width from 'string-width'
import { painter, themes } from '../src/terminal-colors.js'
import { chatScreen } from '../src/terminal-screen.js'

const target = { project: 'neruko-dev', address: 't4fs', machine: 'local', cwd: '/demo/new', status: 'pending' }
const previous = { name: 'neruko-dev', address: 'old1', machine: 'remote', cwd: '/demo/old' }
const adopt = { ...target, kind: 'adopt', id: 'a', previous }
const send = { ...target, kind: 'send', id: 'b', text: '请复核弹窗。\n保留测试记录。' }
const confirm = '[ 确认 Enter ]', cancel = '[ 取消 Esc ]'

async function popup(t, row, columns, colors = themes['one-dark']) {
  const rows = []
  const output = Object.assign(new EventEmitter(), {
    columns, rows: 24,
    write(frame) {
      // Keep unchanged chat rows and the SGR sequences on each replaced row.
      for (const [, index, line] of frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)) {
        rows[index - 1] = line
      }
    },
  })
  t.mock.getter(process, 'stdout', () => output)
  const input = new PassThrough()
  const rl = createInterface({ input, terminal: true, prompt: '' })
  t.after(() => rl.close())
  const entries = [{ id: 1, role: 'assistant', text: '已找到项目。' }]
  const actions = { value: [], start(fn) { this.update = fn }, decide: t.mock.fn() }
  chatScreen(rl, { value: { entries }, start() {} }, { value: [], start() {} },
    painter(colors, 24), () => '', {}, '', actions)
  input.write('继续核对')
  await setImmediate()
  const before = rows.map(plain)
  assert.ok(before.includes('Neruko: 已找到项目。'))
  assert.equal(before.at(-1), '> 继续核对')
  actions.update([row])
  await setImmediate()
  const lines = rows.map(plain)
  assert.equal(lines.length, output.rows)
  for (const line of lines) assert.ok(width(line) <= columns, line)
  const top = lines.findIndex(line => /╭.*╮/.test(line))
  const bottom = lines.findIndex(line => /╰.*╯/.test(line))
  assert.ok(top > before.indexOf('Neruko: 已找到项目。') && bottom > top, lines.join('\n'))
  assert.deepEqual(lines.slice(0, top), before.slice(0, top))
  assert.equal(lines.at(-1), before.at(-1))
  const panel = lines.slice(top, bottom + 1)
  for (const line of panel.slice(1, -1)) {
    assert.match(line.trim(), /^│.*│$/)
    assert.equal(width(line.trim()), width(panel[0].trim()))
  }
  assert.equal(width(panel.at(-1).trim()), width(panel[0].trim()))
  const text = panel.join('\n')
  assert.deepEqual(text.match(/\[.*?\]/g), [confirm, cancel])
  assert.doesNotMatch(lines.join('\n').replace(confirm, '').replace(cancel, ''), /Enter|Esc|Tab|Ctrl\+G|←|→|选择|PgUp|PgDn/i)
  const raw = rows.slice(top, bottom + 1).join('\n')
  assert.doesNotMatch(raw, /\x1b\[(?:4[0-9]|10[0-7]|7)[;m]/)
  for (const key of ['\x1b[D', '\x1b[C', '\x1b[A', '\x1b[B', '\t']) {
    input.write(key)
    await setImmediate()
    assert.equal(rows.slice(top, bottom + 1).join('\n'), raw)
  }
  assert.equal(actions.decide.mock.callCount(), 0)
  assert.equal(rl.line, '继续核对')
  return { text, raw }
}

for (const columns of [80, 40]) {
  test(`POP-01 ${columns} 列自动弹出改绑请求，保留对话和草稿，列出新旧目标`, async t => {
    const { text } = await popup(t, adopt, columns)
    assert.match(text, /重新绑定 neruko-dev 到 t4fs？/)
    assert.match(text, /替换原绑定.*消息.*(?:新目标|t4fs)/)
    for (const value of [target.machine, target.cwd, previous.address, previous.machine, previous.cwd]) {
      assert.ok(text.includes(value), value)
    }
  })

  test(`POP-01 ${columns} 列发送请求展示目的地和逐行正文`, async t => {
    const { text } = await popup(t, send, columns)
    for (const value of [target.project, target.address, target.machine, target.cwd]) assert.ok(text.includes(value), value)
    assert.match(text, /发送消息给 neruko-dev（t4fs）？/)
    assert.match(text, /发送，无法撤回/)
    assert.match(text, /│ 请复核弹窗。.*\n.*│ 保留测试记录。/)
  })
}

for (const [name, colors, added, removed] of [
  ['one-dark', themes['one-dark'], '38;2;152;195;121', '38;2;224;108;117'],
  ['system', themes.system, '32', '31'],
  ['mono', themes.mono],
  ['custom', { ...themes['one-dark'], added: '#12ab34', removed: '#ef2301' }, '38;2;18;171;52', '38;2;239;35;1'],
]) {
  test(`POP-02 ${name} 使用 added 和 removed 显示两个按键，无底色`, async t => {
    const { raw } = await popup(t, send, 80, colors)
    if (!added) return assert.equal(raw, plain(raw))
    assert.ok(raw.includes(`\x1b[${added}m${confirm}\x1b[39m`), raw)
    assert.ok(raw.includes(`\x1b[${removed}m${cancel}\x1b[39m`), raw)
  })
}

test('POP-02 窄屏分行显示完整按键', async t => {
  const { text } = await popup(t, send, 24)
  assert.doesNotMatch(text, /Enter.*Esc/)
  const content = text.split('\n').map(line => line.slice(1, -1).trim()).join('')
  assert.ok(content.includes('neruko-dev（t4fs）'))
  assert.ok(content.includes('无法撤回'))
})
