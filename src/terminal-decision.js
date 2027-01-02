import { isDeepStrictEqual } from 'node:util'
import width from 'string-width'

const status = {
  pending: '待确认', running: '执行中', done: '已完成', cancelled: '已取消', failed: '失败', unknown: '结果未知',
}
const pending = row => row.status === 'pending'
const titles = { send: '发送消息', adopt: '绑定项目', register: '登记项目', enableDaily: '启用每日计划', disableDaily: '停用每日计划', runNow: '立即运行' }
const title = row => titles[row.kind]
// Make terminal controls and directional overrides visible, including in paths.
const safe = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
  ch => `\\u{${ch.codePointAt(0).toString(16)}}`)

function details(row, columns, wrap) {
  const project = safe(row.project), address = safe(row.address)
  const send = row.kind === 'send', old = row.previous
  const question = send ? `发送消息给 ${project}（${address}）？`
    : row.kind === 'adopt' ? `${old ? '重新绑定' : '绑定'} ${project} 到 ${address}？`
    : `${title(row)} ${project}${row.kind === 'disableDaily' ? ` #${safe(row.planId)}` : ''}？`
  const lines = []
  const confirmation = row.confirmation
  if (confirmation?.level === 'popup') {
    lines.push(`原因  ${safe(confirmation.reason)}`, `影响  ${safe(confirmation.impact)}`)
  }
  lines.push(question, `机器  ${safe(row.machine)}`, `目录  ${safe(row.cwd)}`)
  if (row.kind === 'enableDaily' || row.kind === 'disableDaily') lines.push(`每天  ${safe(row.time)}`, `命令  ${safe(row.command)}`)
  if (row.kind === 'runNow') {
    const argument = row.argument === row.day ? '' : `（${safe(row.argument || '提议当天')}）`
    lines.push(`日期  ${safe(row.day)}${argument}`, `命令  ${safe(row.command)} ${safe(row.day)}`)
  }
  if (send) lines.push('确认后立即发送，无法撤回。')
  else if (row.kind === 'adopt' && old) lines.push(`原绑定  ${safe(old.name)} · ${safe(old.address ?? '未绑定')}`,
    `原位置  ${safe(old.machine)} · ${safe(old.cwd)}`, '替换原绑定后，消息将发往新目标。')
  else if (row.kind === 'adopt') lines.push('此前未登记，确认后将绑定此会话。')
  const body = []
  function append(text, prefix = '') {
    wrap(text, columns - width(prefix)).forEach((part, i) => {
      body.push({ text: prefix + part, parts: [{ left: width(prefix), text: part, continuation: i > 0 }] })
    })
  }
  for (const line of lines) append(line)
  if (send) {
    body.push({ text: '', parts: [] })
    for (const line of (row.text ?? '').split('\n')) append(safe(line), '│ ')
  }
  return body
}

const confirmLabel = '[ 确认 Enter ]', cancelLabel = '[ 取消 Esc ]'

export function terminalDecision(actions, refresh, wrap, fit, paint) {
  let receipt = '', repeatKey, repeatUntil = 0
  const warnings = new Map()
  let rows = [], current, page = 0, shown, offline = false, closing = false
  let body, bodyWidth, pages, capacity
  const submitting = new Set()
  let states = new Map()

  function report(row) {
    if (!pending(row) && states.get(row.id) !== row.status) {
      const send = row.kind === 'send'
      const destination = row.address ? `${safe(row.project)} → ${safe(row.address)}` : `${title(row)} ${safe(row.project)}`
      const target = destination + (row.result ? ' ' + safe(row.result) : '')
      receipt = ''
      warnings.delete(row.id)
      // A later send supersedes the previous draft recovery offer, never an uncertain outcome.
      if (send && ['failed', 'done', 'unknown'].includes(row.status)) {
        for (const [id, warning] of warnings) if (warning.retry) warnings.delete(id)
      }
      if (row.status === 'unknown') {
        warnings.set(row.id, { message: `结果未知，先核对，勿重复操作 · ${target}` })
      } else if (row.status === 'failed') {
        warnings.set(row.id, send
          ? { message: `发送失败 Ctrl+R 恢复 · ${target}`, retry: row }
          : { message: `${row.kind === 'adopt' ? '绑定失败' : '操作失败'} · ${target}` })
      } else if (!send || row.status === 'cancelled') receipt = `${status[row.status]} ${target}`
    }
    states.set(row.id, row.status)
  }

  function select(row) {
    closing = Boolean(current && !row)
    current = row
    body = shown = undefined
    page = 0
    refresh()
  }

  function update(next, initial = false) {
    rows = next
    // Existing proposals remain available through Ctrl+G. Do not transfer a
    // keystroke to another request when a different client resolves this one.
    const incoming = !initial && rows.find(row => pending(row) && !states.has(row.id))
    if (rows.length) {
      if (states.size) rows.forEach(report)
      else {
        const recent = rows.findLast(row => !pending(row))
        if (recent) report(recent)
      }
      states = new Map(rows.map(row => [row.id, row.status]))
    }
    if (current) {
      const row = rows.find(item => item.id === current.id && pending(item))
      if (!isDeepStrictEqual(row, current)) select(row)
    } else if (incoming && !offline && !closing && !submitting.size) select(incoming)
    refresh()
  }
  update(actions.value, true)
  actions.start(update)

  async function decide(row, approve) {
    submitting.add(row.id)
    shown = undefined
    refresh()
    try {
      const result = await actions.decide(row.id, approve)
      const latest = rows.find(item => item.id === row.id)
      if (result.id !== row.id || !latest || (!pending(latest) && latest.status !== 'running')) return
      rows = rows.map(item => item.id === row.id ? result : item)
      report(result)
    } catch (cause) {
      const latest = rows.find(item => item.id === row.id)
      if (cause?.code === 'outcome_unknown' && (!latest || pending(latest) || latest.status === 'running'))
        warnings.set(row.id, { message: `结果未知，先核对，勿重复操作 · ${title(row)} ${safe(row.project)}` })
      else if (latest && pending(latest)) warnings.set(row.id, { message: `提交失败 Ctrl+G 核对 · ${title(row)} ${safe(row.project)}` })
    } finally {
      submitting.delete(row.id)
      if (current?.id === row.id) select(undefined)
      refresh()
    }
  }

  const needsMore = () => current?.kind === 'runNow' && page + 1 < pages

  function turn(direction) {
    if (shown === undefined || pages < 2) return
    page = Math.max(0, Math.min(shown + (current.kind === 'runNow' ? Math.sign(direction) : direction), pages - 1))
    if (page !== shown) {
      shown = undefined
      refresh()
    }
  }

  function key(sequence) {
    const enter = ['\r', '\n', '\x1b[13u'].includes(sequence)
    const escape = sequence === '\x1b' || sequence === '\x1b[27u'
    // Legacy terminals don't report key release. Swallow a continued burst
    // across the closing frame until a different key or a pause.
    const repeated = (enter || escape) && repeatKey === enter && performance.now() < repeatUntil
    if (!enter && !escape) repeatKey = undefined
    else if (repeated || closing || (current && (shown === page || submitting.has(current.id)))) {
      repeatKey = enter
      repeatUntil = performance.now() + 650
      if (repeated) return true
    }
    if (sequence === '\x07' || sequence === '\x1b[103;5u') {
      const queue = rows.filter(pending)
      const index = queue.findIndex(row => row.id === current?.id)
      if (queue.length) select(queue[(index + 1) % queue.length])
    } else if (closing) return true
    else if (!current) return false
    else if (sequence === '\x03' || sequence === '\x1b[99;5u') select(undefined)
    else if (sequence === '\x1b[5~' || sequence === '\x1b[6~') {
      turn(sequence === '\x1b[5~' ? -1 : 1)
    } else if (enter || escape) {
      if (!enter && (offline || submitting.has(current.id))) select(undefined)
      else if (shown === page && !offline && !submitting.has(current.id)) {
        if (enter && needsMore()) turn(1)
        else decide(current, enter)
      }
    } else if (!['\x1b[D', '\x1b[C', '\x1b[A', '\x1b[B', '\t'].includes(sequence)) {
      // Ignore newlines from pasted text until the next actual frame.
      shown = undefined
    }
    return true
  }

  function overlay(lines, columns, room, content = []) {
    closing = false
    if (!current) return
    shown = undefined
    const frame = Math.min(66, columns >= 36 ? columns - 4 : columns)
    const inset = frame >= 18 ? 1 : 0
    const inner = frame - 2 - 2 * inset
    const stack = inner < width(confirmLabel + '   ' + cancelLabel)
    const footerHeight = stack ? 2 : 1
    // On short screens borrow the divider and idle rows, keeping the draft below.
    if (room < 6) room = Math.max(room, lines.length - 1)
    const maximum = Math.min(18, room >= 10 ? room - 2 : room)
    const size = maximum - footerHeight - 2
    if (inner < width(confirmLabel) || size < 1) {
      lines[0] = fit('请放大窗口', columns)
      content[0] = [{ left: 0, text: lines[0] }]
      return
    }
    if (!body || bodyWidth !== inner) {
      bodyWidth = inner
      body = details(current, inner, wrap)
    }
    // A live reply can move the avatar and change the number of available rows.
    if (capacity !== size) page = 0
    capacity = size
    pages = Math.ceil(body.length / size)
    page = Math.max(0, Math.min(page, pages - 1))
    const busy = submitting.has(current.id)
    const state = offline ? '离线' : busy ? '提交中' : '操作确认'
    const label = fit(` ${state}${pages > 1 ? ` ${page + 1}/${pages}` : ''} `, frame - 3)
    const border = text => paint('info', text)
    const column = Math.floor((columns - frame) / 2)
    const edge = border('│')
    const popup = [border('╭─' + label + '─'.repeat(frame - width(label) - 3) + '╮')]
    const fragments = [[{ left: 3, text: label.trim() }]]
    function line(text, parts = [], center = false) {
      const space = frame - 2 - width(text)
      const left = center ? Math.floor(space / 2) : inset
      fragments.push(parts.map(part => ({ ...part, left: left + 1 + part.left })))
      popup.push(edge + ' '.repeat(left) + text + ' '.repeat(space - left) + edge)
    }
    const visible = body.slice(page * size, (page + 1) * size)
    for (const { text, parts } of visible) line(text, parts)
    const height = Math.min(size, body.length + 1)
    for (let i = visible.length; i < height; i++) line('')
    const primary = needsMore() ? '[ 翻页 Enter ]' : confirmLabel
    const buttons = [paint('added', primary), paint('removed', cancelLabel)]
    const footer = stack ? buttons : [buttons.join('   ')]
    const controls = [primary, cancelLabel].map(text => ({ left: 2, text: text.slice(2, -2) }))
    if (!stack) controls[1].left += width(confirmLabel) + 3
    footer.forEach((text, i) => line(text, stack ? [controls[i]] : controls, true))
    popup.push(border('╰' + '─'.repeat(frame - 2) + '╯'))
    const top = Math.floor((room - popup.length) / 2)
    // Keep the original row, including its colors, wide characters and scrollbar.
    // Absolute column addressing overpaints only the rectangle inside the frame.
    for (const [i, text] of popup.entries()) {
      const base = lines[top + i]
      const prefix = base ? base + `\x1b[${column + 1}G` : ' '.repeat(column)
      lines[top + i] = prefix + text
      content[top + i] = fragments[i]?.map(part => ({
        ...part, left: column + part.left, base: prefix.length, origin: column,
      }))
    }
    if (!offline && !busy) shown = page
  }

  return {
    key, overlay, turn,
    get layer() { return current && `${current.id}:${page}` },
    get sending() { return Boolean(submitting.size) || rows.some(row => row.kind === 'send' && row.status === 'running') },
    get warning() { return current ? '' : warnings.values().next().value?.message },
    get retry() { return current ? undefined : warnings.values().next().value?.retry },
    retried(id) {
      if (warnings.get(id)?.retry) {
        warnings.delete(id)
        refresh()
      }
    },
    get receipt() { return current || warnings.size ? '' : receipt },
    get active() { return Boolean(current) },
    get busy() { return Boolean(current || closing || submitting.size) },
    get escapeTarget() { return (shown === page || offline || submitting.has(current?.id)) && current },
    get hint() {
      const count = rows.filter(pending).length
      return !current && count ? `Ctrl+G 待确认 ${count}` : ''
    },
    resize() { if (current) select(current) },
    setOffline(value) {
      if (Boolean(value) !== offline) shown = undefined
      offline = Boolean(value)
    },
  }
}
