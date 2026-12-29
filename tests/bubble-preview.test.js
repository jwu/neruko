import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import width from 'string-width'
import { painter } from '../src/terminal-colors.js'
import { message } from '../src/terminal-screen.js'
import { terminalTheme } from '../src/terminal-settings.js'

const plain = (_, text) => text
const color = painter({ user: 'cyan', neruko: 'magenta' }, 4)

for (const [style, tail, name] of [
  ['rail', ' ▐', '▌ Neruko: '],
  ['powerline', ' \uE0B2', 'Neruko \uE0B0 '],
]) {
  const bubbles = { user: style, neruko: style }

  test(`${style} 在 14 列内折行，用户无前缀且装饰靠右，Neruko 靠左`, () => {
    const text = '一二三四五六七\n末行'
    const user = message('user', text, 14, plain, bubbles)
    assert.equal(user.length, 3)
    for (const row of user) {
      assert.equal(width(row), 14)
      assert.ok(row.endsWith(tail))
    }
    assert.deepEqual(user.map(row => row.slice(0, -tail.length).trim()), ['一二三四五六', '七', '末行'])
    const reply = message('assistant', text, 14, plain, bubbles)
    assert.ok(reply.every(row => width(row) <= 14))
    assert.equal(reply[0], name + '一二')
    const edge = style === 'rail' ? '▌ ' : ''
    assert.deepEqual(reply.slice(1), [edge + '三四五六七', edge + '末行'])
  })

  test(`${style} 着色只使用角色前景色，不改变背景和布局`, () => {
    for (const role of ['user', 'assistant']) {
      const render = paint => message(role, '问题\n续', 20, paint, bubbles).join('\n')
      const colored = render(color)
      assert.ok(colored.includes(role === 'user' ? '\x1b[36m' : '\x1b[35m'))
      assert.equal(colored.replace(/\x1b\[3[569]m/g, ''), render(plain))
    }
  })

  test(`${style} 在不足 14 列时双方回退到 plain`, () => {
    for (const role of ['user', 'assistant']) {
      const render = styles => message(role, '中文消息\n续', 13, plain, styles)
      assert.deepEqual(render(bubbles), render({ user: 'plain', neruko: 'plain' }))
    }
  })
}

test('边框标题只显示一次，短回答留足标题空间，中文换行不挤出边框', () => {
  const bubbles = { user: 'rounded', neruko: 'rounded', namePosition: 'border' }
  const render = (text, columns) => message('assistant', text, columns, plain, bubbles)
  assert.deepEqual(render('嗯', 14), ['╭─ Neruko ─╮', '│ 嗯       │', '╰──────────╯'])
  for (const columns of [14, 32, 48]) {
    const lines = render('我在。\n' + '回答'.repeat(16), columns)
    assert.equal(lines.join('').match(/Neruko/g)?.length, 1)
    assert.ok(lines.every(line => width(line) === width(lines[0])))
    assert.ok(lines.every(line => width(line) <= columns))
  }
  assert.equal(render('早', 13)[0], 'Neruko: 早')
  assert.ok(!message('user', '早', 20, plain, bubbles).join('').includes('Neruko'))
  assert.ok(message('assistant', '早', 20, plain, { ...bubbles, neruko: 'square' })[0].startsWith('┌─ Neruko ─'))
  assert.ok(message('assistant', '早', 20, plain, { ...bubbles, neruko: 'rail' })[0].startsWith('▌ Neruko: '))
})

const presets = [
  ['soft', 'rounded', 'plain'],
  ['powerline', 'powerline', 'powerline'],
  ['rail', 'rail', 'rail'],
  ['framed', 'rounded', 'square'],
  ['mist', 'plain', 'plain', '#98C379', '#B4BFFC'],
  ['orbit', 'rounded', 'rail', '#61AFEF', '#C678DD'],
  ['echo', 'plain', 'rail', '#E5C07B', '#56B6C2'],
  ['petal', 'rounded', 'rounded', '#F0A4BC', '#C7A3FF'],
  ['signal', 'rail', 'powerline', '#98C379', '#E5C07B'],
  ['ink', 'square', 'plain', '#ABB2BF', '#61AFEF'],
  ['luna', 'powerline', 'rounded', '#56B6C2', '#E4AEF5'],
  ['ember', 'plain', 'square', '#61AFEF', '#E59973'],
]

for (const [preset, user, neruko, userColor, nerukoColor] of presets) {
  test(`${preset} 示例加载双方气泡设置且无告警`, t => {
    const dir = join(import.meta.dirname, '../examples/bubbles', preset)
    const config = JSON.parse(readFileSync(join(dir, 'terminal.json'), 'utf8'))
    assert.equal(config.theme, 'one-dark')
    if (userColor) assert.deepEqual(config.colors, { user: userColor, neruko: nerukoColor })
    const warn = t.mock.method(console, 'warn', () => {})
    const theme = terminalTheme(dir)
    assert.equal(warn.mock.callCount(), 0)
    assert.deepEqual(theme.bubbles, { user, neruko, namePosition: preset === 'petal' ? 'border' : 'inline' })
  })
}

test('预览按两位编号列出十二套示例，单独查看时保留原编号', () => {
  function headings(...args) {
    const script = join(import.meta.dirname, '../scripts/bubbles.js')
    const output = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    return output.match(/^\d+  \w+(?=  ·)/gm)
  }
  assert.deepEqual(headings(), presets.map(([name], i) => `${String(i + 1).padStart(2, '0')}  ${name}`))
  assert.deepEqual(headings('ink'), ['10  ink'])
  assert.deepEqual(headings('--long'), ['03  rail', '08  petal'])
  assert.deepEqual(headings('petal', '--long'), ['08  petal'])
})
