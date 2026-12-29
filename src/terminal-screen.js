import width from 'string-width'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const clean = text => text.replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')

function wrap(text, columns) {
  const lines = []
  for (const paragraph of clean(text).split('\n')) {
    if (width(paragraph) <= columns) {
      lines.push(paragraph)
      continue
    }
    let row = '', size = 0
    for (const { segment } of graphemes.segment(paragraph)) {
      const cells = width(segment)
      if (size + cells > columns) {
        lines.push(row)
        row = ''
        size = 0
      }
      row += segment
      size += cells
    }
    lines.push(row)
  }
  return lines
}

const corners = { rounded: '╭╮╰╯', square: '┌┐└┘' }

// Measure the plain text before applying any theme colors.
export function message(role, text, columns, paint, bubbles) {
  const user = role === 'user'
  const side = user ? 'user' : 'neruko'
  const style = columns >= 14 ? bubbles[side] : 'plain'
  const border = corners[style]
  const alignRight = user && bubbles.userAlign !== 'left'
  const rail = user ? (bubbles.userRail ?? '▐') : '▌'
  const left = !alignRight && style === 'rail' ? paint(side, rail) + ' ' : ''
  const right = alignRight && style === 'rail' ? ' ' + paint(side, rail)
    : user && style === 'powerline' ? ' ' + paint(side, '\uE0B2') : ''
  const label = bubbles.heading ?? (style === 'powerline' ? 'Neruko \uE0B0' : 'Neruko:')
  const title = !user && border && bubbles.namePosition === 'border' ? '─ Neruko ' : ''
  const frame = border ? 4 : width(left + right)
  const limit = columns - (columns >= 40 ? Math.floor(columns / 5) : 0)
  const above = !user && bubbles.namePosition === 'above'
  const inline = !user && !title && !above
  const rows = wrap((inline ? label + ' ' : '') + text.trimEnd(), Math.max(2, limit - frame))
  const heading = above ? wrap(bubbles.heading ?? 'Neruko', limit).map(row => paint(side, row)) : []
  // Leave at least one horizontal stroke between the title and the corner.
  const size = rows.reduce((n, row) => Math.max(n, width(row)), Math.max(0, title.length - 1))
  const pad = alignRight ? ' '.repeat(Math.max(0, columns - size - frame)) : ''
  if (inline && rows[0].startsWith(label)) {
    rows[0] = paint(side, label) + rows[0].slice(label.length)
  }
  if (!border) {
    const body = rows.map(row => pad + left + row + (right ? ' '.repeat(size - width(row)) + right : ''))
    return above ? heading.concat(body) : body
  }

  const [tl, tr, bl, br] = border
  const rule = '─'.repeat(size + 2)
  const edge = paint(side, '│')
  const lines = [...heading, pad + paint(side, tl + title + rule.slice(title.length) + tr)]
  for (const row of rows) {
    lines.push(pad + edge + ' ' + row + ' '.repeat(size - width(row) + 1) + edge)
  }
  lines.push(pad + paint(side, bl + rule + br))
  return lines
}

// Keep readline history single-line. A literal LF can reorder entries in Node's
// multiline history. Vertical tab is one editable character and never rendered.
export const draftBreak = '\v'

function draftRow(text, offset, columns, prefix) {
  const room = columns - width(prefix)
  let before = '', after = ''
  const left = clean(text.slice(0, offset))
  const right = clean(text.slice(offset))
  if (width(left) < room) before = left
  else {
    let used = 0
    for (const { segment } of Array.from(graphemes.segment(left)).reverse()) {
      used += width(segment)
      if (used >= room) break
      before = segment + before
    }
  }
  const cursor = width(prefix) + width(before)
  let used = cursor
  for (const { segment } of graphemes.segment(right)) {
    used += width(segment)
    if (used > columns) break
    after += segment
  }
  return { line: prefix + before + after, cursor }
}

function draft(rl, columns, height, paint) {
  const rows = rl.line.split(draftBreak)
  const before = rl.line.slice(0, rl.cursor)
  const active = before.split(draftBreak).length - 1
  const offset = before.length - before.lastIndexOf(draftBreak) - 1
  const capacity = Math.max(1, Math.floor(height / 2))
  const start = Math.max(0, Math.min(active, rows.length - capacity))
  const lines = []
  let cursor
  for (let i = start; i < Math.min(rows.length, start + capacity); i++) {
    const prefix = columns <= 2 ? '' : i === 0 ? paint('user', '>') + ' ' : '  '
    const row = draftRow(rows[i], i === active ? offset : 0, columns, prefix)
    lines.push(row.line)
    if (i === active) cursor = row.cursor
  }
  return { lines, cursor, row: active - start }
}

export function chatScreen(rl, conversation, inbox, paint, header, bubbles = {}) {
  const output = process.stdout
  let view = conversation.value
  let pending = inbox.value.length
  let previous = [], history = [], top = null, scheduled, closed = false
  const notices = []
  let cache = new Map(), dirty = true

  function rebuild() {
    const columns = output.columns || 80
    const rows = header(pending).split('\n').filter(line => width(line) <= columns)
    // Reflow committed entries only when they enter the window or its width changes.
    const visible = new Map()
    function append(lines) {
      for (const line of lines) rows.push(line)
    }
    function appendNotices(after) {
      for (const notice of notices) {
        if (notice.after === after) append(wrap(notice.text, columns))
      }
    }
    let last
    for (const entry of view.entries) {
      appendNotices(last)
      last = entry.id
      const lines = cache.get(entry.id) ?? message(entry.role, entry.text, columns, paint, bubbles)
      visible.set(entry.id, lines)
      append(lines)
      if (entry.role !== 'user') rows.push('')
    }
    cache = visible
    if (view.running) append(message('assistant', view.partial || '回答中…', columns, paint, bubbles))
    if (view.failed) append(wrap('本次回答失败。', columns).map(row => paint('error', row)))
    // A long live preview must not push a command result out of sight.
    appendNotices(last)
    history = rows
    dirty = false
  }

  function draw() {
    scheduled = undefined
    if (closed || rl.closed) return
    if (dirty) rebuild()
    const columns = output.columns || 80, height = output.rows || 24
    const input = draft(rl, columns, height, paint)
    const room = Math.max(0, height - input.lines.length - 1)
    const bottom = Math.max(0, history.length - room)
    const start = Math.min(top ?? bottom, bottom)
    const lines = history.slice(start, start + room)
    while (lines.length < room) lines.push('')
    const status = [top !== null && 'PgDn 最新', view.queued && `排队 ${view.queued}`, pending && `待决 ${pending}`].filter(Boolean).join(' · ')
    const rule = width(status) + 2 <= columns && status ? ` ${status} ` : ''
    if (height > 1) lines.push(paint('info', '─'.repeat(columns - width(rule))) + paint('warning', rule))
    const cursorRow = lines.length + input.row + 1
    lines.push(...input.lines)
    let frame = ''
    for (const [i, line] of lines.entries()) {
      if (line !== previous[i]) frame += `\x1b[${i + 1};1H\x1b[2K${line}`
    }
    previous = lines
    output.write(`${frame}\x1b[${cursorRow};${input.cursor + 1}H`)
  }

  function refresh() {
    if (!closed && !scheduled) scheduled = setImmediate(draw)
  }
  function invalidate() {
    dirty = true
    refresh()
  }
  function resize() {
    previous = []
    cache.clear()
    invalidate()
  }
  function keypress(_, key) {
    // CSI u (Kitty keyboard protocol) and Alt+Enter on legacy terminals.
    if (key?.sequence === '\x1b[13;2u' || key?.sequence === '\x1b\r') {
      rl.write(draftBreak)
      refresh()
      return
    }
    if (key?.name === 'pageup' || key?.name === 'pagedown') {
      const room = output.rows - draft(rl, output.columns, output.rows, paint).lines.length - 1
      const page = Math.max(1, room - 1)
      const bottom = Math.max(0, history.length - Math.max(0, room))
      if (key.name === 'pageup') top = Math.max(0, (top ?? bottom) - page)
      else if (top !== null) top = top + page >= bottom ? null : top + page
    }
    if (key?.name === 'return' || key?.name === 'enter') top = null
    refresh()
  }
  function close() {
    if (closed) return
    closed = true
    clearImmediate(scheduled)
    rl.input.off('keypress', keypress)
    output.off('resize', resize)
    process.off('exit', close)
    output.write('\x1b[<u\x1b[?1049l')
  }
  // Push disambiguation only in the alternate screen, then pop it on exit.
  output.write('\x1b[?1049h\x1b[>1u\x1b[2J')
  process.once('exit', close)
  rl.once('close', close)
  rl.input.on('keypress', keypress)
  output.on('resize', resize)
  conversation.start(next => {
    if (closed) return
    const last = view.entries.at(-1)?.id
    const reply = next.entries.at(-1)
    if (view.running && reply?.role === 'assistant' && reply.id !== last) {
      for (const notice of notices) {
        if (notice.after === last) notice.after = reply.id
      }
    }
    view = next
    invalidate()
  })
  inbox.start(items => {
    if (closed) return
    pending = items.length
    invalidate()
  })
  draw()
  return text => {
    if (closed) return
    top = null
    notices.push({ text, after: view.entries.at(-1)?.id })
    if (notices.length > 20) notices.shift()
    invalidate()
  }
}
