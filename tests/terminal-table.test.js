import test from 'node:test'
import assert from 'node:assert/strict'
import width from 'string-width'
import { tableAt } from '../src/terminal-table.js'

const sample = [
  '| 功能 | Pi | Neruko |',
  '|---|:---:|:---:|',
  '| 代码语法高亮 | ✅ | 待确认 |',
  '| 表格自动排版 | ✅ | 待确认 |',
]

test('Markdown tables use terminal cells and stop before the next paragraph', () => {
  for (const columns of [80, 40, 28]) {
    assert.deepEqual(tableAt(['前文', ...sample, '后文'], 1, columns), {
      end: 5,
      rows: [
        '功能         │ Pi │ Neruko',
        '─────────────┼────┼───────',
        '代码语法高亮 │ ✅ │ 待确认',
        '表格自动排版 │ ✅ │ 待确认',
      ],
    })
  }
})

test('alignment works without outer pipes and escaped pipes stay in the cell', () => {
  const { rows } = tableAt(['A | B | C', ':--- | :---: | ---:', 'a\\|b | 中中中 | 123', '| | | z |'], 0, 40)
  assert.equal(rows[0], 'A   │   B    │   C')
  assert.equal(rows[2], 'a|b │ 中中中 │ 123')
  assert.equal(rows[3], '    │        │   z')
})

test('narrow tables wrap whole graphemes without losing either column', () => {
  const lines = ['A | B', '--- | ---', '👩🏽‍💻é中文 | 🇨🇳✅']
  const { rows } = tableAt(lines, 0, 7)
  assert.deepEqual(rows.slice(2), ['👩🏽‍💻 │ 🇨🇳', 'é  │ ✅', '中 │   ', '文 │   '])
  assert.ok(rows.every(row => width(row) === 7))
  assert.equal(tableAt(lines, 0, 6), undefined)
})

test('oversized lines and graphemes wider than their column fall back intact', () => {
  for (const line of ['✅🏽 | ok', 'x'.repeat(10000) + ' | ok']) {
    assert.equal(tableAt([line, '--- | ---'], 0, 7), undefined)
    assert.equal(tableAt(['A | B', '--- | ---', line], 0, 7).end, 2)
  }
})

test('partial syntax and mismatched rows remain available for plain text wrapping', () => {
  for (const lines of [['A | B'], ['A | B', '---'], ['A | B', '--- | x'], ['ordinary', '---']]) {
    assert.equal(tableAt(lines, 0, 40), undefined)
  }
  for (const suffix of ['| 正在生成 |', '| 多 | 出 | 一 | 列 |', '', '结束']) {
    assert.equal(tableAt([...sample, suffix], 0, 40).end, sample.length)
  }
})
