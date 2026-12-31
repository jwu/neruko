import assert from 'node:assert/strict'
import test from 'node:test'
import { stripVTControlCharacters as plain } from 'node:util'
import { overlayText, textSelection } from '../src/terminal-selection.ts'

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
