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
  const rows = [], copies = []
  const output = Object.assign(new EventEmitter(), {
    columns, rows: 24, isTTY: true,
    write(frame) {
      for (const match of frame.matchAll(/\x1b\]52;c;([^\x07]+)\x07/g)) copies.push(Buffer.from(match[1], 'base64').toString())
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
  assert.equal(before.at(-3), '> 继续核对 ') // The reverse-video cursor occupies the last cell.
  assert.equal(before.at(-1), '● Ready')
  const paint = painter(colors, 24)
  assert.equal(rows.at(-1), paint('added', '●') + paint('muted', ' Ready'))
  actions.update([row])
  await setImmediate()
  const lines = rows.map((line, i) => {
    // A tall popup can overpaint an existing chat row at an absolute column.
    const overlay = /^(.*)\x1b\[(\d+)G(.*)$/.exec(line)
    if (!overlay || i === rows.length - 3) return plain(line)
    assert.equal(plain(overlay[1]), before[i])
    return ' '.repeat(Number(overlay[2]) - 1) + plain(overlay[3])
  })
  assert.equal(lines.length, output.rows)
  for (const line of lines) assert.ok(width(line) <= columns, line)
  const top = lines.findIndex(line => /╭.*╮/.test(line))
  const bottom = lines.findIndex(line => /╰.*╯/.test(line))
  const chat = before.indexOf('Neruko: 已找到项目。')
  assert.ok(plain(rows[chat]).startsWith(before[chat]))
  assert.ok(top >= 0 && bottom > top, lines.join('\n'))
  assert.deepEqual(lines.slice(0, top), before.slice(0, top))
  assert.deepEqual(lines.slice(-3), before.slice(-3))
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
  return { text, raw, input, rows, actions, output, copies }
}

test('TUI-12 矮屏保留弹窗标题和页码，翻页后丢弃旧页选择', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const { input, output, rows, copies, actions } = await popup(t, { ...send, text: '长文。\n'.repeat(30) }, 40)
  output.rows = 14
  output.emit('resize')
  await setImmediate()
  assert.match(plain(rows[0]), /操作确认 1\//)
  const mouse = (type, x) => input.emit('scroll', { type, x, y: 1 })
  mouse('press', 6)
  mouse('release', 13)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(copies, ['操作确认'])
  assert.doesNotMatch(plain(rows[0]), /OSC 52/)
  mouse('press', 6)
  mouse('drag', 13)
  input.write('\x1b[6~')
  await setImmediate()
  mouse('release', 13)
  input.write('\x18')
  await setImmediate()
  assert.match(plain(rows[0]), /操作确认 2\//)
  assert.deepEqual(copies, ['操作确认'])
  input.write('\x03')
  await setImmediate()
  input.write('\x1b[D\x1b[D\x07')
  for (const height of [1, 2]) {
    output.rows = height
    output.emit('resize')
    await setImmediate()
    assert.equal(plain(rows[0]), '请放大窗口')
    mouse('press', 1)
    mouse('release', 10)
    await setImmediate()
    assert.equal(copies.at(-1), '请放大窗口')
  }
  Object.assign(output, { rows: 12, columns: 1 })
  output.emit('resize')
  await setImmediate()
  const before = copies.length
  for (const [start, end] of [[2, 10], [10, 2]]) {
    input.emit('scroll', { type: 'press', x: 1, y: start })
    input.emit('scroll', { type: 'release', x: 1, y: end })
    await setImmediate()
  }
  assert.equal(copies.length, before)
  assert.equal(actions.decide.mock.callCount(), 0)
})

for (const [row, reason, impact] of [
  [adopt, '更换绑定', '后续任务将交给新会话'],
  [send, '破坏性操作', '可能删除已有文件'],
  [send, '修改权限', '可能扩大可访问范围'],
  [send, '敏感信息外发', '接收方将看到私密内容'],
  [send, '收费操作', '可能产生额外费用'],
]) {
  test(`AUTH-07 首屏优先显示${reason}的原因和影响，保留目标和操作说明`, async t => {
    const confirmation = { level: 'popup', reason, impact }
    const { text } = await popup(t, { ...row, confirmation }, 40)
    const why = text.indexOf(`原因  ${reason}`), effect = text.indexOf(`影响  ${impact}`)
    assert.ok(why >= 0 && why < effect && effect < text.indexOf(target.project), text)
    for (const value of [target.address, target.machine, target.cwd]) assert.ok(text.includes(value), value)
    if (row.previous) {
      for (const value of [previous.address, previous.machine, previous.cwd]) assert.ok(text.includes(value), value)
    } else {
      assert.match(text, /发送，无法撤回/)
    }
  })
}

for (const [key, approve] of [['\r', true], ['\x1b[27u', false]]) {
  test(`AUTH-07 长文中间页可以${approve ? '确认' : '取消'}，只提交请求编号和决定`, async t => {
    const confirmation = { level: 'popup', reason: '收费操作', impact: '可能产生额外费用' }
    const row = { ...send, text: '请复核。\n'.repeat(60), confirmation }
    const { text, input, rows, actions } = await popup(t, row, 40)
    assert.match(text, /操作确认 1\//)
    assert.ok(text.includes(confirmation.impact))
    input.write('\x1b[6~')
    await setImmediate()
    assert.match(plain(rows.join('\n')), /操作确认 2\/[3-9]/)
    actions.decide.mock.mockImplementation((id, accepted) => ({ id, status: accepted ? 'done' : 'cancelled' }))
    input.write(key)
    await setImmediate()
    assert.deepEqual(actions.decide.mock.calls.map(call => call.arguments), [[row.id, approve]])
  })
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
