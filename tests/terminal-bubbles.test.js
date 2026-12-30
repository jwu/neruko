import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { stripVTControlCharacters as plain } from 'node:util'
import width from 'string-width'
import { chatScreen } from '../src/terminal-screen.js'
import { terminalTheme } from '../src/terminal-settings.js'

function screen(t, entries, settings) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-bubbles-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (settings) writeFileSync(join(dir, 'terminal.json'), JSON.stringify(settings))
  const env = process.env
  process.env = { ...env, TERM: 'xterm-256color', NO_COLOR: '' }
  t.after(() => { process.env = env })
  const rows = []
  let cursor
  const output = Object.assign(new EventEmitter(), {
    columns: 80, rows: 24, getColorDepth: () => 24,
    write(frame) {
      // Apply only replaced rows, retaining SGR for background checks.
      for (const [, row, line] of frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)) {
        rows[row - 1] = line
      }
      cursor = frame.match(/\x1b\[(\d+);(\d+)H$/)?.slice(1).map(Number)
    },
  })
  t.mock.getter(process, 'stdout', () => output)
  const theme = terminalTheme(dir)
  const rl = Object.assign(new EventEmitter(), { input: new EventEmitter(), line: '提醒我', cursor: 2, terminal: true })
  t.after(() => rl.emit('close'))
  const conversation = { value: { entries }, start(fn) { this.push = fn } }
  chatScreen(rl, conversation, { value: [], start() {} }, theme.paint, () => '开屏', theme)
  return {
    rows, paint: theme.paint,
    async draw(columns, view) {
      if (view) conversation.push(view)
      if (columns !== output.columns) {
        output.columns = columns
        output.emit('resize')
      }
      await setImmediate()
      const lines = rows.map(plain)
      for (const line of lines) assert.ok(width(line) <= columns, line)
      assert.match(lines.at(-3), /[▀▄]/)
      assert.match(lines.at(-2), /^───/)
      assert.equal(lines.at(-1), '> 提醒我')
      assert.deepEqual(cursor, [24, 7])
      return lines
    },
  }
}

const first = { id: 1, role: 'assistant', text: '在吗' }
const greeting = { id: 2, role: 'user', text: '你好呀' }
const table = { id: 3, role: 'assistant', text: '## 状态\n| 项目 | 结果 |\n| --- | --- |\n| 气泡 | 完成 |' }
const answer = ['Neruko: ## 状态', '项目 │ 结果', '─────┼─────', '气泡 │ 完成']
const bubble = ['╭────────╮', '│ 你好呀 │', '╰────────╯'].map(line => ' '.repeat(70) + line)

test('默认短句靠右，圆角框与前后无框回答各隔一行', async t => {
  const term = screen(t, [first, greeting, table])
  const lines = await term.draw(80)
  assert.deepEqual(lines.slice(1, 11), ['Neruko: 在吗', '', ...bubble, '', ...answer])
  const body = term.paint('userBackground', term.paint('userText', ' 你好呀 '))
  assert.match(body, /^\x1b\[48;.* 你好呀 \x1b\[39m\x1b\[49m$/)
  assert.ok(term.rows[4].includes(body))
  assert.doesNotMatch(term.rows.slice(7, 11).join(''), /\x1b\[4[0-8][;m]/)
})

test('连续两个用户气泡共用一行留白', async t => {
  const term = screen(t, [first, greeting, { ...greeting, id: 3, text: '再问下' }, { ...table, id: 4 }])
  const lines = await term.draw(80)
  assert.deepEqual(lines.slice(1, 12), [
    'Neruko: 在吗', '', ...bubble, '', ...bubble.map(line => line.replace('你好呀', '再问下')), '', answer[0],
  ])
})

test('长气泡随窗口重排，流式回答和历史回放保留换行、完整字素和上下留白', async t => {
  const paragraph = '中文bubble🫧👩🏽‍💻'.repeat(9)
  const entries = [first, { ...greeting, text: `${paragraph}\n手动换行` }]
  const term = screen(t, entries)
  const live = { entries, running: true, partial: table.text }
  const committed = { entries: [...entries, table] }
  const start = await term.draw(80, { ...live, partial: '## 状' })
  assert.ok(start.includes('Neruko: ## 状'))
  for (const [columns, view] of [[80, live], [40, live], [40, committed], [80, { ...committed, epoch: 2 }]]) {
    const lines = await term.draw(columns, view)
    assert.deepEqual(lines.slice(1, 3), ['Neruko: 在吗', ''])
    const end = lines.findIndex(line => line.includes('╰'))
    const box = lines.slice(3, end + 1)
    assert.match(box[0], /^ +╭─+╮$/)
    assert.ok(width(box[0].trimStart()) <= columns * 0.8)
    assert.match(box.at(-1), /^ +╰─+╯$/)
    for (const line of box) {
      assert.equal(width(line), columns)
      assert.equal(line.search(/\S/), box[0].search(/\S/))
    }
    const body = box.slice(1, -1).map(line => line.match(/^ +│ (.*) │$/)[1].trimEnd())
    assert.equal(body.pop(), '手动换行')
    assert.equal(body.length, columns === 80 ? 3 : 5)
    assert.equal(body.join(''), paragraph)
    for (const row of body) assert.doesNotMatch(row.replaceAll('👩🏽‍💻', ''), /[👩🏽‍💻]/u)
    assert.deepEqual(lines.slice(end + 1, end + 6), ['', ...answer])
    assert.ok(lines.slice(end + 6, -5).every(line => line === ''))
  }
})

test('40 列刚好出现滚动条时重复刷新不改变气泡宽度', async t => {
  const entries = [{ ...greeting, text: '中'.repeat(197) }]
  const term = screen(t, entries)
  const narrow = (await term.draw(40)).slice(0, -5)
  assert.ok(narrow.some(line => line.includes('┃')))
  for (let i = 0; i < 3; i++) assert.deepEqual((await term.draw(40, { entries })).slice(0, -5), narrow)
  await term.draw(80)
  assert.deepEqual((await term.draw(40)).slice(0, -5), narrow)
})

test('显式左对齐无框用户消息和自定义助理标题仍生效', async t => {
  const term = screen(t, [greeting, table], { bubbles: { user: 'plain', userAlign: 'left', heading: '助手:' } })
  const lines = await term.draw(80)
  assert.deepEqual(lines.slice(1, -5).filter(Boolean), ['你好呀', '助手: ## 状态', ...answer.slice(1)])
})
