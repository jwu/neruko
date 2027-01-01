import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { inflateSync } from 'node:zlib'
import width from 'string-width'
import { runTerminal } from '../src/terminal.js'
import { painter, themes } from '../src/terminal-colors.js'
import { message } from '../src/terminal-screen.js'

function subscription(value) {
  const { promise, resolve } = Promise.withResolvers()
  return {
    value, closed: promise, disconnect: resolve, stops: 0,
    start(fn) { this.push = fn },
    stop() { this.stops++; resolve() },
  }
}

async function terminal(t, entries = [], bubbles, options = {}, history, initial = {}) {
  const previous = process.env.TERM
  process.env.TERM = 'xterm-256color'
  t.after(() => {
    if (previous === undefined) delete process.env.TERM
    else process.env.TERM = previous
  })
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw) { this.isRaw = raw; return this },
  })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 })
  let text = ''
  output.on('data', chunk => { text += chunk })
  t.mock.getter(process, 'stdin', () => input)
  t.mock.getter(process, 'stdout', () => output)
  const conversation = subscription({ entries, before: history && '30', ...initial })
  const inbox = subscription([])
  const calls = []
  const { preview, update, rpc, ...theme } = options
  const done = runTerminal({
    history,
    watchConversation: async () => conversation,
    watchInbox: async () => inbox,
    async submit({ text }) { calls.push(text); return { submissionId: 'accepted' } },
    async call(method, params) {
      if (method === 'version') return { commit: null }
      calls.push(method)
      return rpc?.(method, params)
    },
  }, 'chat', [], () => ({ bubbles, ...theme }), preview, update)
  t.after(async () => {
    input.end()
    conversation.disconnect()
    await done.catch(() => {})
  })
  // Replay row replacements so assertions see the current screen, including unchanged rows.
  async function screen() {
    await setImmediate()
    const rows = Array(output.rows).fill('')
    const frame = text.split('\x1b[2J').at(-1).replace(/\x1b\[[\d;]*m/g, '')
    for (const [, row, line] of frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^\x1b\r\n]*)/g)) {
      if (row <= rows.length) rows[row - 1] = line
    }
    return rows
  }
  function cursor() {
    const move = Array.from(text.matchAll(/\x1b\[(\d+);(\d+)H/g)).at(-1)
    return move?.slice(1).map(Number)
  }
  await setImmediate()
  function rawRow(n) {
    return [...text.matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)]
      .findLast(match => Number(match[1]) === n)?.[2]
  }
  return { conversation, inbox, input, output, calls, done, screen, cursor, rawRow, text: () => text }
}

function drag(term, x, y, endX, endY) {
  term.input.write('\x1b[<0;' + x + ';' + y + 'M\x1b[<32;' + endX + ';' + endY + 'M\x1b[<0;' + endX + ';' + endY + 'm')
}

function copies(term) {
  return [...term.text().matchAll(/\x1b\]52;c;([^\x07]+)\x07/g)].map(m => Buffer.from(m[1], 'base64').toString())
}

test('TUI-22 回答末行保留原有空格，LF 和 CRLF 不引入额外空行', () => {
  for (const newline of ['\n', '\r\n']) {
    const content = []
    const rows = message('assistant', '尾  ' + newline.repeat(2), 40, (_, text) => text, {}, false, content)
    assert.deepEqual(rows, ['Neruko: 尾  '])
    assert.deepEqual(content.map(row => row[0].text), rows)
  }
})

for (const columns of [40, 80]) {
  test('TUI-22 ' + columns + ' 列留白反向选到气泡，保留缩进和行尾空格，跨区不改草稿', async t => {
    t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
    const term = await terminal(t, [
      { id: 1, role: 'user', text: '开头\n  中文  \n\n尾' },
      { id: 2, role: 'assistant', text: '回答\n  code  \n' },
    ])
    term.output.columns = columns
    term.output.emit('resize')
    term.input.write('草稿\x1b[D')
    const rows = await term.screen()
    const y = rows.findIndex(line => line.includes('中文')) + 1
    const last = rows.findIndex(line => line.includes('code')) + 1
    assert.ok(y > 1 && last > y && last < 18)
    drag(term, 2, y + 4, 1, y)
    await term.screen()
    assert.match(term.rawRow(y), /\x1b\[7m  中文  \x1b\[27m/)
    assert.deepEqual(copies(term), ['  中文  \n\n尾'])
    drag(term, columns, last + 2, 1, last)
    await term.screen()
    assert.match(term.rawRow(last), /\x1b\[7m  code  \x1b\[27m/)
    drag(term, 1, last + 1, columns, 22)
    await term.screen()
    term.input.write('\x03')
    await term.screen()
    assert.deepEqual(copies(term), ['  中文  \n\n尾', '  code  ', '草稿', '草稿'])
    assert.deepEqual(term.cursor(), [22, 5])
    assert.deepEqual(term.calls, [])
  })
}

test('TUI-03/04 TUI-16 从右侧气泡跨行拖选，原按钮位置单击不重复复制', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t, [{ id: 1, role: 'user', text: '甲乙丙\n第二行' }], {}, { paint: painter(themes['one-dark'], 24) })
  term.input.write('前后\x1b[D')
  const rows = await term.screen()
  const y = rows.findIndex(row => row.includes('甲乙')) + 1
  drag(term, 76, y, 75, y + 1)
  assert.equal((await term.screen()).at(-2), '─'.repeat(term.output.columns))
  assert.match(term.rawRow(y), /\x1b\[7m乙丙\x1b\[27m/)
  assert.match(term.rawRow(y + 1), /\x1b\[7m第二\x1b\[27m/)
  assert.deepEqual(copies(term), ['乙丙\n第二'])
  term.input.write('\x1b[<0;4;23M\x1b[<0;4;23m')
  await term.screen()
  assert.deepEqual(copies(term), ['乙丙\n第二'])
  assert.deepEqual(term.cursor(), [22, 5])
  term.input.write('中')
  assert.equal((await term.screen()).at(-3), '> 前中后')
  assert.deepEqual(term.calls, [])
})

test('TUI-16 TUI-17 旧热区每一列单击都不复制，分隔线不变且草稿和光标不动', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t)
  term.input.write('草稿\x1b[D')
  const initial = await term.screen()
  const cursor = term.cursor()
  const expected = []
  for (let x = 1; x <= 8; x++) {
    drag(term, 3, 22, 6, 22)
    expected.push('草稿')
    if (x === 1) {
      term.input.write('\x03')
      expected.push('草稿')
    }
    const selected = await term.screen()
    assert.equal(selected.at(-2), initial.at(-2))
    drag(term, x, 23, x, 23)
    const cleared = await term.screen()
    assert.deepEqual(cleared.slice(-3), initial.slice(-3))
    assert.deepEqual(term.cursor(), cursor)
    assert.deepEqual(copies(term), expected)
  }
  assert.deepEqual(term.calls, [])
})

test('TUI-03/04 反向选择多行草稿，保留空行、组合字符、光标及原文', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t)
  term.input.write('甲中e\u0301\x1b[13;2u\x1b[13;2u👩‍💻乙末\x1b[D')
  const rows = await term.screen()
  const cursor = term.cursor()
  drag(term, 5, 22, 6, 20)
  await term.screen()
  assert.match(term.rawRow(20), /\x1b\[7m中e\u0301\x1b\[27m/)
  assert.match(term.rawRow(22), /\x1b\[7m👩‍💻乙\x1b\[27m/)
  term.input.write('\x18')
  assert.deepEqual((await term.screen()).slice(-5, -2), rows.slice(-5, -2))
  assert.deepEqual(copies(term), Array(2).fill('中e\u0301\n\n👩‍💻乙'))
  assert.deepEqual(term.cursor(), cursor)
  term.input.write('原')
  assert.equal((await term.screen()).at(-3), '  👩‍💻乙原末')
})

test('TUI-03/04 Markdown 软换行、跨样式复制、单击清除和禁用鼠标', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t, [{ id: 1, role: 'assistant', text: '**中文**' + '字'.repeat(20) }], {}, { highlight: true, paint: painter(themes['one-dark'], 24) })
  term.output.columns = 32
  term.output.emit('resize')
  const y = (await term.screen()).findIndex(row => row.includes('中文')) + 1
  drag(term, 1, y, 2, y + 1)
  await term.screen()
  term.input.write('\x1b[120;5u')
  await term.screen()
  assert.deepEqual(copies(term), Array(2).fill('Neruko: 中文' + '字'.repeat(11)))
  drag(term, 1, y, 1, y)
  assert.doesNotMatch((await term.screen()).at(-2), /Copy/)
  const off = await terminal(t, [], {}, { mouse: false })
  off.input.write('草稿')
  await off.screen()
  drag(off, 3, 22, 6, 22)
  assert.doesNotMatch((await off.screen()).at(-2), /Copy/)
})

for (const columns of [40, 80]) {
  test('TUI-12 ' + columns + ' 列预览、可见工具文字、失败提示与底栏，缩放不复用旧落点', async t => {
    t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
    const entries = [{ id: 1, role: 'assistant', text: '工具 read → │ ──\n[文档](demo)' }]
    const term = await terminal(t, entries, {}, { preview: 'test', highlight: true }, undefined, { failed: true })
    term.output.columns = columns
    term.output.emit('resize')
    term.input.write('保密前缀' + '中'.repeat(columns))
    const rows = await term.screen()
    const at = token => {
      const row = rows.findIndex(line => line.includes(token))
      assert.ok(row >= 0)
      return [width(rows[row].split(token)[0]) + 1, row + 1]
    }
    const expected = []
    for (const token of ['工具 read → │ ──', '[文档](demo)', '本次回答失败。', 'PREVIEW test', 'Failed']) {
      const [x, y] = at(token)
      drag(term, x, y, x + width(token) - 1, y)
      await term.screen()
      expected.push(token)
      assert.deepEqual(copies(term), expected)
    }
    drag(term, 1, 22, columns, 22)
    await term.screen()
    expected.push(rows[21].slice(2))
    assert.deepEqual(copies(term), expected)
    assert.ok(!copies(term).at(-1).includes('保密'))
    term.input.write('\x1b[<0;3;22M\x1b[<32;6;22M')
    term.output.columns--
    term.output.emit('resize')
    await term.screen()
    term.input.write('\x1b[<0;6;22m')
    await term.screen()
    assert.deepEqual(copies(term), expected)
    assert.deepEqual(term.calls, [])
  })
}

test('TUI-11 TUI-16 在分隔线上按下后流式替换，即使直到松开才收到移动也不复制新内容', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t, [], {}, {}, undefined, { running: true, partial: 'OLD' })
  term.input.write('DRAFT')
  for (const [before, after, motion] of [['OLD', 'NEW', false], ['NEW', 'END', true]]) {
    const y = (await term.screen()).findIndex(line => line.includes(before)) + 1
    assert.ok(y > 0)
    drag(term, 3, 22, 7, 22)
    await term.screen()
    term.input.write('\x1b[<0;3;23M')
    term.conversation.push({ entries: [], running: true, partial: after })
    await term.screen()
    if (motion) term.input.write('\x1b[<32;9;' + y + 'M')
    term.input.write('\x1b[<0;9;' + y + 'm')
    await term.screen()
  }
  assert.deepEqual(copies(term), ['DRAFT', 'DRAFT'])
  assert.deepEqual(term.calls, [])
})

test('TUI-10 表格续行空格与对齐填充分别定位', () => {
  for (const marker of ['-', ':-:', '-:']) {
    const content = []
    const lines = message('assistant', '|A|B|\n|' + marker + '|-|\n|123456 abcde|1234567|', 14, (_, text) => text, {}, false, content)
    const row = lines.findIndex(line => line.includes('abcde'))
    assert.ok(row >= 0)
    const cell = content[row][0]
    assert.equal(cell.text, ' abcde')
    assert.equal(cell.left, lines[row].indexOf(' abcde'))
  }
})

test('TUI-07 拖动时不复制，松开采用最后落点，单击、空白、孤立释放均忽略', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t)
  term.input.write('中文  末')
  await term.screen()
  term.input.write('\x1b[<0;3;22M\x1b[<0;3;22m')
  drag(term, 7, 22, 8, 22)
  drag(term, 50, 22, 60, 22)
  drag(term, 1, 1, 999, 999)
  drag(term, 0, 22, 6, 22)
  term.input.write('\x1b[<0;3;22M\x1b[<32;4;22M')
  await term.screen()
  assert.deepEqual(copies(term), [])
  term.input.write('\x1b[<0;6;22m\x1b[<0;6;22m')
  await term.screen()
  assert.deepEqual(copies(term), ['中文'])
  assert.match(term.rawRow(1), /\x1b\[1G\x1b\[7m 已发送 OSC 52 /)
  assert.doesNotMatch(term.text(), /Copied!/)
})

test('TUI-08 终端拒绝剪贴板写入时只提示失败，不改草稿', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t)
  const write = term.output.write.bind(term.output)
  let attempts = 0
  term.output.write = data => {
    if (data.startsWith('\x1b]52;')) {
      attempts++
      throw Error('blocked')
    }
    return write(data)
  }
  term.input.write('原稿')
  await term.screen()
  drag(term, 3, 22, 6, 22)
  assert.equal((await term.screen()).at(-3), '> 原稿')
  term.input.write('\x03')
  assert.equal((await term.screen()).at(-3), '> 原稿')
  assert.equal(attempts, 2)
  assert.match(term.rawRow(1), /\x1b\[1G\x1b\[7m 复制失败 /)
  assert.doesNotMatch(term.text(), /Copied!|已发送 OSC/)
})

function localClipboard(t) {
  const home = mkdtempSync(join(tmpdir(), 'neruko-copy-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const name of ['pbcopy', 'wl-copy']) {
    writeFileSync(join(home, name), `#!${process.execPath}
      const fs = require('node:fs')
      const text = fs.readFileSync(0, 'utf8')
      setTimeout(() => fs.appendFileSync(process.env.HOME + '/copies', text), text === '甲' ? 150 : 0)
    `, { mode: 0o700 })
  }
  t.mock.property(process, 'env', { HOME: home, PATH: home, WAYLAND_DISPLAY: 'fake' })
  return home
}

test('TUI-07/08 慢剪贴板连续三次拖选各写一次，右上角反显一秒后恢复首行', { skip: process.platform === 'win32' }, async t => {
  const home = localClipboard(t)
  const term = await terminal(t, numbered(1, 50))
  term.input.write('甲乙丙')
  const before = await term.screen()
  const first = term.rawRow(1), cursor = term.cursor()
  drag(term, 3, 22, 4, 22)
  drag(term, 5, 22, 6, 22)
  drag(term, 7, 22, 8, 22)
  for (let i = 0; i < 160 && !term.text().includes('Copied!'); i++) await delay(25)
  assert.equal(term.rawRow(1), first + '\x1b[72G\x1b[7m Copied! \x1b[27m')
  assert.equal(readFileSync(join(home, 'copies'), 'utf8'), '甲乙丙')
  assert.deepEqual((await term.screen()).slice(1, -2), before.slice(1, -2))
  assert.deepEqual(term.cursor(), cursor)
  await delay(650)
  assert.match(term.rawRow(1), /Copied!/)
  await delay(500)
  assert.equal(term.rawRow(1), first)
  assert.deepEqual(term.cursor(), cursor)
  assert.deepEqual(copies(term), [])
})

test('TUI-05 右侧只剩一列时横移以容纳宽字符光标', async t => {
  const term = await terminal(t)
  term.input.write('a'.repeat(77) + '中\x1b[D')
  await term.screen()
  assert.ok(term.rawRow(22).endsWith('\x1b[7m中\x1b[27m'))
  assert.deepEqual(term.cursor(), [22, 79])
  term.input.write('乙')
  assert.ok((await term.screen()).at(-3).endsWith('乙中'))
})

test('TUI-05 输入光标反显完整汉字和行尾空格，主题更新重绘，退出恢复硬件光标', async t => {
  let current = painter(themes['one-dark'], 24), reload, stopped = false
  const term = await terminal(t, [], {}, {
    paint: (...args) => current(...args),
    watchColors(fn) { reload = fn; return () => { stopped = true } },
  })
  assert.ok(term.text().includes('\x1b[?25l'))
  assert.ok(term.rawRow(22).includes('\x1b[7m' + current('fg', ' ') + '\x1b[27m'))
  term.input.write('甲乙\x1b[D')
  await term.screen()
  for (const colors of [themes['one-dark'], { fg: '#112233' }, themes.system]) {
    current = painter(colors, 24)
    reload()
    await term.screen()
    assert.ok(term.rawRow(22).includes('\x1b[7m' + current('fg', '乙') + '\x1b[27m'))
    assert.deepEqual(term.cursor(), [22, 5])
  }
  term.input.write('\x03/quit\r')
  await term.done
  assert.ok(stopped && term.text().includes('\x1b[?25h'))
})

for (const columns of [40, 80]) {
  test('FOOT-06 ' + columns + ' 列多行输入，队列、待决、思考、工作、离线和重连不改变位置', async t => {
    const paint = painter(themes['one-dark'], 24)
    const term = await terminal(t, [], undefined, { paint, avatarDepth: 24 })
    term.output.columns = columns
    term.output.emit('resize')
    term.input.write('第一行\x1b[13;2u第二行')
    term.inbox.push([{ id: 1 }])
    for (const [state, label, color] of [
      [{}, 'Ready', 'added'], [{ running: true }, 'Thinking', 'keyword'],
      [{ running: true, partial: '回答' }, 'Working', 'operator'],
      [{ offline: true }, '离线，正在重连', 'statusError'], [{}, 'Ready', 'added'],
    ]) {
      term.conversation.push({ entries: [], queued: 2, agentCount: 2, ...state })
      const rows = await term.screen()
      const raw = term.rawRow(24)
      assert.ok(raw.startsWith(paint(color, '●') + paint(state.offline ? 'statusError' : 'muted', ' ' + label)), raw)
      for (const text of ['排队 2', '待决 1']) assert.ok(raw.includes(paint('warning', text)), raw)
      if (!state.offline) assert.ok(raw.includes(paint('muted', '2 Agents')))
      assert.doesNotMatch(raw, /\x1b\[(?:4[0-9]|10[0-7]|7)[;m]/)
      assert.equal(stripVTControlCharacters(raw), rows.at(-1))
      assert.ok(width(rows.at(-1)) <= columns)
      assert.match(rows.at(-5), /─/)
      assert.deepEqual(rows.slice(-4, -1), ['> 第一行', '  第二行', '─'.repeat(columns)])
      assert.deepEqual(term.cursor(), [22, 9])
      if (columns === 80) assert.match(rows.at(-1), /Host \? · TUI \?$/)
    }
  })

  test('FOOT-04 ' + columns + ' 列实际 /send 失败可恢复，成功不留回执、历史或占位行', async t => {
    t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
    const paint = painter(themes['one-dark'], 24)
    const first = Promise.withResolvers()
    const calls = []
    const rpc = (method, params) => {
      calls.push([method, params])
      return calls.length === 1 ? first.promise : { sent: true, address: 't1', id: 'sent-id' }
    }
    const term = await terminal(t, [], undefined, { paint, rpc, avatarDepth: 24 })
    term.output.columns = columns
    term.output.emit('resize')
    const initial = await term.screen()
    term.input.write('/send demo 测试\r')
    const busy = await term.screen()
    assert.match(busy.at(-4), /发送中/)
    assert.match(busy.at(-1), /Working/)
    first.reject(Object.assign(Error('隐藏异常'), { code: 'operation_failed' }))
    await setImmediate()
    const failed = await term.screen()
    assert.match(failed.at(-4), columns === 40 ? /失败 Ctrl\+R/ : /发送失败 Ctrl\+R/)
    assert.ok(term.rawRow(21).includes('\x1b[38;2;224;108;117m'))
    assert.match(failed.at(-1), /Failed/)
    const retry = failed.at(-4)
    const x = width(retry.slice(0, retry.indexOf('Ctrl+R'))) + 1
    drag(term, x, 21, x + 5, 21)
    await term.screen()
    assert.deepEqual(copies(term), ['Ctrl+R'])
    term.input.write('\x12\r')
    assert.equal((await term.screen()).at(-3), '> /send demo 测试')
    assert.equal(calls.length, 1)
    term.input.write('\r')
    await setImmediate()
    const done = await term.screen()
    assert.deepEqual(calls, Array(2).fill(['terminalAction', { kind: 'send', project: 'demo', text: '测试' }]))
    assert.doesNotMatch(done.join(''), /发送失败|发送中|已发送|sent-id|隐藏异常/)
    assert.deepEqual(done.slice(-3), initial.slice(-3))
    assert.equal(width(done.at(-4)), columns)
  })
}

test('FOOT-04 发送结果未知，不能用 Ctrl+R 恢复重发', async t => {
  const rpc = async () => { throw Object.assign(Error('内部异常'), { code: 'outcome_unknown' }) }
  const term = await terminal(t, [], undefined, { rpc })
  term.input.write('/send demo 任务\r')
  await setImmediate()
  term.input.write('\x12')
  const rows = await term.screen()
  assert.match(rows.at(-4), /结果未知.*核对/)
  assert.doesNotMatch(rows.join(''), /Ctrl\+R|内部异常|Failed/)
  assert.equal(rows.at(-3), '> ')
  assert.deepEqual(term.calls, ['terminalAction'])
})

test('FOOT-05 自定义主题、系统色和无色终端保留相同的 Footer 文本', async t => {
  for (const [name, colors, depth] of [
    ['system', themes.system, 4], ['mono', themes.mono, 1],
    ['custom', { muted: 'blue', fg: 'green', error: 'red', warning: 'yellow', added: 'cyan' }, 24],
  ]) await t.test(name, async t => {
    const paint = painter(colors, depth)
    const term = await terminal(t, [], undefined, { paint })
    term.conversation.push({ entries: [], queued: 2 })
    term.inbox.push([{ id: 1 }])
    const row = (await term.screen()).at(-1)
    assert.match(row, /^● Ready · 排队 2 · 待决 1 +Host/)
    const raw = term.rawRow(24)
    if (name === 'mono') assert.equal(raw, row)
    else {
      assert.ok(raw.includes('\x1b[33m排队 2\x1b[39m'))
      assert.ok(raw.startsWith(paint('added', '●') + paint('muted', ' Ready') + paint('muted', ' · ')))
    }
    term.conversation.push({ entries: [], failed: true })
    await term.screen()
    if (name !== 'mono') assert.ok(term.rawRow(24).includes('\x1b[31m Failed\x1b[39m'))
  })
})

test('页脚固定在多行草稿下方，显示已知在线数与非零计数', async t => {
  const term = await terminal(t, [], undefined, {}, undefined, { agentCount: 2 })
  term.input.write('前\x1b[13;2u后')
  const rows = await term.screen()
  assert.match(rows.at(-1), /^● Ready · 2 Agents +Host \? · TUI \?$/)
  assert.equal(width(rows.at(-1)), 80)
  assert.deepEqual(rows.slice(-4, -1), ['> 前', '  后', '─'.repeat(80)])
  assert.deepEqual(term.cursor(), [22, 5])
  term.inbox.push([{ id: 42 }])
  term.conversation.push({ entries: [], agentCount: 1, running: true, queued: 3 })
  assert.match((await term.screen()).at(-1), /^● Thinking · 1 Agent · 排队 3 · 待决 1 +Host/)
  term.conversation.push({ entries: [], agentCount: 0 })
  assert.match((await term.screen()).at(-1), /^● Ready · 0 Agents · 待决 1 +Host/)
  term.conversation.push({ entries: [] })
  assert.match((await term.screen()).at(-1), /^● Ready · 待决 1 +Host/)
})

test('页脚缩窄时先省版本和分隔符，离线不显示过期在线数', async t => {
  const term = await terminal(t)
  term.inbox.push([{ id: 42 }])
  term.conversation.push({ entries: [], agentCount: 2, queued: 3, running: true })
  for (const [columns, expected] of [[33, '● Thinking 2 Agents 排队 3 待决 1'], [19, '● Thinking 2 Agents'], [10, '● Thinking']]) {
    term.output.columns = columns
    term.output.emit('resize')
    assert.equal((await term.screen()).at(-1), expected)
  }
  term.output.columns = 80
  term.output.emit('resize')
  term.conversation.push({ entries: [], offline: true, agentCount: 2 })
  assert.match((await term.screen()).at(-1), /^● 离线，正在重连 · 待决 1 +Host/)
})

test('页脚在 80 和 40 列间缩放，不挤占待决、离线与排队', async t => {
  const term = await terminal(t)
  assert.match((await term.screen()).at(-1), /Host \? · TUI \?$/)
  term.output.columns = 40
  term.output.emit('resize')
  term.inbox.push([{ id: 1 }])
  term.conversation.push({ entries: [], queued: 2, offline: true })
  const narrow = await term.screen()
  assert.equal(narrow.length, 24)
  assert.match(narrow.at(-1), /离线.*排队 2.*待决 1/)
  assert.doesNotMatch(narrow.at(-1), /Host/)
  term.output.columns = 80
  term.output.emit('resize')
  term.input.write('/version\r')
  const wide = await term.screen()
  assert.match(wide.at(-1), /离线.*待决 1.*Host \? · TUI \?$/)
  assert.match(wide.join('\n'), /Host 未知\nTUI 未知\n已部署 .*\nTUI 可用更新：未知/)
  assert.deepEqual(term.calls, [])
})

test('升级首帧离线仍可编辑，重连补页恢复锚点', async t => {
  const state = { draft: '前后', cursor: 1, anchor: { id: 4, offset: 0 } }
  const update = { state, ready() {} }
  const term = await terminal(t, [], undefined, { update }, async () => ({ before: null, entries: numbered(1, 29) }), { offline: true, epoch: 0 })
  term.input.write('中')
  assert.equal((await term.screen()).at(-3), '> 前中后')
  term.conversation.push({ entries: numbered(30, 70), before: '30', epoch: 1 })
  await setImmediate()
  const restored = await term.screen()
  assert.match(restored[1], /记录 4/)
  assert.equal(restored.at(-3), '> 前中后')
  assert.deepEqual(term.calls, [])
})

test('升级补页失败仍显示可编辑的草稿', async t => {
  const state = { draft: '前后', cursor: 1, anchor: { id: 4, offset: 0 } }
  const term = await terminal(t, numbered(30, 70), undefined, { update: { state, ready() {} } }, async () => { throw Error('历史暂不可用') })
  term.input.write('中')
  const rows = await term.screen()
  assert.match(rows.at(-4), /原记录不可用/)
  assert.equal(rows.at(-3), '> 前中后')
  assert.deepEqual(term.calls, [])
})

test('全屏预览标志固定，缩窄、翻页与离线保留待决和草稿', async t => {
  const entries = numbered(1, 80)
  const term = await terminal(t, entries, undefined, { preview: 'live abcdef12' })
  assert.ok((await term.screen()).includes('PREVIEW live abcdef12'))
  Object.assign(term.output, { columns: 32, rows: 12 })
  term.output.emit('resize')
  term.inbox.push([{ id: 1 }])
  term.input.write('草稿\x1b[5~')
  const rows = await term.screen()
  assert.ok(rows.includes('PREVIEW live abcdef12'))
  assert.match(rows.at(-5), /Ctrl\+End/)
  assert.match(rows.at(-1), /待决 1/)
  term.conversation.push({ entries, offline: true })
  const offline = await term.screen()
  assert.ok(offline.includes('PREVIEW live abcdef12'))
  assert.match(offline.at(-5), /Ctrl\+End/)
  assert.match(offline.at(-1), /离线.*待决 1/)
  assert.equal(offline.at(-3), '> 草稿')
  assert.deepEqual(term.cursor(), [10, 7])
  term.output.columns = 16
  term.output.emit('resize')
  assert.match((await term.screen()).join('\n'), /PREVIEW\s+live\s+abcdef12/)
})

function bubbleGap(rows, text) {
  const body = rows.findIndex(row => row.trimStart() === `│ ${text} │`)
  assert.ok(body >= 0, `缺少用户气泡 ${text}`)
  assert.match(rows[body + 1], /╰─+╯$/)
  assert.equal(rows[body + 2], '')
  return body + 2
}

test('全屏用户消息靠右，Neruko 靠左，缩放后草稿留在页脚上方', async t => {
  const term = await terminal(t, [
    { id: 1, role: 'user', text: '问题' },
    { id: 2, role: 'assistant', text: '回答\n续' },
  ])
  assert.ok(term.text().includes('\x1b[?1049h'))
  assert.equal((await term.screen()).at(-3), '> ')
  term.input.write('草稿')
  for (const [columns, rows] of [[80, 24], [56, 16]]) {
    if (columns !== term.output.columns) {
      Object.assign(term.output, { columns, rows })
      term.output.emit('resize')
    }
    const lines = await term.screen()
    assert.equal(lines.at(-3), '> 草稿')
    const question = lines.indexOf(' '.repeat(columns - 8) + '│ 问题 │')
    const answer = lines.indexOf('Neruko: 回答')
    assert.ok(question >= 0 && answer > question)
    assert.equal(lines[answer + 1], '续')
  }
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['草稿'])
  term.input.write('\x1b[A')
  assert.equal((await term.screen()).at(-3), '> 草稿')
})

test('全屏圆角用户气泡靠右，方角流式回答靠左，缩放保留多行内容和草稿', async t => {
  const entries = [{ id: 1, role: 'user', text: '问题\n续' }]
  const term = await terminal(t, entries, { user: 'rounded', neruko: 'square' })
  term.input.write('草稿')
  term.conversation.push({ entries, running: true, partial: '回答\n续' })
  for (const columns of [80, 48]) {
    if (columns !== term.output.columns) {
      term.output.columns = columns
      term.output.emit('resize')
    }
    const lines = await term.screen()
    const pad = ' '.repeat(columns - 8)
    const user = lines.indexOf(pad + '╭──────╮')
    assert.ok(user >= 0)
    assert.deepEqual(lines.slice(user, user + 4), [
      pad + '╭──────╮', pad + '│ 问题 │', pad + '│ 续   │', pad + '╰──────╯',
    ])
    const answer = lines.indexOf('┌──────────────┐')
    assert.equal(lines[user + 4], '')
    assert.equal(faceRow(lines), user + 5)
    assert.equal(answer, user + 6)
    assert.deepEqual(lines.slice(answer, answer + 4), [
      '┌──────────────┐', '│ Neruko: 回答 │', '│ 续           │', '└──────────────┘',
    ])
    assert.equal(lines.at(-3), '> 草稿')
  }
  term.conversation.push({ entries: [...entries, { id: 2, role: 'assistant', text: '完成' }] })
  const final = await term.screen()
  assert.ok(final.includes('│ Neruko: 完成 │'))
  assert.doesNotMatch(final.join('\n'), /回答/)
  assert.equal(final.at(-3), '> 草稿')
})

test('用户保留圆角气泡，独立标题在流式与完成时各只显示一行', async t => {
  const entries = [{ id: 1, role: 'user', text: '问题' }]
  const term = await terminal(t, entries, {
    user: 'rounded', neruko: 'plain', namePosition: 'above', heading: '(O_O) Neruko',
  })
  term.input.write('草稿')
  for (const running of [true, false]) {
    const text = running ? '正在写' : '回答'
    term.conversation.push(running ? { entries, running, partial: text } :
      { entries: [...entries, { id: 2, role: 'assistant', text }] })
    const lines = await term.screen()
    assert.ok(lines.some(row => row.endsWith('│ 问题 │')))
    assert.equal(lines.filter(row => row.includes('(O_O)')).length, 1)
    const i = lines.indexOf('(O_O) Neruko')
    assert.ok(i > 0)
    assert.equal(lines[i + 1], text)
    assert.equal(lines.at(-3), '> 草稿')
  }
})

for (const role of ['user', 'neruko']) {
  test(`全屏只为 ${role} 开启气泡时另一方保持纯文本，保留用户键入的 >`, async t => {
    const term = await terminal(t, [], role === 'user' ? { user: 'rounded' } : { user: 'plain', neruko: 'square' })
    term.input.write('> 引用\r')
    await setImmediate()
    assert.deepEqual(term.calls, ['> 引用'])
    term.conversation.push({ entries: [
      { id: 1, role: 'user', text: term.calls[0] },
      { id: 2, role: 'assistant', text: '回答' },
    ] })
    const lines = await term.screen()
    const question = role === 'user' ? ' '.repeat(70) + '│ > 引用 │' : ' '.repeat(74) + '> 引用'
    assert.ok(lines.includes(question))
    assert.ok(lines.includes(role === 'neruko' ? '│ Neruko: 回答 │' : 'Neruko: 回答'))
    assert.equal(lines.at(-3), '> ')
  })
}

test('全屏翻页查看历史再回到最新记录，输入保持不变', async t => {
  const entries = Array.from({ length: 30 }, (_, id) => ({ id, role: 'user', text: `记录 ${id}` }))
  const term = await terminal(t, entries, { user: 'plain' })
  term.input.write('草稿')
  const latest = await term.screen()
  assert.ok(latest.map(row => row.trimStart()).includes('记录 29'))
  assert.ok(!latest.map(row => row.trimStart()).includes('记录 0'))
  term.input.write('\x1b[5~') // Page Up
  const older = await term.screen()
  assert.ok(older.map(row => row.trimStart()).includes('记录 0'))
  assert.ok(!older.map(row => row.trimStart()).includes('记录 29'))
  assert.equal(older.at(-3), '> 草稿')
  term.input.write('\x1b[6~') // Page Down
  assert.deepEqual(await term.screen(), latest)
})

// Keep one record per line for tests that navigate by exact row counts.
const plainLeft = { user: 'plain', userAlign: 'left' }

for (const columns of [40, 80]) {
  test(`TUI-18 ${columns} 列滚动显示细条，悬停放大，移开或停滚一秒后隐藏`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const entries = Array.from({ length: 250 }, (_, id) => ({ id, role: 'user', text: '消息 ' + id }))
    const paint = painter(themes['one-dark'], 24)
    const term = await terminal(t, entries, plainLeft, { paint })
    term.output.columns = columns
    term.output.emit('resize')
    const move = (x, y = 3) => term.input.write(`\x1b[<35;${x};${y}M`)
    const cells = async () => {
      await term.screen()
      return Array.from({ length: 19 }, (_, i) => term.rawRow(i + 1).split(`\x1b[${columns}G`)[1] ?? '')
    }
    const thin = paint('fg', '┃'), wide = paint('fg', '█'), track = paint('muted', '│')
    const tail = handle => [...Array(17).fill(track), handle, handle]
    const tick = ms => t.mock.timers.tick(ms)
    assert.equal((await cells()).join(''), '')
    term.conversation.push({ entries, running: true, partial: '新消息' })
    assert.equal((await cells()).join(''), '')
    term.input.write('\x1b[<64;5;3M')
    assert.deepEqual(await cells(), tail(thin))
    tick(700)
    term.input.write('\x1b[<64;5;3M')
    tick(650)
    term.conversation.push({ entries, running: true, partial: '流式追加' })
    move(8)
    tick(349)
    assert.deepEqual(await cells(), tail(thin))
    tick(1)
    assert.equal((await cells()).join(''), '')
    term.input.write('\x1b[1;5F')
    const before = await term.screen()
    assert.deepEqual(await cells(), tail(thin))
    move(columns)
    tick(1500)
    assert.deepEqual(await cells(), tail(wide))
    assert.deepEqual(await term.screen(), before)
    for (const button of [1, 2]) {
      term.input.write(`\x1b[<${button};${columns};3M\x1b[<${button + 32};${columns - 1};3M\x1b[<${button};${columns - 1};3m`)
      assert.deepEqual(await cells(), tail(thin))
      assert.deepEqual(await term.screen(), before)
      assert.deepEqual(copies(term), [])
      move(columns)
      await cells()
    }
    move(columns, 20)
    tick(999)
    assert.deepEqual(await cells(), tail(thin))
    tick(1)
    assert.equal((await cells()).join(''), '')
    move(columns)
    await cells()
    term.input.write('\x1b[O\x1b[I')
    assert.equal((await cells()).join(''), '')
    // A terminal forwarding only button motion cannot report a later departure.
    term.input.write(`\x1b[<0;${columns};1M\x1b[<0;${columns};1m`)
    assert.deepEqual(await cells(), [thin, thin, ...Array(17).fill(track)])
    tick(1000)
    assert.equal((await cells()).join(''), '')
    assert.notEqual((await term.screen())[0], before[0])
    move(columns)
    await cells()
    term.conversation.push({ entries: entries.slice(0, 1) })
    assert.equal((await cells()).join(''), '')
    term.conversation.push({ entries })
    assert.equal((await cells()).join(''), '')
  })
}

for (const columns of [40, 80]) {
  test(`TUI-21 ${columns} 列图形滑块避开复制提示，跨末列只复制正文`, { skip: process.platform === 'win32' }, async t => {
    const home = localClipboard(t)
    const entries = Array.from({ length: 250 }, (_, id) => ({ id, role: 'user', text: '右侧文字' }))
    const term = await terminal(t, entries, { user: 'plain' }, { avatarDepth: 24, scrollbarColor: () => '#ABB2BF' })
    term.output.columns = columns
    term.output.emit('resize')
    await term.screen()
    term.input.write('\x1b_Gi=52418;OK\x1b\\\x1b[1;5H')
    const rows = await term.screen()
    const row = rows.findIndex(line => line.includes('右侧文字')) + 1
    assert.ok(row > 0)
    const placement = (y, height) => new RegExp(`\\x1b\\[${y};${columns}H\\x1b_Ga=T,[^;]+,c=1,r=${height},`)
    assert.match(term.text(), placement(1, 2))
    let offset = term.text().length
    drag(term, columns - 8, row, columns, row)
    await term.screen()
    term.input.write(`\x1b[<35;${columns};8M`)
    await t.waitFor(() => assert.match(term.text().slice(offset), /Copied!/))
    await term.screen()
    assert.match(term.text().slice(offset), placement(2, 1))
    offset = term.text().length
    await t.waitFor(() => assert.match(term.text().slice(offset), placement(1, 2)), { timeout: 3000 })
    assert.equal(readFileSync(join(home, 'copies'), 'utf8'), '右侧文字')
  })

  test(`TUI-20/21 ${columns} 列协商后用图形滑块，悬停放大，移开一秒后清除`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const paint = painter(themes['one-dark'], 24)
    let color = '#ABB2BF', reload
    const term = await terminal(t, numbered(1, columns === 40 ? 250 : 40), plainLeft, {
      paint, avatarDepth: 24, scrollbarColor: () => color, watchColors(fn) { reload = fn },
    })
    term.output.columns = columns
    term.output.emit('resize')
    await term.screen()
    term.input.write('\x1b[<64;5;3M')
    const body = (await term.screen()).slice(0, 17)
    const cells = () => body.map((_, i) => term.rawRow(i + 1).split('\x1b_G')[0].split(`\x1b[${columns}G`)[1])
    const thin = paint('fg', '┃'), track = paint('muted', '│')
    const fallback = cells(), row = fallback.indexOf(thin) + 1, size = fallback.filter(cell => cell === thin).length
    assert.ok(row > 0 && size >= 2)
    assert.doesNotMatch(term.text(), /_Ga=T,[^;]*i=5200[34],/)
    let offset = term.text().length
    async function frame() {
      const rows = await term.screen()
      assert.deepEqual(rows.slice(0, 17), body)
      const delta = term.text().slice(offset)
      offset = term.text().length
      return delta
    }
    const move = x => term.input.write(`\x1b[<35;${x};3M`)
    const remove = id => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`
    const thumb = /\x1b\[(\d+);(\d+)H\x1b_Ga=T,t=d,f=32,o=z,i=(5200[34]),p=1,s=19,v=(\d+),c=1,r=(\d+),C=1,q=2;([^\x1b]+)\x1b\\/
    function image(delta, stroke, previous) {
      const match = delta.match(thumb)
      assert.ok(match, '应在最右列发送滑块图片')
      const [, y, x, id, height, rows, payload] = match
      assert.deepEqual([+y, +x, +height, +rows], [row, columns, 38 * size, size])
      if (previous) {
        assert.notEqual(id, previous)
        assert.ok(delta.slice(0, match.index).includes(remove(previous)))
      }
      const rgba = inflateSync(Buffer.from(payload, 'base64'))
      assert.equal(rgba.length, 19 * 4 * height)
      const line = rgba.subarray(0, 19 * 4)
      const pixels = Array.from({ length: 19 }, (_, i) => line.readUInt32BE(i * 4))
      assert.deepEqual(pixels.filter(pixel => pixel & 255), Array(stroke).fill(parseInt(color.slice(1) + 'ff', 16)))
      assert.ok(rgba.equals(Buffer.alloc(rgba.length, line)), '滑块每行像素应一致')
      assert.deepEqual(cells(), fallback.map(cell => cell === thin ? undefined : track))
      return id
    }
    term.input.write('\x1b_Gi=52418;OK\x1b\\')
    const narrow = image(await frame(), 6)
    move(columns)
    const wide = image(await frame(), 18, narrow)
    t.mock.timers.tick(1500)
    assert.ok(!(await frame()).includes(remove(wide)))
    move(columns - 1)
    const active = image(await frame(), 6, wide)
    t.mock.timers.tick(999)
    assert.ok(!(await frame()).includes(remove(active)))
    t.mock.timers.tick(1)
    assert.ok((await frame()).includes(remove(active)))
    assert.ok(cells().every(cell => !cell))

    move(columns)
    const hovered = image(await frame(), 18)
    color = '#112233'
    reload()
    const updated = image(await frame(), 18, hovered)
    color = undefined
    reload()
    const plain = await frame()
    assert.ok(plain.includes(remove(updated)))
    assert.doesNotMatch(plain, thumb)
    assert.deepEqual(cells(), fallback.map(cell => cell === thin ? paint('fg', '█') : track))
    move(columns - 1)
    assert.doesNotMatch(await frame(), thumb)
    assert.deepEqual(cells(), fallback)
    color = '#ABB2BF'
    reload()
    const restored = image(await frame(), 6)
    term.input.write('\x1b[O')
    assert.ok((await frame()).includes(remove(restored)))
    term.input.write('\x1b[I')
    move(columns)
    const focused = image(await frame(), 18)
    term.output.columns = columns + 1
    term.output.emit('resize')
    assert.ok((await frame()).includes(remove(focused)))
    term.output.columns = columns
    term.output.emit('resize')
    await frame()
    move(columns)
    const last = image(await frame(), 18)
    term.input.write('/quit\r')
    await term.done
    const exit = term.text().slice(offset)
    assert.ok(exit.includes(remove(last)) && exit.indexOf(remove(last)) < exit.indexOf('\x1b[?1049l'))
  })
}

test('TUI-19 拖选到最右列不接管手势，悬停和移开保留反显与再次复制', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const entries = Array.from({ length: 60 }, (_, id) => ({ id, role: 'user', text: '右侧文字' }))
  const term = await terminal(t, entries, { user: 'plain' })
  const bottom = (await term.screen()).findLastIndex(line => line.endsWith('右侧文字')) + 1
  assert.equal(bottom, 19)
  drag(term, 72, bottom, 80, bottom)
  await term.screen()
  assert.deepEqual(copies(term), ['右侧文字'])
  term.input.write('\x1b[<35;80;8M')
  await term.screen()
  assert.match(term.rawRow(bottom), /\x1b\[7m右侧文字\x1b\[27m\x1b\[80G█/)
  term.input.write('\x1b[<35;79;8M')
  await term.screen()
  assert.match(term.rawRow(bottom), /\x1b\[80G┃/)
  term.input.write('\x03')
  await term.screen()
  assert.deepEqual(copies(term), ['右侧文字', '右侧文字'])
})

test('滚轮、跳转和拖动不会写入草稿，翻阅旧消息时保持位置', async t => {
  const entries = Array.from({ length: 60 }, (_, id) => ({ id, role: 'user', text: `消息 ${id}` }))
  const term = await terminal(t, entries, plainLeft)
  assert.ok(term.text().includes('\x1b[?1006h'))
  assert.ok(term.text().includes('\x1b[?1003h'))
  assert.doesNotMatch(term.text(), /\x1b\[80G[█│┃]/)
  term.input.write('前后\x1b[D')
  const latest = await term.screen()
  term.input.write('\x1b[<64;7;8M')
  const older = await term.screen()
  assert.equal(older[1], latest[0])
  assert.match(older.at(-4), /Ctrl\+End ↓ $/)
  assert.match(older.at(-1), /Host \? · TUI \?$/)
  term.input.write('\x1b[<72;7;8M')
  const held = await term.screen()
  assert.equal(held[5], older[0])
  const next = [...entries.slice(1), { id: 60, role: 'user', text: '新消息' }]
  term.conversation.push({ entries: next, running: true, partial: '正在写' })
  assert.equal((await term.screen())[0], held[0])
  term.input.write('\x1b[1;6A')
  const previous = await term.screen()
  assert.equal(previous[1], held[0])
  term.input.write('\x1b[1;6B')
  assert.equal((await term.screen())[0], held[0])
  term.input.write('\x1b[1;5H')
  assert.ok((await term.screen()).some(row => row.includes('消息 1')))
  term.input.write('\x1b[<0;80;1M\x1b[<32;80;21M\x1b[<0;80;21m')
  assert.ok((await term.screen()).includes('Neruko: 正在写'))
  term.input.write('\x1b[<64;7;8M\x1b[1;5F')
  term.conversation.push({ entries: next, running: true, partial: '更新' })
  const end = await term.screen()
  assert.ok(end.includes('Neruko: 更新'))
  assert.doesNotMatch(end.at(-4), /Ctrl\+End/)
  assert.deepEqual(term.cursor(), [22, 5])
  term.input.write('中\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['前中后'])
  assert.ok(term.text().includes('\x1b[?1006l'))
  assert.ok(term.text().includes('\x1b[?1003l'))
})

function numbered(first, end) {
  return Array.from({ length: end - first }, (_, i) => ({ id: first + i, role: 'user', text: `记录 ${first + i}` }))
}

test('首次接入从离线空窗口跟随最新消息，断线时停止思考和回答动画', async t => {
  const term = await terminal(t, [], {}, { avatarDepth: 24 }, async () => assert.fail('不应补页'),
    { offline: true, epoch: -1, before: null })
  assert.match((await term.screen()).at(-1), /离线/)
  term.input.write('前后\x1b[D')
  for (const [epoch, partial] of ['', '预览'].entries()) {
    const view = { entries: numbered(30, 90), before: '30', epoch, running: true, partial }
    term.conversation.push(view)
    const online = await term.screen()
    assert.ok(online.some(row => row.endsWith('│ 记录 89 │')))
    assert.match(online.at(-5), partial ? /正在回答/ : /正在思考/)
    term.conversation.push({ ...view, offline: true })
    const offline = await term.screen()
    assert.match(offline.at(-1), /离线/)
    assert.doesNotMatch(offline.join('\n'), /正在思考|正在回答/)
    assert.equal(offline.at(-3), '> 前后')
    assert.deepEqual(term.cursor(), [22, 5])
  }
})

test('离线继续翻阅，重连跨页恢复最后位置，期间新回答只显示一次', async t => {
  const calls = [], pending = Promise.withResolvers()
  const entries = numbered(30, 90)
  const term = await terminal(t, entries, plainLeft, {}, ({ before }) => {
    calls.push(before)
    if (before === '120') return pending.promise
    return { entries: numbered(30, 90), before: null }
  })
  term.input.write('前后\x1b[D\x1b[5~')
  term.conversation.push({ entries, offline: true })
  assert.match((await term.screen()).at(-1), /离线.*重连/)
  term.input.write('\x1b[1;5H')
  const row = (await term.screen()).indexOf('记录 30')
  assert.ok(row >= 0)
  assert.deepEqual(calls, [])
  const next = { entries: numbered(120, 150), before: '120', epoch: 1 }
  term.conversation.push(next)
  assert.match((await term.screen()).at(-4), /恢复阅读位置/)
  const reply = { id: 150, role: 'assistant', text: '最新回答' }
  term.conversation.push({ ...next, entries: [...next.entries, reply] })
  term.inbox.push([{ id: 42 }])
  pending.resolve({ entries: numbered(90, 120), before: '90' })
  await setImmediate()
  const restored = await term.screen()
  assert.deepEqual(calls, ['120', '90'])
  assert.equal(restored[row], '记录 30')
  assert.match(restored.at(-4), /有新消息/)
  assert.match(restored.at(-1), /待决 1/)
  assert.equal(restored.at(-3), '> 前后')
  assert.deepEqual(term.cursor(), [22, 5])
  term.input.write('\x1b[1;5F')
  assert.equal((await term.screen()).filter(line => line.includes('最新回答')).length, 1)
})

test('离线回车不离开阅读位置，恢复期间 Ctrl+End 取消继续追页', async t => {
  const entries = numbered(30, 90), page = Promise.withResolvers(), calls = []
  const term = await terminal(t, entries, plainLeft, {}, ({ before }) => {
    calls.push(before)
    return page.promise
  })
  term.input.write('\x1b[5~')
  const first = (await term.screen())[0]
  term.conversation.push({ entries, offline: true })
  term.input.write('\r')
  assert.equal((await term.screen())[0], first)
  term.conversation.push({ entries: numbered(120, 150), before: '120', epoch: 1 })
  assert.equal((await term.screen())[0], first)
  term.input.write('\x1b[1;5F')
  const latest = await term.screen()
  assert.ok(latest.includes('记录 149'))
  assert.doesNotMatch(latest.at(-4), /恢复|Ctrl\+End/)
  page.resolve({ entries: numbered(90, 120), before: '90' })
  await setImmediate()
  assert.deepEqual(await term.screen(), latest)
  assert.deepEqual(calls, ['120'])
})

test('原记录不可用时给出回到最新消息的入口', async t => {
  const term = await terminal(t, numbered(30, 90), {}, {}, async () => ({ entries: [], before: null }))
  term.input.write('\x1b[5~')
  term.conversation.push({ entries: numbered(120, 150), before: '120', epoch: 1 })
  await setImmediate()
  assert.match((await term.screen()).at(-4), /原记录不可用.*Ctrl\+End/)
  term.input.write('\x1b[1;5F')
  const latest = await term.screen()
  assert.ok(latest.some(line => line.endsWith('│ 记录 149 │')))
  assert.doesNotMatch(latest.at(-4), /原记录|Ctrl\+End/)
})

test('向上跨两页时保持首条消息、草稿和光标，到开头不再请求', async t => {
  const term = await terminal(t, numbered(60, 90), plainLeft)
  const pages = []
  term.conversation.loadEarlier = () => {
    const page = Promise.withResolvers()
    pages.push(page)
    return page.promise
  }
  term.conversation.push({ entries: numbered(60, 90), before: '60' })
  term.input.write('前后\x1b[D')
  await term.screen()
  for (const [i, first] of [60, 30].entries()) {
    term.input.write('\x1b[5~\x1b[5~\x1b[5~')
    const waiting = await term.screen()
    assert.equal(pages.length, i + 1)
    const row = waiting.indexOf(`记录 ${first}`)
    assert.ok(row >= 0)
    assert.match(waiting.at(-4), /加载/)
    const next = { entries: numbered(first - 30, 90), before: i ? null : '30' }
    term.conversation.push(next)
    pages[i].resolve(next)
    const loaded = await term.screen()
    assert.equal(loaded[row], `记录 ${first}`)
    assert.doesNotMatch(loaded.at(-4), /新消息|开头/)
    term.conversation.push({ ...next, running: true, partial: '流式更新' })
    assert.equal((await term.screen())[row], `记录 ${first}`)
    assert.equal(pages.length, i + 1)
    assert.equal(loaded.at(-3), '> 前后')
    assert.deepEqual(term.cursor(), [22, 5])
  }
  term.input.write('\x1b[1;5H\x1b[5~')
  const top = await term.screen()
  assert.ok(top.includes('记录 0'))
  assert.match(top.at(-4), /开头/)
  assert.equal(pages.length, 2)
})

test('窄屏接近首行时补页，隐藏记录不挡路，收到新消息后能重试', async t => {
  const calls = []
  const term = await terminal(t, numbered(30, 48), plainLeft, {}, async ({ before }) => {
    calls.push(before)
    if (calls.length === 1) throw Error('offline')
    if (before === '30') return { entries: [], before: '20' }
    return { entries: numbered(0, 20), before: null }
  })
  Object.assign(term.output, { columns: 32, rows: 14 })
  term.output.emit('resize')
  await term.screen()
  term.input.write('\x1b[5~')
  await setImmediate()
  const failed = await term.screen()
  assert.equal(failed[0], '记录 31')
  assert.match(failed.at(-4), /失败.*重试/)
  term.conversation.push({ entries: numbered(30, 49), before: '31' })
  const held = await term.screen()
  assert.equal(held[0], failed[0])
  assert.match(held.at(-4), /有新消息.*重试/)
  assert.deepEqual(calls, ['30'])
  term.input.write('\x1b[5~')
  await setImmediate()
  const merged = await term.screen()
  assert.equal(merged[0], '记录 30')
  assert.deepEqual(calls, ['30', '30', '20'])
  term.input.write('\x1b[5~')
  assert.equal((await term.screen())[0], '记录 12')
})

test('短历史翻页等待时收到流式更新，旧消息插入后仍保留阅读位置', async t => {
  const entries = numbered(30, 35)
  const term = await terminal(t, entries, plainLeft)
  const page = Promise.withResolvers()
  term.conversation.loadEarlier = () => page.promise
  term.conversation.push({ entries, before: '30' })
  await term.screen()
  term.input.write('\x1b[5~')
  const row = (await term.screen()).indexOf('记录 30')
  term.conversation.push({ entries, before: '30', running: true, partial: '流式更新' })
  await term.screen()
  const next = { entries: numbered(0, 35), before: null, running: true, partial: '流式更新' }
  term.conversation.push(next)
  page.resolve(next)
  assert.equal((await term.screen())[row], '记录 30')
  term.input.write('\x1b[<64;2;2M')
  assert.equal((await term.screen())[row + 1], '记录 30')
  term.input.write('\x1b[1;5F')
  assert.ok((await term.screen()).includes('Neruko: 流式更新'))
})

test('上翻失败可重试，另一端追加消息不挪动草稿，回到底部不受迟到分页影响', async t => {
  const entries = numbered(30, 60)
  const term = await terminal(t, entries, plainLeft, { avatarDepth: 24 })
  const other = await terminal(t, entries)
  const page = Promise.withResolvers()
  let attempts = 0
  term.conversation.loadEarlier = () => ++attempts === 1 ? Promise.reject(Error('offline')) : page.promise
  term.conversation.push({ entries, before: '30' })
  term.input.write('前后\x1b[D')
  await term.screen()
  term.input.write('\x1b[5~')
  const failed = await term.screen()
  assert.match(failed.at(-4), /失败.*重试/)
  term.input.write('\x1b[<64;2;2M')
  other.input.write('另一端提问\r')
  await setImmediate()
  assert.deepEqual(other.calls, ['另一端提问'])
  const question = { id: 60, role: 'user', text: other.calls[0] }
  const reply = { id: 61, role: 'assistant', text: '最新回答' }
  const live = { entries: [...entries, question, reply], before: '30' }
  other.conversation.push(live)
  term.conversation.push(live)
  assert.ok((await other.screen()).includes('Neruko: 最新回答'))
  const held = await term.screen()
  assert.equal(attempts, 2)
  assert.equal(held.indexOf('记录 30'), failed.indexOf('记录 30'))
  assert.match(held.at(-4), /新消息/)
  assert.deepEqual(term.cursor(), [22, 5])
  term.output.columns = 36
  term.output.emit('resize')
  assert.match((await term.screen()).at(-4), /有新消息/)
  term.input.write('\x1b[1;5F')
  const latest = await term.screen()
  assert.doesNotMatch(latest.at(-4), /新消息|加载|重试/)
  assert.equal(latest.filter(row => row.includes('最新回答')).length, 1)
  const next = { entries: [...numbered(0, 60), question, reply], before: null }
  term.conversation.push(next)
  page.resolve(next)
  assert.deepEqual(await term.screen(), latest)
  term.input.write('中\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['前中后'])
})

test('不足一屏时滚轮不锁住后续输出，导航会取消连按退出', async t => {
  const term = await terminal(t)
  term.input.write('\x1b[<64;2;2M')
  await term.screen()
  term.conversation.push({ entries: [], running: true, partial: '行\n'.repeat(60) + '末尾' })
  assert.ok((await term.screen()).includes('末尾'))
  term.input.write('\x03\x1b[1;5H\x03草稿')
  assert.equal((await term.screen()).at(-3), '> 草稿')
  assert.equal(term.input.isRaw, true)
})

test('禁用鼠标时保留翻页键，关闭时不修改鼠标模式', async t => {
  const entries = Array.from({ length: 48 }, (_, id) => ({ id, role: 'assistant', text: String(id) }))
  const term = await terminal(t, entries, {}, { mouse: false })
  const latest = await term.screen()
  term.input.write('\x1b[<64;3;3M')
  assert.deepEqual(await term.screen(), latest)
  term.input.write('\x1b[5~')
  assert.notDeepEqual(await term.screen(), latest)
  term.input.write('/quit\r')
  await term.done
  assert.doesNotMatch(term.text(), /\x1b\[\?100[02346][lh]/)
})

test('回答高亮按可见文本换行并对齐气泡，只为模型排版 Markdown 与代码', async t => {
  const paint = painter(themes['one-dark'], 24)
  const text = '## 结果\n普通正文和 `命令`\n```ts\nconst label = "中文很长的一行内容"\n```\n下一行'
  const bubbles = { neruko: 'rounded', namePosition: 'border' }
  for (const columns of [14, 32, 80]) {
    const plain = message('assistant', text, columns, paint, bubbles)
    const colored = message('assistant', text, columns, paint, bubbles, true)
    const visible = colored.map(stripVTControlCharacters)
    assert.deepEqual(visible, message('assistant', text.replace('`命令`', '命令'), columns, (_, value) => value, bubbles))
    assert.ok(visible.every(row => width(row) === width(visible[0]) && width(row) <= columns))
    assert.match(colored[1], /\x1b\[1m.*## 结果.*\x1b\[22m/)
    assert.notDeepEqual(colored, plain)
    assert.deepEqual(message('user', text, columns, paint, bubbles, true), message('user', text, columns, paint, bubbles))
  }
  const term = await terminal(t, [], {}, { highlight: true, paint })
  term.conversation.push({ entries: [], running: true, partial: text.split('中文')[0] })
  await term.screen()
  assert.ok(term.text().includes('\x1b[38;2;198;120;221mconst\x1b[39m'))
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text }] })
  const lines = await term.screen()
  assert.ok(lines.includes('普通正文和 命令'))
  assert.ok(term.text().includes('\x1b[38;2;152;195;121m"中文很长的一行内容"\x1b[39m'))
  assert.doesNotMatch(term.text(), /\x1b\[48;/)
})

test('全屏 Markdown 分块更新只重绘变化行，缩放、完成与重开历史保持一致', async t => {
  const chunks = [
    '### 标题\n**粗',
    '体** *斜体* ~~删除线~~ `行内代码`\n- 列表\n> 引用\n\n| 功能 | Pi | Neruko |\n|---|:-',
    '--:|:---:|\n| 代码语法高亮 | ✅ | 待确认 |\n| 表格自动排版 | ✅ | 待确认 |\n\n``',
    '`typescript\nfunction greet(name: string): string {\n  return `Hello, ',
    '${name}!`;\n}\n``',
    '`',
  ]
  const text = chunks.join('')
  const entries = [{ id: 1, role: 'user', text: '示例' }]
  const history = [...entries, { id: 2, role: 'assistant', text }]
  const paint = painter(themes['one-dark'], 24)
  const options = { highlight: true, paint, avatarDepth: 24 }
  const bubbles = { namePosition: 'above' }
  const term = await terminal(t, entries, bubbles, options)
  async function resize(session, columns) {
    Object.assign(session.output, { columns, rows: 40 })
    session.output.emit('resize')
    await session.screen()
  }
  async function check(session, source, running) {
    const rows = await session.screen()
    assert.equal(rows.at(-3), '> 提醒我')
    assert.deepEqual(session.cursor(), [38, 7])
    assert.match(rows.at(-7), /▄▆/)
    assert.match(rows.at(-4), /^───.*╭╥╮/)
    assert.equal(rows.slice(-7, -2).join('').includes('正在回答'), running)
    const question = bubbleGap(rows, '示例')
    const body = rows.slice(question + 1, -7)
    // Ignore layout and delimiters, but check the payload independently of message().
    const content = value => value.replace(/[^\p{L}\p{N}✅]/gu, '')
    assert.equal(content(body.join('')), content('Neruko' + source))
    const expected = message('assistant', source, session.output.columns, paint, bubbles, true)
    assert.deepEqual(body.slice(0, expected.length), expected.map(stripVTControlCharacters))
    assert.ok(body.slice(expected.length).every(row => row === ''))
    return body
  }
  async function update(snapshot) {
    const offset = term.text().length
    term.conversation.push(snapshot)
    const body = await check(term, snapshot.partial ?? text, !!snapshot.running)
    const frame = term.text().slice(offset)
    assert.doesNotMatch(frame, /\x1b\[2J|\x1b\[38;1H\x1b\[2K/)
    assert.ok(frame.split('\x1b[2K').length - 1 < term.output.rows)
    return body
  }
  term.input.write('提醒我\x1b[D')
  await resize(term, 80)
  let partial = ''
  for (const [i, chunk] of chunks.entries()) {
    partial += chunk
    await update({ entries, running: true, partial })
    if (i === 1 || i === 4) {
      await resize(term, i === 1 ? 40 : 80)
      await check(term, partial, true)
    }
  }
  const preview = await check(term, text, true)
  const completed = await update({ entries: history })
  assert.deepEqual(completed, preview)
  await resize(term, 40)
  const narrow = await check(term, text, false)
  term.input.write('\x03/quit\r')
  await term.done
  const reopened = await terminal(t, history, bubbles, options)
  reopened.input.write('提醒我\x1b[D')
  for (const [columns, expected] of [[80, completed], [40, narrow]]) {
    await resize(reopened, columns)
    assert.deepEqual(await check(reopened, text, false), expected)
  }
  const answer = completed.join('\n')
  assert.match(answer, /### 标题\n粗体 斜体 删除线 行内代码/)
  const styles = term.text().replace(/\x1b\[(?:38;[\d;]+|39)m/g, '')
  assert.ok(styles.includes('\x1b[1m粗体\x1b[22m'))
  assert.ok(styles.includes('\x1b[3m斜体\x1b[23m'))
  assert.ok(styles.includes('\x1b[9m删除线\x1b[29m'))
  assert.match(answer, /列表\n.*引用/)
  assert.match(answer, /功能 +│ +Pi +│ +Neruko *\n─+┼─+┼─+/)
  assert.match(answer, /代码语法高亮 +│ +✅ +│ +待确认 *\n表格自动排版 +│ +✅ +│ +待确认/)
  assert.ok(answer.includes('function greet(name: string): string {\n  return `Hello, ${name}!`;\n}'))
  assert.ok(term.text().includes('\x1b[38;2;198;120;221mfunction\x1b[39m'))
})

test('打字时猫先看，Neruko 随后跟上，移动光标和换行时两者分别转向', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  async function eyes(ms = 0) {
    t.mock.timers.tick(ms)
    const rows = await term.screen()
    return rows[rows.findIndex(row => row.startsWith('───')) - 1]
  }
  term.input.write('你')
  assert.match(await eyes(), /▀▀▀▀▀.*▖  ▖/)
  t.mock.timers.tick(170)
  term.input.write('好')
  assert.match(await eyes(89), /▀▀▀▀▀.*▖  ▖/)
  assert.match(await eyes(1), /▄▄▀▀▀.*▖  ▖/)
  term.input.write('你们看什么')
  await eyes()
  assert.match(await eyes(100), /▀▀▀▄▄.*▖  ▖/)
  term.input.write('一起看光标呀呀')
  assert.match(await eyes(), /▀▀▀▄▄.*▗  ▗/)
  term.input.write('\x01')
  assert.match(await eyes(), /▀▀▀▄▄.*▖  ▖/)
  assert.match(await eyes(100), /▄▄▀▀▀.*▖  ▖/)
  term.input.write('\x05')
  await eyes()
  await eyes(100)
  term.input.write('\x1b[13;2u')
  await eyes()
  assert.match(await eyes(100), /▄▄▀▀▀.*▖  ▖/)
  assert.deepEqual(term.cursor(), [22, 3])
  term.input.write('\x03')
  assert.match(await eyes(), /─  ─/)
  term.input.write('字')
  await eyes()
  term.input.write('\x03')
  await eyes()
  const before = term.text()
  await eyes(300)
  assert.equal(term.text(), before)
  term.input.write('/quit\r')
  await term.done
})

test('持续打字和停笔时交错眨眼，闭眼时移动光标不会丢失跟随目标', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  async function eyes(ms = 0) {
    t.mock.timers.tick(ms)
    return (await term.screen()).at(-5)
  }
  term.input.write('你')
  await eyes()
  await eyes(1000)
  term.input.write('在看我打字吗？')
  await eyes()
  assert.match(await eyes(699), /▀▀▀▄▄.*▖  ▖/)
  assert.match(await eyes(1), /▀▀▀▄▄.*─  ─/)
  term.input.write('继续写下去')
  assert.match(await eyes(179), /▀▀▀▄▄.*─  ─/)
  assert.match(await eyes(1), /▀▀▀▄▄.*▗  ▗/)
  assert.match(await eyes(1240), /╰───╯.*▗  ▗/)
  term.input.write('\x01')
  assert.match(await eyes(), /╰───╯.*▖  ▖/)
  assert.match(await eyes(159), /╰───╯.*▖  ▖/)
  assert.match(await eyes(1), /▄▄▀▀▀.*▖  ▖/)
  assert.deepEqual(term.cursor(), [22, 3])
  assert.equal((await term.screen()).at(-3), '> 你在看我打字吗？继续写下去')
  assert.match(await eyes(2670), /╰───╯/)
  term.input.write('\x03')
  await eyes()
  const cleared = term.text()
  await eyes(200)
  assert.equal(term.text(), cleared)
  term.input.write('/quit\r')
  await term.done
  const closed = term.text()
  await eyes(12000)
  assert.equal(term.text(), closed)
})

test('四行趴姿共享分隔线，图形确认前用前景字符，草稿不混入协议回复', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  assert.ok(term.text().includes('\x1b_Ga=q,i=52418'))
  assert.doesNotMatch(term.text(), /_Ga=T|\x1b\[48;/)
  const rows = await term.screen()
  assert.match(rows.at(-4), /^───.*╭╥╮.*─$/)
  assert.match(rows.at(-1), /Host \? · TUI \?$/)
  assert.match(rows.at(-7), /▄▆/)
  term.input.write('\x1b_Gi=52418;OK\x1b\\')
  await term.screen()
  assert.ok(term.text().includes('\x1b[18;4H\x1b_Ga=T'))
  assert.ok(term.text().includes('c=16,r=4,C=1'))
  const offset = term.text().length
  t.mock.timers.tick(1050)
  await term.screen()
  assert.match(term.text().slice(offset), /_Ga=d,d=I,.*_Ga=T/)
  term.input.write('中文')
  assert.equal((await term.screen()).at(-3), '> 中文')
  assert.deepEqual(term.cursor(), [22, 7])
  term.input.write('\x1b[13;2u续')
  await term.screen()
  assert.ok(term.text().includes('\x1b[17;4H\x1b_Ga=T'))
  const before = term.text().length
  term.output.columns = 30
  term.output.emit('resize')
  assert.equal((await term.screen()).at(-6), '（o_o）')
  assert.match(term.text().slice(before), /_Ga=d,d=I,/)
  term.output.columns = 80
  term.output.emit('resize')
  await term.screen()
  term.input.write('\r')
  await term.screen()
  assert.deepEqual(term.calls, ['中文\n续'])
  const noFace = rows => assert.doesNotMatch(rows.join('\n'), /（-_-）|（o_o）|\(・_・\)|\(－_－\)|\(・o・\)/)
  noFace(await term.screen())
  term.conversation.push({ entries: [], running: true })
  const waiting = await term.screen()
  noFace(waiting)
  assert.equal(waiting.at(-5).trim(), '正在思考.')
  const start = term.text().length
  t.mock.timers.tick(1150)
  await term.screen()
  assert.ok(term.text().slice(start).includes('\x1b[18;4H\x1b_Ga=T'))
  term.conversation.push({ entries: [], running: true, partial: '这是一段回答' })
  const reply = await term.screen()
  noFace(reply)
  assert.match(reply.at(-5), /正在回答\.+$/)
  assert.ok(reply.includes('Neruko: 这是一段回答'))
  const talking = term.text().length
  t.mock.timers.tick(180)
  await term.screen()
  assert.ok(term.text().slice(talking).includes('\x1b[18;4H\x1b_Ga=T'))
  term.conversation.push({ entries: [], running: false })
  await term.screen()
  const last = term.text().length
  term.input.write('/quit\r')
  await term.done
  assert.match(term.text().slice(last), /_Ga=d,d=I,.*\x1b\[\?1049l/)
})

test('彩色字符版在原位抬眼、眨眼和说话，流式期间仍能跟随下一条草稿', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  const entries = [{ id: 1, role: 'user', text: '看看这里' }]
  term.input.write('看看这里\r')
  async function pose(ms = 0) {
    t.mock.timers.tick(ms)
    const rows = await term.screen()
    assert.doesNotMatch(rows.join('\n'), /（-_-）|（o_o）|\(・_・\)|\(－_－\)|\(・o・\)/)
    assert.match(rows.at(-4), /^───.*╭╥╮/)
    assert.match(rows.at(-7), /▄▆/)
    return rows
  }
  await pose()
  term.conversation.push({ entries, running: true })
  assert.match((await pose()).at(-5), /▔▔▀▀▀.*正在思考\./)
  assert.match((await pose(1150)).at(-5), /▀▀▀▔▔/)
  assert.match((await pose(980)).at(-5), /╰───╯/)
  term.conversation.push({ entries, running: true, partial: '正在写' })
  const talking = await pose()
  assert.match(talking.at(-5), /正在回答/)
  assert.match(talking.at(-4), /  o  /)
  assert.match((await pose(180)).at(-4), /  ─  /)
  term.input.write('新草稿')
  await pose()
  const draft = await pose(260)
  assert.match(draft.at(-5), /▄▄▀▀▀.*正在回答/)
  assert.equal(draft.at(-3), '> 新草稿')
  term.output.columns = 36
  term.output.emit('resize')
  term.inbox.push([{}])
  term.conversation.push({ entries, running: true, partial: '继续', queued: 2 })
  const narrow = await pose()
  assert.match(narrow.at(-7), /正在回答/)
  assert.match(narrow.join('\n'), /排队 2/)
  assert.match(narrow.join('\n'), /待决 1/)
  term.conversation.push({ entries, running: false })
  assert.doesNotMatch((await pose()).join('\n'), /正在回答|正在思考/)
  term.input.write('\x03/quit\r')
  await term.done
})

test('嘴型只跟随新增正文，快慢、断流、标点和结束互不干扰', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  let partial = ''
  async function mouth(ms, delta) {
    t.mock.timers.tick(ms)
    if (delta !== undefined) {
      partial += delta
      term.conversation.push({ entries: [], running: true, partial })
    }
    const rows = await term.screen()
    assert.match(rows.at(-5), /正在回答/)
    return rows.at(-4).split('╭╥╮')[1].trim()
  }
  assert.equal(await mouth(0, '看'), 'o')
  assert.equal(await mouth(179, ''), 'o')
  assert.equal(await mouth(1), '─')
  assert.equal(await mouth(1200, ''), '─')
  assert.equal(await mouth(0, '你在写什么呢'), 'o')
  assert.equal(await mouth(60, '我'), 'o')
  assert.equal(await mouth(60), '─')
  assert.equal(await mouth(99, '也'), '─')
  assert.equal(await mouth(1), '▪')
  // A comma arriving 20 ms into a movement cannot erase that frame.
  assert.equal(await mouth(20, '，'), '▪')
  assert.equal(await mouth(100), '─')
  assert.equal(await mouth(99, '想'), '─')
  assert.equal(await mouth(1), 'o')
  assert.equal(await mouth(10, '。”'), 'o')
  assert.equal(await mouth(170), '─')
  assert.equal(await mouth(149, '那'), '─')
  assert.equal(await mouth(1), 'o')
  assert.equal(await mouth(15, '个'), 'o')
  assert.equal(await mouth(165), '─')
  assert.equal(await mouth(150), '─')
  assert.equal(await mouth(1000, '   '), '─')
  assert.equal(await mouth(0, '猫'.repeat(1000)), 'o')
  assert.equal(await mouth(120), '─')
  assert.equal(await mouth(100), '─')
  assert.equal(await mouth(600, '一二三四五六'), 'o')
  assert.equal(await mouth(20, '七'), 'o')
  assert.equal(await mouth(100), '─')
  assert.equal(await mouth(100), '─')
  assert.equal(await mouth(600, '你好'), 'o')
  assert.equal(await mouth(160, '。下一句'), 'o')
  assert.equal(await mouth(20), '─')
  assert.equal(await mouth(150), '─')
  assert.equal(await mouth(120, '开始'), '─')
  assert.equal(await mouth(30), 'o')
  assert.equal(await mouth(180), '─')
  assert.equal(await mouth(420, '好'), 'o')
  term.conversation.push({ entries: [], running: false })
  assert.match((await term.screen()).at(-4), /  ─  /)
  const closed = term.text()
  t.mock.timers.tick(500)
  await term.screen()
  assert.equal(term.text(), closed)
  term.input.write('/quit\r')
  await term.done
})

test('高速分块即使每包都带标点也会反复开合，断流后不补播', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  let partial = ''
  const mouths = []
  for (let i = 0; i < 60; i++) {
    if (i) t.mock.timers.tick(20)
    partial += i % 2 ? '再看下一段。' : '先看这一段，'
    term.conversation.push({ entries: [], running: true, partial })
    const lips = (await term.screen()).at(-4).split('╭╥╮')[1].trim()
    mouths.push(lips)
  }
  const trace = mouths.join('')
  assert.match(trace, /^[o▪]{5}/)
  assert.ok(trace.split(/─+/).filter(Boolean).length >= 3, trace)
  assert.ok(trace.includes('o'), trace)
  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(20)
    const lips = (await term.screen()).at(-4).split('╭╥╮')[1].trim()
    if (i >= 18) assert.equal(lips, '─')
  }
  term.input.write('/quit\r')
  await term.done
})

test('极速回答在一次绘制前结束也能看到一次开口，随后自然闭嘴', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 })
  const term = await terminal(t, [], {}, { avatarDepth: 24 })
  const reply = { id: 1, role: 'assistant', text: '这句回答来得很快。' }
  term.conversation.push({ entries: [], running: true, partial: reply.text })
  term.conversation.push({ entries: [reply], running: false })
  const rows = await term.screen()
  assert.match(rows.at(-4), /  [o▪]  /)
  assert.doesNotMatch(rows.join('\n'), /正在回答/)
  t.mock.timers.tick(200)
  assert.match((await term.screen()).at(-4), /  ─  /)
  term.input.write('/quit\r')
  await term.done
})

function faceRow(rows) {
  const faces = rows.filter(row => /（-_-）|（o_o）|\(・_・\)|\(－_－\)|\(・o・\)/.test(row))
  assert.equal(faces.length, 1)
  return rows.indexOf(faces[0])
}

test('空闲时睡着、睁眼和眨眼，窄屏隐藏尾缀，输入、思考和退出时停止动画', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const term = await terminal(t)
  async function after(ms) {
    t.mock.timers.tick(ms)
    return term.screen()
  }
  const idle = await after(1599)
  assert.equal(idle.at(-5), '（-_-）')
  for (const [ms, face] of [
    [1, '（-_-） Z'], [480, '（-_-） Zz'], [480, '（-_-） Zzz'],
    [960, '（-_-）   Zzz'], [440, '（-_-）      zz'], [400, '（-_-）          z'],
    [360, '（-_-）'], [1200, '（o_o）'], [440, '（o_o） .'], [360, '（o_o） ..'],
    [360, '（o_o） ...'], [840, '（-_-） ...'], [160, '（o_o） ...'],
    [480, '（-_-） ..'], [680, '（-_-） .'], [600, '（-_-）'],
  ]) {
    const rows = await after(ms)
    assert.equal(rows.at(-5), face)
    assert.deepEqual(rows.slice(0, -5), idle.slice(0, -5))
    assert.deepEqual(rows.slice(-4, -2), idle.slice(-4, -2))
    assert.deepEqual(term.cursor(), [22, 3])
  }
  await after(1600)
  term.output.columns = 8
  term.output.emit('resize')
  assert.equal((await term.screen()).at(-5), '（-_-）')
  term.output.columns = 80
  term.output.emit('resize')
  assert.equal((await term.screen()).at(-5), '（-_-） Z')
  term.input.write('草稿')
  await term.screen()
  const typed = term.text()
  assert.deepEqual((await after(9000)).slice(-5, -2), ['（o_o）', idle.at(-4), '> 草稿'])
  assert.equal(term.text(), typed)
  term.input.write('\x15')
  assert.deepEqual(await term.screen(), idle)
  await after(4000)
  term.conversation.push({ entries: [], running: true })
  assert.ok((await term.screen()).includes('(・_・) 正在思考.'))
  assert.equal((await after(240)).includes('（-_-）'), false)
  term.conversation.push({ entries: [] })
  term.output.rows = 3
  term.output.emit('resize')
  await term.screen()
  const tiny = term.text()
  await after(5000)
  assert.equal(term.text(), tiny)
  term.output.rows = 24
  term.output.emit('resize')
  assert.deepEqual(await term.screen(), idle)
  term.input.write('/quit\r')
  await term.done
  const closed = term.text()
  await after(5000)
  assert.equal(term.text(), closed)
})

test('提交后通知延迟，表情停在历史末尾，收到运行通知后开始思考', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const entries = [{ id: 1, role: 'user', text: '上文' }]
  const term = await terminal(t, entries)
  term.input.write('追问\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['追问'])
  t.mock.timers.tick(300)
  const pending = await term.screen()
  const previous = bubbleGap(pending, '上文')
  assert.equal(faceRow(pending), previous + 1)
  assert.equal(pending[previous + 1], '(・_・)')
  term.conversation.push({ entries: [...entries, { id: 2, role: 'user', text: '追问' }], running: true })
  const waiting = await term.screen()
  const question = bubbleGap(waiting, '追问')
  assert.ok(question > previous)
  assert.equal(faceRow(waiting), question + 1)
  assert.equal(waiting[question + 1], '(・_・) 正在思考.')
})

test('满屏历史中思考提示紧跟最新消息，翻页返回后仍高于输入区表情位置', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const entries = Array.from({ length: 30 }, (_, id) => ({ id, role: 'user', text: `记录 ${id}` }))
  const term = await terminal(t, entries, { user: 'plain' })
  term.input.write('新问题\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['新问题'])
  term.conversation.push({ entries: [...entries, { id: 30, role: 'user', text: '新问题' }], running: true })
  await term.screen()
  t.mock.timers.tick(200)
  function checkLatest(rows) {
    const face = faceRow(rows)
    assert.ok(face > 0 && face < rows.length - 5)
    assert.equal(rows[face - 1].trim(), '新问题')
    assert.equal(rows[face], '(・_・) 正在思考.')
  }
  checkLatest(await term.screen())
  term.input.write('\x1b[5~') // Page Up
  assert.ok((await term.screen()).some(row => row.trim() === '记录 0'))
  term.input.write('\x1b[6~') // Page Down
  checkLatest(await term.screen())
})

test('全屏表情从输入区随提交上移，排队时只显示一个，完成后回到输入区', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const term = await terminal(t)
  const idle = await term.screen()
  assert.equal(idle.at(-5), '（-_-）')
  assert.match(idle.at(-4), /^─+$/)
  assert.match(idle.at(-1), /^● Ready +Host \? · TUI \?$/)
  term.input.write('问题')
  assert.equal((await term.screen()).at(-5), '（o_o）')
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['问题'])
  const entries = [{ id: 1, role: 'user', text: '问题' }]
  term.conversation.push({ entries, running: true })
  await term.screen()
  t.mock.timers.tick(100)
  const moving = faceRow(await term.screen())
  t.mock.timers.tick(100)
  const waiting = await term.screen()
  const question = bubbleGap(waiting, '问题')
  assert.equal(faceRow(waiting), question + 1)
  assert.ok(moving > question + 1 && moving < idle.length - 5)
  assert.equal(waiting[question + 1], '(・_・) 正在思考.')
  term.input.write('下一问\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['问题', '下一问'])
  term.conversation.push({ entries, running: true, queued: 1, partial: '开头' })
  const queued = await term.screen()
  assert.match(queued.at(-1), /排队 1/)
  assert.equal(faceRow(queued), question + 1)
  assert.match(queued[question + 1], /^\(・o・\) 正在回答\.{1,3}$/)
  assert.equal(queued[question + 2], 'Neruko: 开头')
  const next = [...entries, { id: 2, role: 'assistant', text: '完成' }, { id: 3, role: 'user', text: '下一问' }]
  term.conversation.push({ entries: next, running: true })
  const resumed = await term.screen()
  const nextQuestion = bubbleGap(resumed, '下一问')
  assert.ok(nextQuestion > question)
  assert.equal(faceRow(resumed), nextQuestion + 1)
  assert.match(resumed[nextQuestion + 1], /^\(・_・\) 正在思考\.{1,3}$/)
  term.conversation.push({ entries: [...next, { id: 4, role: 'assistant', text: '结束' }] })
  const final = await term.screen()
  assert.equal(faceRow(final), final.length - 5)
  assert.equal(final.at(-5), '（-_-）')
})

test('全屏思考提示独占一行，每 400ms 换帧，保留草稿和光标', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const term = await terminal(t)
  term.input.write('前后\x1b[D')
  const entries = [{ id: 1, role: 'user', text: '问题' }]
  const waiting = { entries, running: true }
  term.conversation.push(waiting)
  for (const dots of ['.', '..', '...', '.']) {
    const rows = await term.screen()
    const question = bubbleGap(rows, '问题')
    assert.equal(faceRow(rows), question + 1)
    assert.equal(rows[question + 1], `(・_・) 正在思考${dots}`)
    assert.equal(rows.at(-3), '> 前后')
    assert.deepEqual(term.cursor(), [22, 5])
    const before = term.text()
    t.mock.timers.tick(399)
    await setImmediate()
    assert.equal(term.text(), before)
    t.mock.timers.tick(1)
  }
  term.conversation.push({ ...waiting, partial: '开头' })
  const streaming = await term.screen()
  assert.equal(streaming[faceRow(streaming) + 1], 'Neruko: 开头')
  for (const [view, line] of [
    [{ entries: [...entries, { id: 2, role: 'assistant', text: '完成' }] }, 'Neruko: 完成'],
    [{ entries, failed: true }, '本次回答失败。'],
  ]) {
    term.conversation.push(view)
    const rows = await term.screen()
    assert.ok(rows.includes(line))
    assert.equal(rows.at(-5), '（o_o）')
    assert.doesNotMatch(rows.join('\n'), /正在思考|正在回答/)
    assert.equal(rows.at(-3), '> 前后')
    const before = term.text()
    t.mock.timers.tick(1200)
    await setImmediate()
    assert.equal(term.text(), before)
    term.conversation.push(waiting)
    assert.ok((await term.screen()).includes('(・_・) 正在思考.'))
  }
  term.input.write('\x05\x15/quit\r')
  await term.done
  const closed = term.text()
  t.mock.timers.tick(1200)
  await setImmediate()
  assert.equal(term.text(), closed)
})

test('等待时短暂眨眼，点号节奏不变，正文出现时停止眨眼', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const term = await terminal(t)
  term.input.write('草稿')
  term.conversation.push({ entries: [], running: true })
  await term.screen()
  const check = async (ms, expected) => {
    t.mock.timers.tick(ms)
    const rows = await term.screen()
    assert.equal(rows[faceRow(rows)], expected)
    assert.equal(rows.at(-3), '> 草稿')
    assert.deepEqual(term.cursor(), [22, 7])
  }
  await check(2400, '(－_－) 正在思考.')
  await check(159, '(－_－) 正在思考.')
  await check(1, '(・_・) 正在思考.')
  await check(240, '(・_・) 正在思考..')
  await check(2800, '(－_－) 正在思考...')
  term.conversation.push({ entries: [], running: true, partial: '早上好' })
  assert.ok((await term.screen()).includes('Neruko: 早上好'))
  await check(0, '(・o・) 正在回答...')
  await check(400, '(・o・) 正在回答.')
  await check(400, '(・o・) 正在回答..')
  await check(400, '(・o・) 正在回答...')
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text: '早上好' }] })
  await check(0, '（o_o）')
  const text = term.text()
  t.mock.timers.tick(4000)
  await setImmediate()
  assert.equal(term.text(), text)
})

test('全屏流式更新保留超过 32 字的预览和草稿，完成后替换预览', async t => {
  const term = await terminal(t)
  term.input.write('下一问')
  term.conversation.push({ entries: [], running: true, partial: '开头' })
  const initial = await term.screen()
  assert.ok(initial.includes('> 下一问'))
  assert.ok(initial.some(line => line.startsWith('Neruko: 开头')))
  const partial = '开头' + '1234567890'.repeat(4) + '末尾'
  term.conversation.push({ entries: [], running: true, partial })
  const preview = await term.screen()
  assert.equal(preview.at(-3), '> 下一问')
  assert.ok(preview.slice(0, -3).some(line => line.includes(partial)))
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text: '最终回答' }] })
  const final = await term.screen()
  assert.equal(final.at(-3), '> 下一问')
  assert.ok(final.includes('Neruko: 最终回答'))
  assert.doesNotMatch(final.join('\n'), /开头|末尾/)
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['下一问'])
})

test('二十万行回答在流式预览和历史中都显示末尾，保留草稿', async t => {
  const term = await terminal(t)
  const text = 'x\n'.repeat(200_000) + 'end'
  term.input.write('下一问')
  term.conversation.push({ entries: [], running: true, partial: text })
  const preview = await term.screen()
  assert.ok(preview.some(line => line.trim() === 'end'))
  assert.equal(preview.at(-3), '> 下一问')
  // Clear the preview so a stale row cannot satisfy the history check.
  term.conversation.push({ entries: [] })
  assert.ok(!(await term.screen()).some(line => line.trim() === 'end'))
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text }] })
  const history = await term.screen()
  assert.ok(history.some(line => line.trim() === 'end'))
  assert.equal(history.at(-3), '> 下一问')
})

test('长回答生成期间立即显示帮助和命令错误，刷新后保留草稿', async t => {
  const term = await terminal(t)
  const partial = '生成中\n'.repeat(29) + '当前进度'
  term.conversation.push({ entries: [], running: true, partial })
  assert.ok((await term.screen()).some(line => line.includes('当前进度')))
  await checkCommands(term)
  term.input.write('草稿')
  assert.equal((await term.screen()).at(-3), '> 草稿')
  term.conversation.push({ entries: [], running: true, partial: partial + '更新' })
  const refreshed = await term.screen()
  assert.ok(refreshed.some(line => line.includes('当前进度更新')))
  assert.equal(refreshed.at(-3), '> 草稿')
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text: partial + '完成' }] })
  const committed = await term.screen()
  assert.equal(committed.filter(line => line.includes('未知命令')).length, 1)
  assert.equal(committed.at(-3), '> 草稿')
})

test('全屏命令帮助和错误显示在输入行上方，命令不提交到对话', async t => {
  await checkCommands(await terminal(t))
})

async function checkCommands(term) {
  term.input.write('/help\r')
  const help = await term.screen()
  assert.match(help.slice(0, -3).join(''), /\/register.*\/abort/)
  assert.equal(help.at(-3), '> ')
  term.input.write('/unknown\r')
  const error = await term.screen()
  assert.match(error.slice(0, -3).join(''), /未知命令.*\/help/)
  assert.equal(error.at(-3), '> ')
  assert.deepEqual(term.calls, [])
}

test('左侧色条只标记已发送消息，多行草稿保留 > 提示符', async t => {
  const term = await terminal(t, [{ id: 1, role: 'user', text: '早上好' }], { user: 'rail', userAlign: 'left' })
  term.input.write('一\x1b[13;2u二')
  const lines = await term.screen()
  assert.ok(lines.includes('▐ 早上好'))
  assert.deepEqual(lines.slice(-4, -2), ['> 一', '  二'])
  term.input.write('\r')
  assert.equal((await term.screen()).at(-3), '> ')
  assert.deepEqual(term.calls, ['一\n二'])
})

test('Shift+Enter 在中文光标处换行，流式刷新保留光标，Enter 只提交一次', async t => {
  const term = await terminal(t)
  assert.ok(term.text().includes('\x1b[>1u'))
  term.input.write('前后\x1b[D\x1b[13;')
  term.input.write('2u中')
  term.conversation.push({ entries: [], running: true, partial: '正在写' })
  assert.deepEqual((await term.screen()).slice(-4, -2), ['> 前', '  中后'])
  assert.deepEqual(term.cursor(), [22, 5])
  assert.deepEqual(term.calls, [])
  term.input.write('\x1b[D\x7f')
  assert.equal((await term.screen()).at(-3), '> 前中后')
  term.input.write('\x1b[13;2u\x1b[13;2u  \r')
  assert.equal((await term.screen()).at(-3), '> ')
  assert.deepEqual(term.calls, ['前\n\n  中后'])
  term.input.write('\x1b[A')
  assert.deepEqual((await term.screen()).slice(-5, -2), ['> 前', '  ', '    中后'])
  term.input.write('\x15/quit\r')
  await term.done
  assert.ok(term.text().includes('\x1b[<u\x1b[?1049l'))
})

test('Alt+Enter 可换行，矮窗口只显示光标附近的草稿', async t => {
  const term = await terminal(t)
  term.input.write('一\x1b\r二\x1b\r三')
  term.output.rows = 4
  term.output.emit('resize')
  assert.deepEqual((await term.screen()).slice(-4, -2), ['  二', '  三'])
  term.input.write('\x01')
  assert.deepEqual((await term.screen()).slice(-4, -2), ['> 一', '  二'])
  assert.deepEqual(term.cursor(), [1, 3])
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['一\n二\n三'])
})

test('流式刷新保留中文草稿中间的光标，继续输入插在原位置', async t => {
  const term = await terminal(t)
  term.input.write('前后\x1b[D')
  assert.equal((await term.screen()).at(-3), '> 前后')
  assert.deepEqual(term.cursor(), [22, 5])
  term.conversation.push({ entries: [], running: true, partial: '生成中' })
  const lines = await term.screen()
  assert.ok(lines.some(line => line.includes('生成中')))
  assert.equal(lines.at(-3), '> 前后')
  assert.deepEqual(term.cursor(), [22, 5])
  term.input.write('中\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['前中后'])
})

test('长中文草稿随光标横向移动，提交完整内容且只显示一次记录', async t => {
  const term = await terminal(t)
  const text = '开头' + '正文'.repeat(30) + '末尾'
  term.input.write(text)
  const end = await term.screen()
  assert.match(end.at(-3), /^> [正文]+末尾$/)
  assert.ok(2 + 2 * end.at(-3).slice(2).length < term.output.columns)
  assert.doesNotMatch(end.slice(0, -3).join(''), /开头|正文|末尾/)
  term.input.write('\x01') // Ctrl+A
  const start = await term.screen()
  assert.match(start.at(-3), /^> 开头[正文]+$/)
  assert.deepEqual(term.cursor(), [22, 3])
  term.input.write('\r')
  const submitted = await term.screen()
  assert.deepEqual(term.calls, [text])
  assert.equal(submitted.at(-3), '> ')
  assert.doesNotMatch(submitted.join(''), /开头|正文|末尾/)
  term.conversation.push({ entries: [{ id: 1, role: 'user', text }] })
  const history = await term.screen()
  assert.equal(history.at(-3), '> ')
  const message = history.filter(row => row.includes('正文') || row.includes('末') || row.includes('尾'))
  assert.ok(message.every(row => row.startsWith(' '.repeat(16) + '│ ') && row.endsWith(' │')))
  assert.equal(message.map(row => row.slice(18, -2).trimEnd()).join(''), text)
})

test('TUI-14 预览模式括号粘贴中的控制码不复制或清空草稿', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t, [], {}, { preview: 'test' })
  term.input.write('draft')
  await term.screen()
  drag(term, 3, 22, 6, 22)
  await term.screen()
  term.input.write('\x1b[200~\x03\x1b[99;5u\x1b[99;9u\x1b[27;5;99~\x1b[201~')
  assert.equal((await term.screen()).at(-3), '> draft')
  assert.deepEqual(copies(term), ['draf'])
})

test('TUI-14 选区先于清空和退出处理，生成中连续复制不提交、不终止，松开不重复', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'test' })
  const term = await terminal(t, [], {}, {}, undefined, { running: true, partial: '回答中' })
  term.input.write('前后\x1b[D')
  const rows = await term.screen()
  const cursor = term.cursor()
  term.input.write('\x1b[<0;3;22M\x1b[<32;6;22M\x03\x1b[<0;6;22m')
  await term.screen()
  assert.deepEqual(copies(term), ['前后'])
  drag(term, 3, 22, 6, 22)
  await term.screen()
  for (const key of ['\x03', '\x03', '\x1b[99;5u', '\x1b[99;9u', '\x1b[27;5;99~',
      '\x1b[99;9:1u\x1b[99;9:2u\x1b[99;9:3u', '\x18']) {
    const count = copies(term).length
    term.input.write(key)
    const next = await term.screen()
    assert.equal(next.at(-3), rows.at(-3))
    assert.equal(next.at(-2), rows.at(-2))
    assert.deepEqual(copies(term), Array(count + 1).fill('前后'))
    assert.deepEqual(term.cursor(), cursor)
    assert.deepEqual(term.calls, [])
  }
  term.input.write('中')
  assert.equal((await term.screen()).at(-3), '> 前中后')
  term.input.write('\x03')
  assert.equal((await term.screen()).at(-3), '> ')
  assert.equal(term.input.isRaw, true)
})

test('空输入首次 Ctrl+C 不退出，超时或继续输入会重新计数', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const term = await terminal(t)
  term.input.write('\x03')
  assert.equal(term.input.isRaw, true)
  now += 500
  term.input.write('\x1b[99;5u')
  assert.equal(term.input.isRaw, true)
  term.input.write('前后\x1b[D\x03')
  assert.equal((await term.screen()).at(-3), '> ')
  term.input.write('继续\r')
  await term.screen()
  assert.deepEqual(term.calls, ['继续'])
  term.input.write('\x03')
  now += 499
  term.input.write('\x1b[99;5u')
  assert.equal(term.input.isRaw, false)
  await term.done
})

for (const source of ['/quit', 'Ctrl+C', 'CSI u Ctrl+C', 'conversation', 'inbox', 'SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`全屏 ${source} 退出后恢复终端并移除监听`, async t => {
    const signals = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP']
    const listeners = signals.map(signal => process.listeners(signal))
    const term = await terminal(t)
    if (source.startsWith('SIG')) {
      const kill = t.mock.method(process, 'kill', () => true)
      const handler = process.listeners(source).find(fn => !listeners[signals.indexOf(source)].includes(fn))
      handler(source)
      await term.done
      if (!process.listenerCount(source)) assert.deepEqual(kill.mock.calls[0].arguments, [process.pid, source])
      assert.equal(term.text().split('\x1b[?1000l').length, 2)
      assert.equal(term.text().split('\x1b[?1049l').length, 2)
    } else if (source === '/quit') {
      term.input.write('/quit\r')
      await term.done
    } else if (source.endsWith('Ctrl+C')) {
      term.conversation.push({ entries: [], running: true, partial: '正在回答' })
      term.input.write('未发送\x1b[13;2u草稿')
      const ctrlC = source === 'Ctrl+C' ? '\x03' : '\x1b[99;5u'
      term.input.write(ctrlC)
      const lines = await term.screen()
      assert.equal(lines.at(-3), '> ')
      assert.ok(lines.includes('Neruko: 正在回答'))
      assert.doesNotMatch(lines.join(''), /未发送|草稿/)
      assert.deepEqual(term.cursor(), [22, 3])
      assert.equal(term.input.isRaw, true)
      assert.equal(term.conversation.stops, 0)
      term.input.write(ctrlC)
      assert.equal(term.input.isRaw, false)
      await term.done
    } else {
      term[source].disconnect(Error('offline'))
      await assert.rejects(term.done, /重连/)
    }
    const text = term.text()
    assert.ok(text.includes('\x1b[?25h'))
    assert.match(text, /\x1b\[\?1049h[\s\S]*\x1b\[<u\x1b\[\?1049l/)
    assert.equal(term.input.isRaw, false)
    assert.equal(term.input.isPaused(), true)
    assert.equal(term.input.listenerCount('keypress'), 0)
    assert.equal(term.input.listenerCount('end'), 0)
    assert.equal(term.output.listenerCount('resize'), 0)
    assert.deepEqual(signals.map(signal => process.listeners(signal)), listeners)
    assert.equal(term.conversation.stops, 1)
    assert.equal(term.inbox.stops, 1)
    assert.deepEqual(term.calls, [])
    term.output.emit('resize')
    term.conversation.push({ entries: [], running: true })
    term.inbox.push([{ id: 1 }])
    await setImmediate()
    assert.equal(term.text(), text)
  })
}
