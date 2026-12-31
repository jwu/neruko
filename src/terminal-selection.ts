import width from 'string-width'
import { stripVTControlCharacters } from 'node:util'

// Cell coordinates are zero-based. Only the renderer knows which cells are content.
export type ContentRow = { area: 'chat' | 'draft'; left: number; text: string; continuation?: boolean }
type Point = { x: number; y: number }
type Span = { y: number; from: number; to: number }
type Rows = (ContentRow | undefined)[]
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Snap either half of a wide glyph to the whole grapheme, including combining marks.
function offset(text: string, column: number, inclusive: boolean) {
  if (column < 0) return 0
  let x = 0
  for (const { segment, index } of graphemes.segment(text)) {
    x += width(segment)
    if (x > column) return index + (inclusive ? segment.length : 0)
  }
  return text.length
}

// Insert reverse video without counting SGR bytes as characters or resetting the syntax colors.
function highlight(line: string, start: number, end: number) {
  let chars = 0, bytes = 0
  for (const match of line.matchAll(/\x1b\[[\d;]*m/g)) {
    const at = match.index - bytes
    if (at >= end) break
    if (at <= start) chars += match[0].length
    bytes += match[0].length
  }
  return line.slice(0, start + chars) + '\x1b[7m' + line.slice(start + chars, end + bytes) + '\x1b[27m' + line.slice(end + bytes)
}

export function textSelection() {
  let rows: Rows = []
  let anchor: Point | undefined
  let dragging = false, text = ''
  const spans: Span[] = []

  function clear() {
    anchor = undefined
    dragging = false
    spans.length = 0
    text = ''
  }

  function focus(point: Point) {
    if (!anchor) return
    const area = rows[anchor.y]?.area
    const [a, b] = anchor.y < point.y || (anchor.y === point.y && anchor.x <= point.x)
      ? [anchor, point] : [point, anchor]
    spans.length = 0
    text = ''
    if (a.y === b.y && a.x === b.x) return
    let started = false
    for (let y = Math.max(0, a.y); y <= Math.min(rows.length - 1, b.y); y++) {
      const row = rows[y]
      if (!row || row.area !== area) continue
      const from = y === a.y ? offset(row.text, a.x - row.left, false) : 0
      const to = y === b.y ? offset(row.text, b.x - row.left, true) : row.text.length
      if (started && !row.continuation) text += '\n'
      text += row.text.slice(from, to)
      spans.push({ y, from, to })
      started = true
    }
    if (!spans.some(s => s.to > s.from)) text = ''
  }

  return {
    clear,
    get active() { return dragging || !!text },
    get text() { return text },
    pointer(type: string, x: number, y: number) {
      if (type === 'press') {
        clear()
        if (!rows[y]) return false
        anchor = { x, y }
        dragging = true
      } else if (dragging && (type === 'drag' || type === 'release')) {
        focus({ x, y })
        if (type === 'release') dragging = false
      } else return false
      return true
    },
    paint(lines: string[], next: Rows) {
      // Never copy replacement content that arrived under an existing selection.
      if (anchor) {
        for (const { y } of [anchor, ...spans]) {
          const row = next[y], old = rows[y]
          if (!row || row.area !== old?.area || row.text !== old.text || row.left !== old.left) {
            clear()
            break
          }
        }
      }
      rows = next
      for (const { y, from, to } of spans) {
        if (from === to) continue
        const line = lines[y], row = rows[y]!
        const left = offset(stripVTControlCharacters(line), row.left, false)
        lines[y] = highlight(line, left + from, left + to)
      }
    },
  }
}
