import assert from 'node:assert/strict'
import test from 'node:test'
import { stripVTControlCharacters as plain } from 'node:util'
import { overlayText, textSelection } from '../src/terminal-selection.ts'

test('TUI-22 布局空行可起拖，按阅读顺序只取两个端点之间的可见字素', () => {
  const rows = [
    [{ left: 0, text: '上' }], [], [{ left: 3, text: '甲乙尾' }], [],
    [{ left: 2, text: '  a  ' }], [{ left: 2, text: '' }], [{ left: 2, text: '  b' }],
    [{ left: 2, text: '续', continuation: true }], [], [{ left: 0, text: '下' }],
  ]
  const lines = rows.map(parts => parts.map(p => ' '.repeat(p.left) + p.text).join(''))
  for (const [x, y, endX, endY, expected] of [
    [30, 1, 5, 2, '甲乙'], [8, 2, 30, 2, '尾'], [0, 2, 4, 2, '甲'],
    [21, 1, 0, 3, '甲乙尾'], [9, 2, 1, 4, ''], [0, 3, 3, 4, ''],
    [15, 3, 0, 8, '  a  \n\n  b续'], [7, 2, 4, 4, '尾\n  a'],
  ] as const) {
    for (const [a, b, c, d] of [[x, y, endX, endY], [endX, endY, x, y]] as const) {
      const selection = textSelection()
      selection.paint([...lines], rows)
      assert.ok(selection.pointer('press', a, b))
      selection.pointer('drag', c, d)
      const frame = [...lines]
      selection.paint(frame, rows)
      assert.equal(selection.text, expected)
      assert.equal(frame.flatMap(line => [...line.matchAll(/\x1b\[7m(.*?)\x1b\[27m/g)].map(m => m[1])).join(''),
        expected.replaceAll('\n', ''))
      selection.pointer('release', c, d)
      assert.equal(selection.text, expected)
    }
  }
})

test('TUI-22 空白起点保留原坐标，反转方向或仅收到释放时重新截取，层外不可起拖', () => {
  const selection = textSelection()
  const rows = [[{ left: 0, text: '甲乙' }], [], [{ left: 0, text: '丙丁' }], undefined]
  selection.paint(['甲乙', '', '丙丁', ''], rows)
  assert.equal(selection.pointer('press', 3, 3), false)
  selection.pointer('press', 3, 1)
  selection.pointer('drag', 2, 0)
  assert.equal(selection.text, '乙')
  selection.pointer('drag', 5, 1)
  assert.equal(selection.text, '')
  selection.pointer('release', 1, 2)
  assert.equal(selection.text, '丙')
  selection.pointer('press', 3, 1)
  selection.paint(['甲乙', '', '新丁', ''], [rows[0], [], [{ left: 0, text: '新丁' }]])
  selection.pointer('release', 1, 2)
  assert.equal(selection.text, '')
})

test('TUI-10 首行临时反馈遮住半个汉字也不复制残字，反显按绘制顺序定位', () => {
  const selection = textSelection()
  const prefix = 'A甲乙丙丁戊己庚B\x1b[3G\x1b[7m'
  const line = prefix + ' Copy! \x1b[27m'
  const parts = overlayText([{ left: 0, text: 'A甲乙丙丁戊己庚B' }], 2, ' Copy! ', prefix.length)
  const frame = [line]
  selection.paint(frame, [parts])
  selection.pointer('press', 15, 0)
  selection.pointer('drag', 0, 0)
  selection.paint(frame, [parts])
  assert.equal(selection.text, 'A Copy! 戊己庚B')
  assert.equal(plain(frame[0]!), plain(line))
  assert.match(frame[0]!, /\x1b\[7mA\x1b\[27m甲乙丙丁\x1b\[7m戊己庚B\x1b\[27m/)
  assert.match(frame[0]!, /\x1b\[27mCopy!\x1b\[7m/)
})

test('TUI-11 首行反馈不能掩盖已选文字变更或宽字符导致的错位', () => {
  for (const next of ['x新文', '甲abc']) {
    const selection = textSelection()
    const draw = (text: string) => {
      const row = [{ left: 0, text }]
      const prefix = text + '\x1b[32G\x1b[7m'
      selection.paint([prefix + ' Copied! \x1b[27m'], [overlayText(row, 31, ' Copied! ', prefix.length)], undefined, row)
    }
    draw('xabc')
    selection.pointer('press', 1, 0)
    selection.pointer('release', 3, 0)
    assert.equal(selection.text, 'abc')
    draw(next)
    assert.equal(selection.text, '')
  }
})

test('TUI-11 只收到按下与释放时，跨过的中间行已刷新或弹窗换页都取消', () => {
  const selection = textSelection()
  const paint = (middle: string, page: number) => {
    const lines = ['第一行', middle, '末行']
    selection.paint(lines, lines.map(text => [{ left: 0, text }]), page)
  }
  for (const [middle, page] of [['新内容', 1], ['原内容', 2]] as const) {
    paint('原内容', 1)
    selection.pointer('press', 0, 0)
    paint(middle, page)
    selection.pointer('release', 3, 2)
    assert.equal(selection.text, '')
    assert.equal(selection.active, false)
  }
})
