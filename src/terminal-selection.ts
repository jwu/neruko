import width from 'string-width'
import { stripVTControlCharacters as plain } from 'node:util'

export { plain }

// The renderer supplies only visible text, in screen order. A fragment may
// belong to an overlay appended after a CSI G, with its own column origin.
export type Fragment = {
  left: number
  text: string
  continuation?: boolean
  base?: number
  origin?: number
  flash?: boolean
}
// [] is a layout gap in the current layer. An absent row cannot start a gesture.
type Rows = (Fragment[] | undefined)[]
type Point = { x: number; y: number }
type Span = { y: number; part: Fragment; from: number; to: number }
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function offset(text: string, column: number, inclusive: boolean) {
  if (column < 0) return 0
  let x = 0
  for (const { segment, index } of graphemes.segment(text)) {
    x += width(segment)
    if (x > column) return index + (inclusive ? segment.length : 0)
  }
  return text.length
}

// Discard a whole wide glyph if either of its cells is overpainted.
export function overlayText(row: Fragment[] = [], left: number, label: string, base: number) {
  const end = left + width(label)
  const result: Fragment[] = []
  for (const part of row) {
    const cut = offset(part.text, left - part.left, false)
    if (cut) result.push({ ...part, text: part.text.slice(0, cut) })
  }
  const text = label.trim()
  result.push({ left: left + width(label) - width(label.trimStart()), text, base, origin: left, flash: true })
  for (const part of row) {
    const index = offset(part.text, end - part.left - 1, true)
    if (index < part.text.length) result.push({ ...part, left: part.left + width(part.text.slice(0, index)), text: part.text.slice(index) })
  }
  return result
}

function highlight(line: string, { part, from, to }: Span) {
  const base = part.base ?? 0
  const segment = line.slice(base)
  const index = offset(plain(segment), part.left - (part.origin ?? 0), false)
  const start = index + from, end = index + to
  let chars = 0, bytes = 0
  for (const match of segment.matchAll(/\x1b\[[\d;]*m/g)) {
    const at = match.index - bytes
    if (at >= end) break
    if (at <= start) chars += match[0].length
    bytes += match[0].length
  }
  const a = base + start + chars, b = base + end + bytes
  const [on, off] = part.flash ? ['\x1b[27m', '\x1b[7m'] : ['\x1b[7m', '\x1b[27m']
  return line.slice(0, a) + on + line.slice(a, b) + off + line.slice(b)
}

function range(rows: Rows, anchor: Point, point: Point) {
  // Keep the original cells so reversing direction also reverses which edge
  // clips the range. Blank cells intersect no fragment, even across rows.
  const [a, b] = anchor.y < point.y || (anchor.y === point.y && anchor.x <= point.x)
    ? [anchor, point] : [point, anchor]
  const spans: Span[] = []
  let text = '', pending = 0
  if (a.y === b.y && a.x === b.x) return { spans, text }
  for (let y = Math.max(0, a.y); y <= Math.min(rows.length - 1, b.y); y++) {
    let started = false
    for (const part of rows[y] ?? []) {
      const from = y === a.y ? offset(part.text, a.x - part.left, false) : 0
      const to = y === b.y ? offset(part.text, b.x - part.left, true) : part.text.length
      if (from === to) {
        if (!part.text && text) pending++
        continue
      }
      if (started) text += ' '
      else if (text && !part.continuation) text += '\n'.repeat(1 + pending)
      pending = 0
      text += part.text.slice(from, to)
      spans.push({ y, part, from, to })
      started = true
    }
  }
  return { spans, text }
}

// The same UTF-16 offsets can move to different cells after a stream update.
// Resolve the original columns again, including when a flash splits the row.
function locate(span: Span, parts?: Fragment[]) {
  const { part, from, to } = span
  const left = part.left + width(part.text.slice(0, from))
  const value = part.text.slice(from, to)
  for (const current of parts ?? []) {
    if (current.left > left || !!current.flash !== !!part.flash) continue
    const start = offset(current.text, left - current.left, false)
    if (current.left + width(current.text.slice(0, start)) !== left) continue
    const end = offset(current.text, left - current.left + width(value) - 1, true)
    if (current.text.slice(start, end) === value) return { y: span.y, part: current, from: start, to: end }
  }
}

export function textSelection() {
  let rows: Rows = [], snapshot: Rows = []
  let anchor: Point | undefined, focus: Point | undefined
  let dragging = false, text = '', layer: unknown
  let spans: Span[] = []

  function clear() {
    anchor = focus = undefined
    dragging = false
    spans = []
    snapshot = []
    text = ''
  }

  function select(point: Point) {
    if (!anchor) return
    focus = point
    const next = range(rows, anchor, point)
    // A stream may append beyond the selected prefix. Reject replacements
    // and reflows within the gesture, including rows crossed only on release.
    const old = range(snapshot, anchor, point)
    if (old.text !== next.text || old.spans.length !== next.spans.length ||
        old.spans.some(({ y, part, from }, i) => {
          const fresh = next.spans[i]!
          return y !== fresh.y || part.left !== fresh.part.left || from !== fresh.from
        })) return clear()
    text = next.text.trim() ? next.text : ''
    spans = text ? next.spans : []
  }

  return {
    clear,
    get active() { return dragging || !!text },
    get dragging() { return dragging },
    get text() { return text },
    get layer() { return layer },
    pointer(type: string, x: number, y: number) {
      if (type === 'press') {
        clear()
        if (!rows[y]) return false
        snapshot = rows
        anchor = { x, y }
        dragging = true
      } else if (dragging && (type === 'drag' || type === 'release')) {
        select({ x, y })
        if (type === 'release') dragging = false
      } else return false
      return true
    },
    paint(lines: string[], next: Rows, currentLayer?: unknown, firstRow?: Fragment[]) {
      if (currentLayer !== layer) clear()
      layer = currentLayer
      rows = next
      let visible = spans
      if (focus && dragging) {
        select(focus)
        visible = spans
      }
      else if (focus) {
        // The feedback flash can appear over the completed
        // selection. Preserve the captured text for explicit repeat copies.
        const stable: Span[] = []
        for (const span of spans) {
          const current = locate(span, next[span.y])
          if (current) stable.push(current)
          else if (span.y !== 0 || !next[0]?.some(item => item.flash) || !locate(span, firstRow)) {
            stable.length = 0
            clear()
            break
          }
        }
        visible = stable
      }
      // Overlays occur last in the output, even for a left-aligned flash.
      // Paint them before adding SGR to the underlying row.
      const order = visible.toSorted((a, b) => (b.part.base ?? 0) - (a.part.base ?? 0) || b.part.left - a.part.left)
      for (const span of order) lines[span.y] = highlight(lines[span.y]!, span)
    },
  }
}
