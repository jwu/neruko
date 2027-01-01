import width from 'string-width'
import { textSelection, overlayText, plain } from './terminal-selection.ts'
import { copyText } from './terminal-clipboard.ts'
import { characterPortrait, followDraft, glance, graphicsQuery, portrait, speaking, speechMotion, thinking } from './terminal-avatar.js'
import { layoutAnswer } from './terminal-highlight.js'
import { guardDecisionKeys, isCopyShortcut } from './terminal-input.js'
import { terminalDecision } from './terminal-decision.js'
import { watchTaskBlocks, reconcileBriefs, anchorBriefs, briefAlert } from './terminal-notifications.js'
import { scrollbarThumb, transcriptScroll } from './terminal-scroll.js'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const clean = text => text.replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')

function fitLine(text, columns) {
  let line = '', used = 0
  for (const { segment } of graphemes.segment(clean(text).replaceAll('\n', ''))) {
    used += width(segment)
    if (used > columns) break
    line += segment
  }
  return line
}

function footer(view, pending, submitted, sending, columns, paint, versions, parts) {
  const error = view.offline || view.failed
  const [status, dot] = view.offline ? ['离线，正在重连', 'statusError']
    : view.failed ? ['Failed', 'statusError']
    : sending || view.partial ? ['Working', 'operator']
    : view.running || submitted ? ['Thinking', 'keyword'] : ['Ready', 'added']
  const items = []
  if (!view.offline && view.agentCount !== undefined)
    items.push([view.agentCount + (view.agentCount === 1 ? ' Agent' : ' Agents'), 'muted'])
  if (view.queued) items.push([`排队 ${view.queued}`, 'statusWarning'])
  if (pending) items.push([`待决 ${pending}`, 'statusWarning'])

  // Measure plain segments before applying SGR. Only the status may be clipped.
  let label = ' ' + status, separator = ' · '
  const size = () => 1 + width(label) + items.reduce((n, [text]) => n + width(separator + text), 0)
  if (size() > columns) {
    separator = ' '
    if (view.offline) label = ' 离线'
    while (items.length && size() > columns) items.pop()
    label = fitLine(label, columns - 1)
  }
  let left = paint(dot, '●') + paint(error ? 'statusError' : 'muted', label)
  for (const [text, color] of items) left += paint('muted', separator) + paint(color, text)
  const room = columns - size()
  const right = versions?.footer(room, paint) ?? ''
  if (label.trim()) parts.push({ left: 2, text: plain(left).slice(2) })
  if (right) {
    const text = plain(right).trimStart()
    parts.push({ left: columns - width(text), text })
  }
  return left + (right ? ' '.repeat(room - width(right)) + right : '')
}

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

// Prefer intact shortcuts and identifiers in briefs. Keep every original
// character in the fragments so copying across a soft wrap adds no space.
function wrapBrief(text, columns) {
  const lines = []
  let line = '', used = 0
  for (const token of text.split(/([A-Za-z0-9]+(?:[+./-][A-Za-z0-9]+)*)/)) {
    const parts = /^[A-Za-z0-9]/.test(token) && width(token) <= columns
      ? [token] : Array.from(graphemes.segment(token), item => item.segment)
    for (const part of parts) {
      const cells = width(part)
      if (line && used + cells > columns) {
        lines.push(line)
        line = ''
        used = 0
      }
      line += part
      used += cells
    }
  }
  return [...lines, line]
}

export const defaultBubbles = { user: 'rounded', neruko: 'plain', namePosition: 'inline' }
const corners = { rounded: '╭╮╰╯', square: '┌┐└┘' }

// Apply spans after wrapping, so neither escape sequences nor the name
// consume source offsets. Each physical row resets its own foreground.
function colorRows(rows, { source, spans }, prefix, paint) {
  if (!spans.length) return
  let offset = prefix.endsWith('\n') ? 1 - prefix.length : -prefix.length, index = 0
  for (let i = 0; i < rows.length && index < spans.length; i++) {
    const row = rows[i]
    const end = offset + row.length
    let colored = '', cursor = 0
    while (index < spans.length && spans[index].start < end) {
      const span = spans[index]
      const left = Math.max(0, span.start - offset)
      const right = Math.min(end, span.end) - offset
      if (right > left) {
        colored += row.slice(cursor, left) + paint(span.role, row.slice(left, right))
        cursor = right
      }
      if (span.end > end) break
      index++
    }
    rows[i] = colored + row.slice(cursor)
    offset = end + Number(source[end] === '\n')
  }
}

function bubbleStyle(side, columns, bubbles) {
  return columns >= 14 ? bubbles[side] ?? defaultBubbles[side] : 'plain'
}

// Measure the plain text before applying any theme colors.
export function message(role, text, columns, paint, bubbles = {}, highlight = false, content) {
  const user = role === 'user'
  const side = user ? 'user' : 'neruko'
  const style = bubbleStyle(side, columns, bubbles)
  const border = corners[style]
  const alignRight = user && bubbles.userAlign !== 'left'
  const rail = user ? (bubbles.userRail ?? '▐') : '▌'
  const left = !alignRight && style === 'rail' ? paint(side, rail) + ' ' : ''
  const right = alignRight && style === 'rail' ? ' ' + paint(side, rail)
    : user && style === 'powerline' ? ' ' + paint(side, '\uE0B2') : ''
  const label = bubbles.heading ?? (style === 'powerline' ? 'Neruko \uE0B0' : 'Neruko:')
  const title = !user && border && bubbles.namePosition === 'border' ? '─ Neruko ' : ''
  const frame = border ? 4 : width(left + right)
  // Reserving the scrollbar must never make the message wider.
  const limit = Math.min(columns, Math.max(32, columns - Math.floor(columns / 5)))
  const above = !user && bubbles.namePosition === 'above'
  const inline = !user && !title && !above
  const prefix = inline ? label + ' ' : ''
  // Preserve spaces on the final line as selectable text, separate from frame padding.
  const bodyText = user ? clean(text) : clean(text).replace(/\n+$/, '')
  const room = Math.max(2, limit - frame)
  const answer = !user && (highlight || bodyText.includes('|')) && layoutAnswer(bodyText, room, highlight)
  const lead = prefix && answer?.startsWithTable ? label + '\n' : prefix
  const rows = wrap(lead + (answer?.source ?? bodyText), room)
  const heading = above ? wrap(bubbles.heading ?? 'Neruko', limit).map(row => paint(side, row)) : []
  // Leave at least one horizontal stroke between the title and the corner.
  const size = rows.reduce((n, row) => Math.max(n, width(row)), Math.max(0, title.length - 1))
  const pad = alignRight ? ' '.repeat(Math.max(0, columns - size - frame)) : ''
  if (content) {
    const source = lead + (answer?.source ?? bodyText)
    heading.forEach((row, i) => { content[i] = [{ left: 0, text: plain(row), continuation: i > 0 }] })
    if (title) content[heading.length] = [{ left: 3, text: 'Neruko' }]
    const start = pad.length + (border ? 2 : width(left))
    let offset = 0
    for (const [i, row] of rows.entries()) {
      const cells = answer && answer.fragments.get(offset - lead.length)
      const continuation = offset > 0 && source[offset - 1] !== '\n'
      const index = heading.length + Number(!!border) + i
      if (cells) content[index] = cells.map(cell => ({ ...cell, left: start + cell.left }))
      else if (inline && !bubbles.heading && style === 'powerline' && !i && row.startsWith(label)) {
        content[index] = [{ left: start, text: 'Neruko' }]
        if (row.length > prefix.length) content[index].push({ left: start + width(prefix), text: row.slice(prefix.length) })
      } else content[index] = [{ left: start, text: row, continuation }]
      offset += row.length
      if (source[offset] === '\n') offset++
    }
  }
  if (!user && highlight) colorRows(rows, answer, lead, paint)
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
    const body = user ? paint('fg', row) : row
    lines.push(pad + edge + ' ' + body + ' '.repeat(size - width(row) + 1) + edge)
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
  const cells = Math.max(1, width(graphemes.segment(right).containing(0)?.segment ?? ' '))
  if (width(left) + cells <= room) before = left
  else {
    let used = 0
    for (const { segment } of Array.from(graphemes.segment(left)).reverse()) {
      used += width(segment)
      if (used + cells > room) break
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
  return { line: prefix + before + after, cursor, glyph: graphemes.segment(after).containing(0)?.segment, index: prefix.length + before.length,
    content: [{ left: width(prefix), text: before + after }] }
}

function draft(rl, columns, height, paint) {
  const rows = rl.line.split(draftBreak)
  const before = rl.line.slice(0, rl.cursor)
  const active = before.split(draftBreak).length - 1
  const offset = before.length - before.lastIndexOf(draftBreak) - 1
  const capacity = Math.max(1, Math.floor(height / 2))
  const start = Math.max(0, Math.min(active, rows.length - capacity))
  const lines = []
  const content = []
  let cursor, glyph, index
  for (let i = start; i < Math.min(rows.length, start + capacity); i++) {
    const prefix = columns <= 2 ? '' : i === 0 ? paint('user', '>') + ' ' : '  '
    const row = draftRow(rows[i], i === active ? offset : 0, columns, prefix)
    lines.push(row.line)
    content.push(row.content)
    if (i === active) ({ cursor, glyph, index } = row)
  }
  return { lines, cursor, glyph, index, content, row: active - start }
}

// The Host only reports whether a run is active and whether text is available.
// Keep animation frames local to the terminal and out of conversation history.
export function activityIndicator(rl, redraw, showReply = false) {
  const animate = rl.terminal && process.env.TERM !== 'dumb'
  let timer, blink, frame = 0, answering = false, standalone = true
  function stop() {
    clearInterval(timer)
    clearTimeout(blink)
    timer = blink = undefined
    frame = 0
  }
  rl.once('close', stop)
  return (view, columns, perched = false) => {
    if (view.offline || !view.running || (view.partial && !showReply) || view.failed || rl.closed) {
      if (timer) stop()
      return ''
    }
    answering = Boolean(view.partial)
    standalone = !perched
    if ((!standalone || answering) && blink) {
      clearTimeout(blink)
      blink = undefined
    }
    if (animate && !timer) {
      timer = setInterval(() => {
        frame++
        // Reopen before the next dot, keeping both faces seven cells wide.
        if (standalone && !answering && frame % 8 === 6) {
          blink = setTimeout(() => {
            blink = undefined
            redraw()
          }, 160)
        }
        redraw()
      }, 400)
    }
    const face = answering ? '(・o・)' : blink ? '(－_－)' : '(・_・)'
    const action = answering ? '正在回答' : '正在思考'
    const label = perched ? action : [`${face} ${action}`, action, ''].find(text => width(text) + 3 <= columns)
    const dots = animate ? frame % 3 + 1 : 3
    return (label ?? '') + '.'.repeat(Math.min(dots, columns))
  }
}

// Duration, expression, and a small trail that drifts away from the face.
const idleFrames = [
  [1600, '（-_-）'],
  [480, '（-_-）', ' Z'],
  [480, '（-_-）', ' Zz'],
  [960, '（-_-）', ' Zzz'],
  [440, '（-_-）', '   Zzz'],
  [400, '（-_-）', '      zz'],
  [360, '（-_-）', '          z'],
  [1200, '（-_-）'],
  [440, '（o_o）'],
  [360, '（o_o）', ' .'],
  [360, '（o_o）', ' ..'],
  [840, '（o_o）', ' ...'],
  [160, '（-_-）', ' ...'],
  [480, '（o_o）', ' ...'],
  [680, '（-_-）', ' ..'],
  [600, '（-_-）', ' .'],
]

export function chatScreen(rl, conversation, inbox, paint, header, theme = {}, banner = '', actions, client, options = {}) {
  const { versions, update } = options
  let restore = update?.state?.anchor, switching = false
  const { bubbles = {}, mouse = true, highlight = false } = theme
  const output = process.stdout
  const scroll = transcriptScroll()
  const thumbImage = scrollbarThumb()
  const selection = textSelection()
  let historyContent = [], copyTimer, copyStatus = '', copying = false, stopColors
  // Capture each release before another drag can replace the selection.
  const copies = []
  let latestCopy
  function dismissCopy() {
    clearTimeout(copyTimer)
    latestCopy = undefined
    copyStatus = ''
  }
  async function copy(text = selection.text) {
    if (!text.trim()) return
    dismissCopy()
    refresh()
    latestCopy = { text }
    copies.push(latestCopy)
    if (copying) return
    copying = true
    while (copies.length && !closed) {
      const request = copies.shift()
      let status
      try {
        const result = await copyText(request.text, {
          isTTY: output.isTTY,
          write(data) { if (!closed) return output.write(data) },
        })
        status = result === 'local' ? 'Copied!' : '已发送 OSC 52'
      } catch {
        status = '复制失败'
      }
      if (closed || latestCopy !== request) continue
      copyStatus = status
      refresh()
      const duration = status === 'Copied!' ? 1000 : status === '复制失败' ? 5000 : 1800
      copyTimer = setTimeout(() => { dismissCopy(); refresh() }, duration)
    }
    copying = false
  }
  const activity = activityIndicator(rl, refresh, true)
  let view = conversation.value
  let pending = inbox.value.length
  let previous = [], history = [], scheduled, closed = false, scrollbar = false
  // Reserve the gutter on overflow, independently of pointer visibility.
  let trackRows = 0, hoverRow = 0, hoverBeforeDrag = false, hideTimer
  function stopHide() {
    clearTimeout(hideTimer)
    hideTimer = undefined
  }
  // The timer itself represents the thin, transient thumb. Only user
  // navigation and leaving the active thumb start a new countdown.
  function showThin() {
    if (!trackRows || hoverRow) return
    stopHide()
    hideTimer = setTimeout(() => {
      hideTimer = undefined
      refresh()
    }, 1000)
    hideTimer.unref?.()
  }
  function hover(row) {
    const changed = Boolean(row) !== Boolean(hoverRow)
    hoverRow = row
    if (!changed) return
    if (row) stopHide()
    else showThin()
    refresh()
  }
  function resetTrack() {
    stopHide()
    trackRows = hoverRow = 0
    hoverBeforeDrag = false
    scroll.cancelDrag()
  }
  const notices = update?.state?.notices ?? []
  let cache = new Map(), dirty = true
  let held, missing = false
  let loading = false, loadFailed = false, nearTop = false, unread = false
  let replyRow = 0, lift, step = 0, submitted = false

  let briefs, deliveryError, sending = false, restoringDraft = false
  function copyKey(sequence) {
    if (!selection.text || selection.layer !== decision?.layer || !isCopyShortcut(sequence)) return false
    void copy()
    // A keyboard copy during a drag completes this gesture. Its trailing
    // mouse release must not enqueue a second write.
    if (selection.dragging) selection.clear()
    return true
  }

  // A retry only stages editable text. It must be visible before Enter can send it.
  function retryKey(_, key) {
    if (rl.input.isPasting?.() || rl.input.restoring) return
    const sequence = key.sequence
    if (!sequence) return
    if (decision?.busy) return
    selection.clear()
    if (restoringDraft && ['\r', '\n', '\x1b[13u'].includes(sequence)) {
      Object.assign(key, { name: 'escape', sequence: '', ctrl: false, meta: false })
      return
    }
    if (sequence !== '\x12' && sequence !== '\x1b[114;5u') return
    const row = decision?.retry
    const line = decision?.warning ? row && `/send ${row.project} ${row.text}` : deliveryError?.line
    if (!line) return
    Object.assign(key, { name: 'escape', sequence: '', ctrl: false, meta: false })
    if (rl.line || view.offline || sending || decision?.sending) return
    rl.line = clean(line).replaceAll('\n', draftBreak)
    rl.cursor = rl.line.length
    restoringDraft = true
    if (row) decision.retried(row.id)
    else deliveryError = undefined
    refresh()
  }
  if (options.activity) options.activity.delivery = (active, line, error) => {
    sending = active
    if (error) {
      submitted = false
      land()
      deliveryError = error.code === 'outcome_unknown'
        ? { message: '结果未知，先核对，勿重复发送' }
        : { message: '发送失败 Ctrl+R 恢复', line }
    } else if (!active && deliveryError?.line === line) deliveryError = undefined
    refresh()
  }
  const positions = new Map()
  function notice(text, schedule = true) {
    if (closed) return
    notices.push({ text, after: view.entries.at(-1)?.id })
    if (notices.filter(row => !row.taskKey).length > 40)
      notices.splice(notices.findIndex(row => !row.notification && !row.taskKey), 1)
    dirty = true
    if (schedule) refresh()
  }
  const decision = actions && terminalDecision(actions, refresh, wrap, fitLine, paint)
  decision?.setOffline(view.offline)

  const picture = portrait()
  const gaze = followDraft(refresh)
  const speech = speechMotion(refresh)
  const characters = theme.avatarDepth && characterPortrait(theme.avatarDepth)
  let graphics = false
  function enableGraphics() {
    graphics = true
    refresh()
  }
  let animationTimer, frameIndex = 0, animation
  function animate(sequence) {
    if (sequence !== animation) {
      animation = sequence
      clearTimeout(animationTimer)
      animationTimer = undefined
      frameIndex = 0
    }
    if (sequence && !animationTimer) {
      animationTimer = setTimeout(() => {
        animationTimer = undefined
        frameIndex = (frameIndex + 1) % sequence.length
        refresh()
      }, sequence[frameIndex][0])
    }
    return sequence && sequence[frameIndex]
  }

  function land() {
    clearInterval(lift)
    lift = undefined
  }

  function submit(line) {
    const text = line.trim()
    if (view.offline || view.running || !text || (text.startsWith('/') && !/^\/(ask|brief|status)(?:\s|$)/.test(text))) return
    land()
    submitted = true
    step = 0
    if (characters && output.columns >= 36 && output.rows >= 10) return refresh()
    lift = setInterval(() => {
      if (++step === 4) land()
      refresh()
    }, 50)
    refresh()
  }

  function rebuild(columns) {
    const marks = []
    historyContent = []
    function appendMessage(role, text, id) {
      let block = cache.get(id)
      if (!block) {
        const content = []
        const lines = message(role, text, columns, paint, bubbles, highlight, content)
        block = { lines, content }
      }
      if (id !== undefined) visible.set(id, block)
      block.content.forEach((row, i) => { historyContent[rows.length + i] = row })
      append(block.lines)
    }
    positions.clear()
    anchorBriefs(notices, held ?? view.entries)
    // The header must not disappear when the scrollbar takes the last column.
    const rows = header(pending).split('\n').filter(line => width(line) <= (output.columns || 80))
    rows.forEach((line, i) => {
      const text = plain(line).trimStart()
      if (text && !(theme.logo && i < 3)) historyContent[i] = [{ left: width(line) - width(text), text }]
    })
    // Reflow committed entries only when they enter the window or its width changes.
    const visible = new Map()
    function append(lines) {
      for (const line of lines) rows.push(line)
    }
    function appendNotices(after) {
      let previousTask = false
      for (const notice of notices) {
        if (notice.after !== after) continue
        const task = !!(notice.taskKey || notice.taskBrief)
        if (task && previousTask) {
          historyContent[rows.length] = [{ left: 0, text: '' }]
          rows.push('')
        }
        previousTask = task
        if (notice.notification) positions.set(notice.notification, rows.length)
        let title = task
        for (const paragraph of clean(notice.text).split('\n')) {
          const lines = task ? wrapBrief(paragraph, columns) : wrap(paragraph, columns)
          lines.forEach((text, i) => {
            historyContent[rows.length] = [{ left: 0, text, continuation: i > 0 }]
            rows.push(title ? paint('info', text) : text)
          })
          title = false
        }
      }
    }
    const framedUser = Boolean(corners[bubbleStyle('user', columns, bubbles)])
    let last
    for (const entry of held ?? view.entries) {
      appendNotices(last)
      last = entry.id
      const user = entry.role === 'user'
      // Reuse the preceding message's trailing gap, including across history pages.
      if (user && framedUser && rows.at(-1) !== '') rows.push('')
      marks.push({ row: rows.length, id: entry.id, user })
      appendMessage(entry.role, entry.text, entry.id)
      if (!user || framedUser) rows.push('')
    }
    cache = visible
    replyRow = rows.length
    if (view.running && view.partial) appendMessage('assistant', view.partial)
    if (view.failed) wrap('本次回答失败。', columns).forEach((text, i) => {
      historyContent[rows.length] = [{ left: 0, text, continuation: i > 0 }]
      rows.push(paint('error', text))
    })
    // A long live preview must not push a command result out of sight.
    appendNotices(last)
    scroll.reflow(marks)
    history = rows
    dirty = false
  }

  function viewport(columns, height) {
    // Keep the preview label outside both scrollback and the status divider.
    // Reserve the bottom row first, then the lower rule, always leaving a draft row.
    const footerRows = Math.min(2, height - 1)
    const labels = []
    if (banner) {
      for (const word of banner.split(' ')) {
        const last = labels.length - 1
        if (last >= 0 && labels[last].length + word.length + 1 <= columns) labels[last] += ' ' + word
        else if (labels.length < height - footerRows - 1) labels.push(word.slice(0, columns))
        else break
      }
    }
    const input = draft(rl, columns, height - labels.length, paint)
    if (labels.length) {
      input.content.unshift(...labels.map(text => [{ left: 0, text }]))
      input.lines.unshift(...labels.map(line => paint('warning', line)))
      input.row += labels.length
    }
    const available = Math.max(0, height - footerRows - input.lines.length - 1)
    const perched = characters && columns >= 36 && available >= 8
    const status = activity(view, columns, perched)
    const active = Boolean(status || submitted)
    if (!perched || !rl.line) gaze.stop()
    if (perched) {
      const sequence = active ? (view.partial ? speaking : thinking) : !rl.line && glance
      const pose = animate(sequence)?.[1]
      const eyes = rl.line ? gaze.look(input.cursor, graphics) : pose
      const avatar = speech.shape ? `${typeof eyes === 'string' ? eyes : 'upLeft:up'}:${speech.shape}` : eyes
      // The fourth row shares the divider. Reserve only three rows above it.
      return { input, room: available - 3, gap: 0, avatar, caption: status }
    }
    const idle = animate(!active && !rl.line && available >= 2 && columns >= 7 && idleFrames)
    const [, expression, trail = ''] = idle || idleFrames[0]
    const resting = rl.line ? '（o_o）' : expression
    const face = status || (submitted ? '(・_・)' : resting)
    // Make space below the waiting face even when history fills the screen.
    const visible = available >= 2 && width(face) <= columns
    const gap = visible && active && !view.partial && available >= 5 ? 2 : 0
    const room = available - Number(visible) - gap
    const suffix = width(face) + trail.length <= columns ? trail : ''
    return { input, active, face: visible ? face : '', suffix, room, gap }
  }

  function draw() {
    scheduled = undefined
    if (closed || rl.closed) return
    const columns = output.columns || 80, height = output.rows || 24
    const { input, active, face, suffix, room, gap, avatar, caption } = viewport(columns, height)
    const showBriefs = briefs && room && !restore && !decision?.active && !view.offline
    if (showBriefs && scroll.following) {
      for (const [id, text] of briefs.lines) {
        if (notices.some(item => item.notification === id)) continue
        notice(text, false)
        notices.at(-1).notification = id
        notices.at(-1).taskBrief = true
      }
    }
    if (dirty) rebuild(columns - Number(scrollbar && columns > 1))
    const overflow = columns >= 16 && room > 1 && history.length > room
    if (scrollbar !== overflow) {
      scrollbar = overflow
      cache.clear()
      rebuild(columns - Number(scrollbar))
    }
    if (restore && !view.offline) {
      if (scroll.restore(restore)) restore = undefined
      else if (view.before && (!view.entries.length || view.entries[0].id > restore.id)) loadEarlier()
      else finishRecovery(true)
    }
    const { start, thumb, size, following } = scroll.layout(history.length, room)
    const lines = history.slice(start, start + room)
    const content = historyContent.slice(start, start + room)
    const bottomRow = room + gap
    while (lines.length < bottomRow) lines.push('')
    // Give gaps and unlabelled borders a hit row without inventing text or
    // an explicit newline. The popup supplies its own independent row map.
    for (let i = 0; i < bottomRow; i++) content[i] ??= []
    if (face) {
      // Move through unused rows only. A long reply keeps the label at the top.
      const target = Math.max(0, Math.min(replyRow - start, room))
      const row = lift ? bottomRow - Math.round((bottomRow - target) * step / 4) : active ? target : bottomRow
      const trail = suffix ? paint('info', suffix) : ''
      content.length = bottomRow
      const label = active && face.includes('正在') ? face.slice(face.indexOf('正在')) : ''
      content.splice(row, 0, label ? [{ left: width(face) - width(label), text: label }] : undefined)
      lines.splice(row, 0, paint(active ? 'info' : 'neruko', face) + trail)
    }
    if (!scrollbar || decision?.busy) resetTrack()
    else {
      trackRows = room
      if (hoverRow > room && !scroll.dragging) hover(0)
    }
    let placement
    if (hoverRow || hideTimer) {
      const color = graphics && theme.scrollbarColor?.()
      // Do not place graphics over a full-width status line or the copy flash.
      const first = thumb === 0 && copyStatus === 'Copied!' ? 1 : thumb
      const rows = thumb + size - first
      if (color && rows > 0 && lines.slice(first, first + rows).every(line => width(line) < columns))
        placement = { row: first + 1, column: columns, rows, wide: Boolean(hoverRow), color }
      const handle = paint('fg', hoverRow ? '█' : '┃')
      const track = paint('muted', '│')
      for (let i = 0; i < room; i++) {
        if (placement && i >= first && i < first + rows) continue
        const cell = i >= thumb && i < thumb + size ? handle : track
        if (width(lines[i]) < columns) lines[i] += `\x1b[${columns}G` + cell
      }
    }
    if (following) unread = false
    const pagination = nearTop && (loading ? '正在加载历史' : loadFailed ? '读取失败，上翻重试'
      : !start && view.before === null && '已到开头')
    const recovery = !view.offline && (held || restore ? '正在恢复阅读位置' : missing && '原记录不可用')
    const inFlight = !view.offline && (sending || decision?.sending)
    const failure = decision?.warning || (!decision?.active && deliveryError?.message)
    const hint = failure || (inFlight && !decision?.active && '发送中…')
    const alert = briefs?.alert(briefs.lines.keys())
    const items = [hint, recovery, alert && '⚠ ' + alert, decision?.hint, (missing || held) && 'Ctrl+End ↓', unread && '有新消息', !view.offline && !recovery && pagination,
      !missing && !held && !following && 'Ctrl+End ↓', decision?.receipt].filter(Boolean)
    let rule = items.length ? ` ${items.join(' · ')} ` : ''
    let left = '', image = '', ruleSpace = columns
    if (avatar !== undefined) {
      if (graphics) {
        image = picture.place(avatar, lines.length + 1, !previous.length)
        lines.push('', '', '')
      } else {
        const [hair, lids, eyes, paws] = characters(avatar)
        lines.push('   ' + hair, '   ' + lids, '   ' + eyes)
        left = paint('info', '───') + paws
      }
      // Keep the label beside the eyes, or beside the shorter hair row if narrow.
      const edge = graphics ? 19 : width(left)
      ruleSpace -= edge
      const labelRow = lines.length - (columns >= edge + 13 ? 1 : 3)
      if (caption) {
        const indent = graphics ? edge + 2 : 2
        content[labelRow] = [{ left: width(lines[labelRow]) + indent, text: caption }]
        lines[labelRow] += ' '.repeat(indent) + paint('info', caption)
      }
      // Move extra notices alongside the portrait if the divider is full.
      if (width(rule) > ruleSpace) {
        const slots = [lines.length - 3, lines.length - 2, lines.length - 1].filter(i => !caption || i !== labelRow)
        while (width(rule) > ruleSpace && slots.length && items.length > 1) {
          const item = items.pop()
          const row = slots.pop()
          const room = columns - Math.max(graphics ? edge : 0, width(lines[row]))
          if (width(item) <= room) {
            content[row] = [{ left: columns - width(item), text: item }]
            lines[row] += ' '.repeat(columns - width(lines[row]) - width(item)) + paint('warning', item)
          }
          rule = ` ${items.join(' · ')} `
        }
      }
    } else image = picture.remove()
    if (width(rule) > ruleSpace) {
      const separator = banner ? ' ' : ' · '
      while (items.length > 1 && width(items.join(separator)) > ruleSpace) items.pop()
      rule = items.join(separator)
      if (width(rule) > ruleSpace) {
        const retry = failure && failure.match(/Ctrl\+[RG]/)?.[0]
        if (retry && ruleSpace < width('发送失败 Ctrl+R')) rule = ruleSpace >= 11 ? '失败 ' + retry : retry
        else if (!failure && !recovery && loadFailed && pagination) rule = '上翻重试'
        rule = fitLine(rule, ruleSpace)
      }
    }
    if (height > input.lines.length + 2) {
      const available = columns - width(left) - width(rule)
      const role = failure ? 'statusError' : hint ? 'muted' : 'warning'
      if (rule) content[lines.length] = [{ left: columns - width(rule.trimStart()), text: rule.trim() }]
      lines.push(left + paint('info', '─'.repeat(available)) + paint(role, rule))
    }
    // A stacked popup needs five rows. On very short screens lend it the
    // lower rule, keeping both the draft and the footer outside the overlay.
    const borrowRule = decision?.active && lines.length < 5 && height >= 3
    if (borrowRule) lines.push('')
    const cursorRow = lines.length + input.row + 1
    lines.push(input.lines[0])
    const popup = []
    decision?.overlay(lines, columns, room, popup)
    lines.push(...input.lines.slice(1))
    input.content.forEach((row, i) => { content[lines.length - input.content.length + i] = row })
    const layer = decision?.layer
    if (layer !== selection.layer) {
      selection.clear()
      dismissCopy()
    }
    const selectable = decision?.active ? popup : content
    if (height >= 3 && !borrowRule) lines.push(paint('info', '─'.repeat(columns)))
    if (height >= 2) {
      const failedSend = decision?.warning ? decision.retry : deliveryError?.line
      const state = failedSend && !inFlight && !view.running ? { ...view, failed: true } : view
      const parts = []
      content[lines.length] = parts
      lines.push(footer(state, pending, submitted, inFlight, columns, paint, versions, parts))
    }
    // Overpaint after layout. The next gesture sees only unobscured cells.
    if (columns < 2) {
      // A full-width glyph cannot occupy a single terminal cell.
      lines.forEach((line, i) => {
        if (width(line) <= columns) return
        lines[i] = fitLine(plain(line), columns)
        if (selectable[i]) selectable[i] = lines[i] ? [{ left: 0, text: lines[i] }] : []
      })
    }
    const firstRow = selectable[0]
    if (copyStatus && room > 0 && !popup[0]) {
      const label = width(copyStatus) + 2 <= columns ? ' ' + copyStatus + ' ' : fitLine(copyStatus, columns)
      const column = copyStatus === 'Copied!' ? columns - width(label) + 1 : 1
      const prefix = lines[0] + `\x1b[${column}G\x1b[7m`
      selectable[0] = overlayText(selectable[0], column - 1, label, prefix.length)
      lines[0] = prefix + label + '\x1b[27m'
    }
    selection.paint(lines, selectable, layer, firstRow)
    const cursor = input.cursor + 1
    if (!selection.text && !popup[cursorRow - 1] && width(input.glyph ?? ' ') <= columns) {
      const line = lines[cursorRow - 1]
      const block = '\x1b[7m' + paint('fg', input.glyph ?? ' ') + '\x1b[27m'
      lines[cursorRow - 1] = input.glyph
        ? line.slice(0, input.index) + block + line.slice(input.index + input.glyph.length)
        : line + `\x1b[${cursor}G` + block
    }
    if (placement) {
      const start = placement.row - 1
      const repaint = lines.slice(start, start + placement.rows).some((line, i) => line !== previous[start + i])
      image += thumbImage.place(placement, repaint)
    } else image += thumbImage.remove()
    render(lines, image, cursorRow, input.cursor + 1)
    restoringDraft = false
    if (showBriefs) {
      const visible = [...briefs.lines.keys()].filter(id => positions.get(id) >= start && positions.get(id) < start + room)
      if (visible.length) {
        for (const id of visible) briefs.lines.delete(id)
        briefs.acknowledge(visible)
        if (!briefs.lines.size) briefs = undefined
      }
    }
  }

  function render(lines, image, cursorRow, cursorColumn) {
    let frame = ''
    for (const [i, line] of lines.entries()) {
      if (line !== previous[i]) frame += `\x1b[${i + 1};1H\x1b[2K${line}`
    }
    previous = lines
    const update = frame + image + `\x1b[${cursorRow};${cursorColumn}H`
    output.write(image ? `\x1b[?2026h${update}\x1b[?2026l` : update)
  }

  function refresh() {
    if (!closed && !scheduled) scheduled = setImmediate(draw)
  }
  function invalidate() {
    dirty = true
    refresh()
  }
  function resize() {
    resetTrack()
    selection.clear()
    decision?.resize()
    previous = []
    cache.clear()
    invalidate()
  }
  function finishRecovery(unavailable = false) {
    held = restore = undefined
    missing = unavailable
    invalidate()
  }
  async function loadEarlier() {
    if (view.offline || loading || typeof view.before !== 'string') return
    const epoch = view.epoch
    loading = true
    loadFailed = false
    try {
      // Each merged snapshot checks the anchor again, including any offline navigation.
      do {
        await conversation.loadEarlier()
      } while (held && !closed && !view.offline && view.epoch === epoch)
    } catch {
      if (view.epoch !== epoch || view.offline) return
      if (held || restore) finishRecovery(true)
      else loadFailed = true
    } finally {
      if (view.epoch === epoch) loading = false
      refresh()
    }
  }
  function follow() {
    if (held || restore || missing) finishRecovery()
    nearTop = unread = false
    scroll.follow()
  }
  function trackHit(event) {
    return !decision?.busy && event.x === (output.columns || 80) && event.y >= 1 && event.y <= trackRows
  }
  function pointerMotion(event) {
    if (closed || rl.closed || !mouse || rl.input.isPasting?.()) return
    if (event.type === 'blur') {
      if (selection.dragging) selection.clear()
      resetTrack()
      return refresh()
    }
    if (event.type === 'otherButton') {
      if (!scroll.dragging && !trackHit(event)) hover(0)
      return
    }
    scroll.cancelDrag()
    hover(trackHit(event) && !selection.dragging ? event.y : 0)
  }
  function navigate(event) {
    if (closed || rl.input.isPasting?.() || (!mouse && event.x !== undefined)) return
    const columns = output.columns || 80
    const onTrack = trackHit(event)
    if (event.x !== undefined && !onTrack && !scroll.dragging) hover(0)
    const pointer = ['press', 'drag', 'release'].includes(event.type)
    if (pointer && (!Number.isSafeInteger(event.x) || !Number.isSafeInteger(event.y) ||
        event.x < 1 || event.x > columns || event.y < 1 || event.y > (output.rows || 24))) {
      selection.clear()
      scroll.cancelDrag()
      hover(0)
      return refresh()
    }
    if (selection.layer !== decision?.layer) return
    if (decision?.busy && !pointer) {
      if (event.type === 'wheel') {
        selection.clear()
        decision.turn(Math.sign(event.lines))
        refresh()
      }
      return
    }
    const { room } = viewport(columns, output.rows || 24)
    if (pointer) {
      if (event.type === 'press') {
        scroll.cancelDrag()
        hoverBeforeDrag = Boolean(hoverRow && onTrack)
        hover(onTrack ? event.y : 0)
        selection.clear()
        refresh()
      } else if (scroll.dragging && event.type === 'release') {
        // A captured thumb stays wide outside the gutter until release.
        // Button-only terminals cannot report a later departure.
        hover(onTrack && hoverBeforeDrag ? event.y : 0)
      }
      if (!(event.type === 'press' && onTrack) && selection.pointer(event.type, event.x - 1, event.y - 1)) {
        if (event.type === 'release' && selection.text.trim()) void copy()
        return refresh()
      }
    } else if (selection.active) {
      selection.clear()
      refresh()
    }
    if (decision?.busy || (event.type === 'press' && !onTrack)) return
    const moved = scroll.move(event, history.length, room, columns, typeof view.before === 'string')
    if (!moved) return
    if (moved.changed) showThin()
    restore = undefined
    nearTop = moved.nearTop
    if (nearTop) loadEarlier()
    if (scroll.following) {
      unread = false
      if (held || missing) finishRecovery()
    }
    refresh()
  }
  function keypress(_, key) {
    // CSI u (Kitty keyboard protocol) and Alt+Enter on legacy terminals.
    if (key?.sequence === '\x1b[13;2u' || key?.sequence === '\x1b\r') {
      rl.write(draftBreak)
      refresh()
      return
    }
    if (key?.name === 'pageup' || key?.name === 'pagedown') navigate({ type: key.name })
    if (!view.offline && (key?.name === 'return' || key?.name === 'enter')) follow()
    refresh()
  }
  function terminate(signal) {
    // Node's default signal handler skips JS exit listeners. Restore the TTY
    // before re-raising so callers still observe the original termination signal.
    rl.close()
    if (!process.listenerCount(signal)) process.kill(process.pid, signal)
  }
  function close() {
    if (closed) return
    closed = true
    stopHide()
    stopColors?.()
    dismissCopy()
    copies.length = 0
    clearImmediate(scheduled)
    animate(false)
    gaze.stop()
    speech.stop()
    land()
    rl.input.off('graphics', enableGraphics)
    const remove = picture.remove() + thumbImage.remove()
    if (remove) output.write(remove)
    rl.off('line', submit)
    rl.input.off('keypress', retryKey)
    rl.input.off('keypress', keypress)
    rl.input.off('pointer', pointerMotion)
    rl.input.off('scroll', navigate)
    output.off('resize', resize)
    process.off('exit', close)
    process.off('SIGINT', terminate)
    process.off('SIGTERM', terminate)
    process.off('SIGHUP', terminate)
    if (mouse) output.write('\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l')
    if (!switching) output.write('\x1b[?2004l')
    output.write('\x1b[?25h\x1b[<u\x1b[?1049l')
  }
  // Push disambiguation only in the alternate screen, then pop it on exit.
  output.write('\x1b[?1049h\x1b[>1u\x1b[?25l\x1b[2J')
  if (mouse) output.write('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h')
  process.once('exit', close)
  process.once('SIGINT', terminate)
  process.once('SIGTERM', terminate)
  process.once('SIGHUP', terminate)
  rl.once('close', close)
  if (characters) {
    rl.input.once('graphics', enableGraphics)
    output.write(graphicsQuery)
  }
  rl.input.prependListener('keypress', retryKey)
  output.write('\x1b[?2004h')
  rl.input.copyTarget = () => JSON.stringify([decision?.layer, selection.text])
  guardDecisionKeys(rl, decision, draftBreak, copyKey)
  rl.on('line', submit)
  rl.input.on('keypress', keypress)
  rl.input.on('pointer', pointerMotion)
  rl.input.on('scroll', navigate)
  output.on('resize', resize)
  conversation.start(next => {
    if (closed) return
    const last = view.entries.at(-1)?.id
    const reply = next.entries.at(-1)
    if (!scroll.following && reply && reply.id !== last) unread = true
    if (view.running && reply?.role === 'assistant' && reply.id !== last) {
      for (const notice of notices) {
        if (notice.after === last) notice.after = reply.id
      }
    }
    const finished = next.failed || (view.running && !next.running) || (reply?.role === 'assistant' && reply.id !== last)
    if (next.running || finished || next.queued) submitted = false
    if (next.partial || finished || (next.queued && !next.running)) land()
    if (characters) {
      if (next.offline || next.failed) speech.stop()
      else if (finished && reply?.role === 'assistant' && reply.id !== last) {
        if (!view.partial && (view.running || submitted)) speech.update('', reply.text)
        speech.finish()
      } else if (!next.running || !next.partial) speech.stop()
      else if (next.partial !== view.partial) speech.update(view.partial ?? '', next.partial)
    }
    if (next.offline || next.epoch !== view.epoch) {
      loading = loadFailed = false
      submitted = false
      land()
    }
    if (next.epoch !== view.epoch) {
      // Keep rendering the reader's old window until the new one reaches it.
      if (scroll.anchorId !== undefined) held ??= view.entries
      cache.clear()
    }
    view = next
    decision?.setOffline(view.offline)
    if (held && !view.offline) {
      const id = scroll.anchorId
      if (id === undefined || view.entries.some(entry => entry.id === id)) finishRecovery()
      else if (!view.before || view.entries[0]?.id < id) finishRecovery(true)
      else loadEarlier()
    }
    invalidate()
  })
  inbox.start(items => {
    if (closed) return
    pending = items.length
    invalidate()
  })
  watchTaskBlocks(client, rl, (lines, rows, acknowledge, snapshot) => {
    if (snapshot.length || notices.some(item => item.taskKey)) {
      reconcileBriefs(notices, snapshot, view.entries.at(-1)?.id)
      dirty = true
    }
    briefs = lines.length ? { lines: new Map(rows.map((row, i) => [row.id, lines[i]])), acknowledge,
      alert: briefAlert(rows) } : undefined
    for (const item of notices) {
      if (item.notification && !briefs?.lines.has(item.notification)) delete item.notification
    }
    if (briefs && !scroll.following) unread = true
    refresh()
  })
  if (update?.state) {
    // Keep line endings queued during process handoff in the draft. Give stdin
    // one full I/O poll before accepting Enter, including terminals without paste markers.
    rl.input.restoring = true
    setImmediate(() => setImmediate(() => {
      rl.input.restoring = false
      if (!closed) versions.start(refresh)
    }))
  } else versions?.start(refresh)
  if (update) {
    const short = versions.value.tui?.slice(0, 7) ?? '?'
    if (update.blocked) notice(`终端更新失败，已恢复 TUI ${short}。`, false)
    else if (update.previous) notice(`已更新至 TUI ${short}。`, false)
    let idleSince = performance.now()
    function touched() { idleSince = performance.now() }
    rl.input.on('keypress', touched)
    rl.input.on('scroll', touched)
    const check = setInterval(() => {
      const { host, update: target } = versions.value
      if (!target || target !== host || target === update.blocked || closed || rl.closed ||
          loading || held || restore || submitted || view.offline || view.running || view.partial || view.queued ||
          copying || selection.active || scroll.dragging || options.activity.busy || deliveryError?.line || decision?.busy || rl.input.isPasting?.() || performance.now() - idleSince < 2000) return
      const state = { draft: rl.line, cursor: rl.cursor, anchor: scroll.snapshot(), notices }
      switching = update.request(target, state)
      if (switching) rl.close()
    }, 250)
    rl.once('close', () => {
      clearInterval(check)
      rl.input.off('keypress', touched)
      rl.input.off('scroll', touched)
    })
  }
  stopColors = theme.watchColors?.(() => { cache.clear(); invalidate() })
  draw()
  return text => {
    if (closed) return
    follow()
    submitted = false
    land()
    notice(text)
  }
}
