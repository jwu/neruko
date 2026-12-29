import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { runTerminal } from '../src/terminal.js'

function subscription(value) {
  const { promise, resolve } = Promise.withResolvers()
  return {
    value, closed: promise, disconnect: resolve, stops: 0,
    start(fn) { this.push = fn },
    stop() { this.stops++; resolve() },
  }
}

async function terminal(t, entries = [], bubbles) {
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
  const conversation = subscription({ entries })
  const inbox = subscription([])
  const calls = []
  const done = runTerminal({
    watchConversation: async () => conversation,
    watchInbox: async () => inbox,
    async submit({ text }) { calls.push(text); return { submissionId: 'accepted' } },
    async call(method) { calls.push(method) },
  }, 'chat', [], bubbles && (() => ({ bubbles })))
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
  return { conversation, inbox, input, output, calls, done, screen, cursor, text: () => text }
}

test('全屏用户消息靠右，Neruko 靠左，缩放后草稿留在末行', async t => {
  const term = await terminal(t, [
    { id: 1, role: 'user', text: '问题' },
    { id: 2, role: 'assistant', text: '回答\n续' },
  ])
  assert.ok(term.text().includes('\x1b[?1049h'))
  assert.equal((await term.screen()).at(-1), '> ')
  term.input.write('草稿')
  for (const [columns, rows] of [[80, 24], [56, 16]]) {
    if (columns !== term.output.columns) {
      Object.assign(term.output, { columns, rows })
      term.output.emit('resize')
    }
    const lines = await term.screen()
    assert.equal(lines.at(-1), '> 草稿')
    const question = lines.indexOf(' '.repeat(columns - 4) + '问题')
    const answer = lines.indexOf('Neruko: 回答')
    assert.ok(question >= 0 && answer > question)
    assert.equal(lines[answer + 1], '续')
  }
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['草稿'])
  term.input.write('\x1b[A')
  assert.equal((await term.screen()).at(-1), '> 草稿')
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
    assert.ok(answer > user)
    assert.deepEqual(lines.slice(answer, answer + 4), [
      '┌──────────────┐', '│ Neruko: 回答 │', '│ 续           │', '└──────────────┘',
    ])
    assert.equal(lines.at(-1), '> 草稿')
  }
  term.conversation.push({ entries: [...entries, { id: 2, role: 'assistant', text: '完成' }] })
  const final = await term.screen()
  assert.ok(final.includes('│ Neruko: 完成 │'))
  assert.doesNotMatch(final.join('\n'), /回答/)
  assert.equal(final.at(-1), '> 草稿')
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
    assert.equal(lines.at(-1), '> 草稿')
  }
})

for (const role of ['user', 'neruko']) {
  test(`全屏只为 ${role} 开启气泡时另一方保持纯文本，保留用户键入的 >`, async t => {
    const term = await terminal(t, [], role === 'user' ? { user: 'rounded' } : { neruko: 'square' })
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
    assert.equal(lines.at(-1), '> ')
  })
}

test('全屏翻页查看历史再回到最新记录，输入保持不变', async t => {
  const entries = Array.from({ length: 30 }, (_, id) => ({ id, role: 'user', text: `记录 ${id}` }))
  const term = await terminal(t, entries)
  term.input.write('草稿')
  const latest = await term.screen()
  assert.ok(latest.map(row => row.trimStart()).includes('记录 29'))
  assert.ok(!latest.map(row => row.trimStart()).includes('记录 0'))
  term.input.write('\x1b[5~') // Page Up
  const older = await term.screen()
  assert.ok(older.map(row => row.trimStart()).includes('记录 0'))
  assert.ok(!older.map(row => row.trimStart()).includes('记录 29'))
  assert.equal(older.at(-1), '> 草稿')
  term.input.write('\x1b[6~') // Page Down
  assert.deepEqual(await term.screen(), latest)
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
  assert.equal(preview.at(-1), '> 下一问')
  assert.ok(preview.slice(0, -1).some(line => line.includes(partial)))
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text: '最终回答' }] })
  const final = await term.screen()
  assert.equal(final.at(-1), '> 下一问')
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
  assert.equal(preview.at(-1), '> 下一问')
  // Clear the preview so a stale row cannot satisfy the history check.
  term.conversation.push({ entries: [] })
  assert.ok(!(await term.screen()).some(line => line.trim() === 'end'))
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text }] })
  const history = await term.screen()
  assert.ok(history.some(line => line.trim() === 'end'))
  assert.equal(history.at(-1), '> 下一问')
})

test('长回答生成期间立即显示帮助和命令错误，刷新后保留草稿', async t => {
  const term = await terminal(t)
  const partial = '生成中\n'.repeat(29) + '当前进度'
  term.conversation.push({ entries: [], running: true, partial })
  assert.ok((await term.screen()).some(line => line.includes('当前进度')))
  await checkCommands(term)
  term.input.write('草稿')
  assert.equal((await term.screen()).at(-1), '> 草稿')
  term.conversation.push({ entries: [], running: true, partial: partial + '更新' })
  const refreshed = await term.screen()
  assert.ok(refreshed.some(line => line.includes('当前进度更新')))
  assert.equal(refreshed.at(-1), '> 草稿')
  term.conversation.push({ entries: [{ id: 1, role: 'assistant', text: partial + '完成' }] })
  const committed = await term.screen()
  assert.equal(committed.filter(line => line.includes('未知命令')).length, 1)
  assert.equal(committed.at(-1), '> 草稿')
})

test('全屏命令帮助和错误显示在输入行上方，命令不提交到对话', async t => {
  await checkCommands(await terminal(t))
})

async function checkCommands(term) {
  term.input.write('/help\r')
  const help = await term.screen()
  assert.match(help.slice(0, -1).join(''), /\/register.*\/abort/)
  assert.equal(help.at(-1), '> ')
  term.input.write('/unknown\r')
  const error = await term.screen()
  assert.match(error.slice(0, -1).join(''), /未知命令.*\/help/)
  assert.equal(error.at(-1), '> ')
  assert.deepEqual(term.calls, [])
}

test('左侧色条只标记已发送消息，多行草稿保留 > 提示符', async t => {
  const term = await terminal(t, [{ id: 1, role: 'user', text: '早上好' }], { user: 'rail', userAlign: 'left' })
  term.input.write('一\x1b[13;2u二')
  const lines = await term.screen()
  assert.ok(lines.includes('▐ 早上好'))
  assert.deepEqual(lines.slice(-2), ['> 一', '  二'])
  term.input.write('\r')
  assert.equal((await term.screen()).at(-1), '> ')
  assert.deepEqual(term.calls, ['一\n二'])
})

test('Shift+Enter 在中文光标处换行，流式刷新保留光标，Enter 只提交一次', async t => {
  const term = await terminal(t)
  assert.ok(term.text().includes('\x1b[>1u'))
  term.input.write('前后\x1b[D\x1b[13;')
  term.input.write('2u中')
  term.conversation.push({ entries: [], running: true, partial: '正在写' })
  assert.deepEqual((await term.screen()).slice(-2), ['> 前', '  中后'])
  assert.deepEqual(term.cursor(), [24, 5])
  assert.deepEqual(term.calls, [])
  term.input.write('\x1b[D\x7f')
  assert.equal((await term.screen()).at(-1), '> 前中后')
  term.input.write('\x1b[13;2u\x1b[13;2u  \r')
  assert.equal((await term.screen()).at(-1), '> ')
  assert.deepEqual(term.calls, ['前\n\n  中后'])
  term.input.write('\x1b[A')
  assert.deepEqual((await term.screen()).slice(-3), ['> 前', '  ', '    中后'])
  term.input.write('\x15/quit\r')
  await term.done
  assert.ok(term.text().includes('\x1b[<u\x1b[?1049l'))
})

test('Alt+Enter 可换行，矮窗口只显示光标附近的草稿', async t => {
  const term = await terminal(t)
  term.input.write('一\x1b\r二\x1b\r三')
  term.output.rows = 4
  term.output.emit('resize')
  assert.deepEqual((await term.screen()).slice(-2), ['  二', '  三'])
  term.input.write('\x01')
  assert.deepEqual((await term.screen()).slice(-2), ['> 一', '  二'])
  assert.deepEqual(term.cursor(), [3, 3])
  term.input.write('\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['一\n二\n三'])
})

test('流式刷新保留中文草稿中间的光标，继续输入插在原位置', async t => {
  const term = await terminal(t)
  term.input.write('前后\x1b[D')
  assert.equal((await term.screen()).at(-1), '> 前后')
  assert.deepEqual(term.cursor(), [24, 5])
  term.conversation.push({ entries: [], running: true, partial: '生成中' })
  const lines = await term.screen()
  assert.ok(lines.some(line => line.includes('生成中')))
  assert.equal(lines.at(-1), '> 前后')
  assert.deepEqual(term.cursor(), [24, 5])
  term.input.write('中\r')
  await setImmediate()
  assert.deepEqual(term.calls, ['前中后'])
})

test('长中文草稿随光标横向移动，提交完整内容且只显示一次记录', async t => {
  const term = await terminal(t)
  const text = '开头' + '正文'.repeat(30) + '末尾'
  term.input.write(text)
  const end = await term.screen()
  assert.match(end.at(-1), /^> [正文]+末尾$/)
  assert.ok(2 + 2 * end.at(-1).slice(2).length < term.output.columns)
  assert.doesNotMatch(end.slice(0, -1).join(''), /开头|正文|末尾/)
  term.input.write('\x01') // Ctrl+A
  const start = await term.screen()
  assert.match(start.at(-1), /^> 开头[正文]+$/)
  assert.deepEqual(term.cursor(), [24, 3])
  term.input.write('\r')
  const submitted = await term.screen()
  assert.deepEqual(term.calls, [text])
  assert.equal(submitted.at(-1), '> ')
  assert.doesNotMatch(submitted.join(''), /开头|正文|末尾/)
  term.conversation.push({ entries: [{ id: 1, role: 'user', text }] })
  const history = await term.screen()
  assert.equal(history.at(-1), '> ')
  const message = history.filter(row => row.includes('正文') || row.includes('末') || row.includes('尾'))
  assert.ok(message.every(row => row.startsWith(' '.repeat(16))))
  assert.equal(message.map(row => row.slice(16)).join(''), text)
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
  assert.equal((await term.screen()).at(-1), '> ')
  term.input.write('继续\r')
  await term.screen()
  assert.deepEqual(term.calls, ['继续'])
  term.input.write('\x03')
  now += 499
  term.input.write('\x1b[99;5u')
  assert.equal(term.input.isRaw, false)
  await term.done
})

for (const source of ['/quit', 'Ctrl+C', 'CSI u Ctrl+C', 'conversation', 'inbox']) {
  test(`全屏 ${source} 退出后恢复终端并移除监听`, async t => {
    const exitListeners = process.listenerCount('exit')
    const term = await terminal(t)
    if (source === '/quit') {
      term.input.write('/quit\r')
      await term.done
    } else if (source.endsWith('Ctrl+C')) {
      term.conversation.push({ entries: [], running: true, partial: '正在回答' })
      term.input.write('未发送\x1b[13;2u草稿')
      const ctrlC = source === 'Ctrl+C' ? '\x03' : '\x1b[99;5u'
      term.input.write(ctrlC)
      const lines = await term.screen()
      assert.equal(lines.at(-1), '> ')
      assert.ok(lines.includes('Neruko: 正在回答'))
      assert.doesNotMatch(lines.join(''), /未发送|草稿/)
      assert.deepEqual(term.cursor(), [24, 3])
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
    assert.match(text, /\x1b\[\?1049h[\s\S]*\x1b\[<u\x1b\[\?1049l/)
    assert.equal(term.input.isRaw, false)
    assert.equal(term.input.isPaused(), true)
    assert.equal(term.input.listenerCount('keypress'), 0)
    assert.equal(term.input.listenerCount('end'), 0)
    assert.equal(term.output.listenerCount('resize'), 0)
    assert.equal(process.listenerCount('exit'), exitListeners)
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
