import { isDeepStrictEqual } from 'node:util'

const status = {
  pending: '待确认', running: '执行中', done: '已完成', cancelled: '已取消', failed: '失败', unknown: '结果未知',
}
const stateLabel = row => row.kind === 'send' && row.status === 'done' ? '已发送' : status[row.status]
const pending = row => row.status === 'pending'
const title = row => row.kind === 'send' ? '发送消息' : '绑定项目'
// Make terminal controls and directional overrides visible, including in paths.
const safe = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
  ch => `\\u{${ch.codePointAt(0).toString(16)}}`)

function details(row) {
  const lines = [`项目  ${safe(row.project)}`, `地址  ${safe(row.address)}`, `机器  ${safe(row.machine)}`, `目录  ${safe(row.cwd)}`]
  if (row.kind === 'send') lines.push('', '消息正文')
  else if (row.previous) {
    const old = row.previous
    lines.push('', '将替换原绑定', `项目  ${safe(old.name)}`, `地址  ${old.address === null ? '未绑定' : safe(old.address)}`,
      `机器  ${safe(old.machine)}`, `目录  ${safe(old.cwd)}`)
  } else lines.push('此前未登记')
  return lines.join('\n')
}

export function terminalDecision(actions, refresh, notice, wrap, fit, paint) {
  let rows = [], current, approve, page, rendered, error, offline, body, bodyWidth
  let shownPage
  const submitting = new Set()
  let states = new Map()

  function report(row) {
    if (!pending(row) && states.get(row.id) !== row.status) {
      notice(`${title(row)} ${safe(row.project)} → ${safe(row.address)} ${stateLabel(row)}${row.result ? ' ' + safe(row.result) : ''}`)
    }
    states.set(row.id, row.status)
  }

  function select(row) {
    current = row
    body = undefined
    approve = false
    page = 0
    shownPage = undefined
    rendered = false
    error = ''
    refresh()
  }

  function update(next) {
    rows = next
    if (rows.length) {
      // Keep the last snapshot across disconnects. Avoid replaying the whole
      // completed queue on first connection.
      if (states.size) rows.forEach(report)
      else {
        const recent = rows.findLast(row => !pending(row))
        if (recent) report(recent)
      }
      states = new Map(rows.map(row => [row.id, row.status]))
    }
    if (current) {
      const row = rows.find(item => item.id === current.id)
      // Never transfer a choice to another request, even if the first vanishes.
      if (!row) select({ ...current, status: 'missing' })
      else if (!isDeepStrictEqual(row, current)) select(row)
    }
    refresh()
  }
  update(actions.value)
  actions.start(update)

  async function decide(row, choice) {
    submitting.add(row.id)
    rendered = false
    refresh()
    try {
      const result = await actions.decide(row.id, choice)
      // A subscription may already have delivered the final state.
      const latest = rows.find(item => item.id === row.id)
      if (result.id !== row.id || !latest || (!pending(latest) && latest.status !== 'running')) return
      rows = rows.map(item => item.id === row.id ? result : item)
      report(result)
      if (current?.id === row.id) select(result)
    } catch (cause) {
      const unknown = cause?.code === 'outcome_unknown'
      const latest = rows.find(item => item.id === row.id)
      if (unknown && (!latest || pending(latest) || latest.status === 'running')) {
        const warning = '结果未知，请先核对，勿重复操作'
        notice(`${title(row)} ${safe(row.project)} ${warning}`)
        if (current?.id === row.id) {
          error = warning
          approve = false
        }
      } else if (latest && pending(latest)) {
        notice(`${title(row)} ${safe(row.project)} 提交失败，请重新核对`)
        if (current?.id === row.id) {
          error = '提交失败，Ctrl+G 重看'
          approve = false
        }
      }
    } finally {
      submitting.delete(row.id)
      refresh()
    }
  }

  function key(sequence) {
    if (sequence === '\x07' || sequence === '\x1b[103;5u') select(rows.find(pending) ?? current)
    else if (!current) return false
    else if (['\x1b', '\x03', '\x1b[99;5u', '\x1b[27u'].includes(sequence)) select(undefined)
    else if (sequence === '\x1b[5~' || sequence === '\x1b[6~') {
      // Multiple keys can arrive before the next frame. Advance only from a
      // page the terminal has actually displayed, and discard the old choice.
      if (shownPage !== undefined) page = shownPage + (sequence === '\x1b[5~' ? -1 : 1)
      approve = rendered = false
    } else if (sequence === '\x1b[D' || sequence === '\x1b[C') {
      approve = sequence === '\x1b[C' && shownPage === page
      error = sequence === '\x1b[C' && shownPage !== page ? '请核对后再选择' : ''
      rendered = false
    } else if (sequence === '\r' || sequence === '\n') {
      if (rendered && !offline) decide(current, approve)
    } else if (pending(current) && !offline && !submitting.has(current.id)) {
      // An unmarked paste can include newlines. Require a fresh choice.
      error = '请用 ← → 选择'
      approve = rendered = false
    }
    return true
  }

  function panel(columns, height, banner) {
    if (!current) return
    rendered = false
    if (columns < 14 || height < 5) return [fit('Esc 返回，请放大窗口', columns)]
    const busy = submitting.has(current.id) && pending(current)
    const state = offline ? '离线' : busy ? '提交中' : stateLabel(current) ?? '请求已移除'
    const header = `${state}${columns < 18 ? ' ' : ' · '}${title(current)}`
    if (!body || bodyWidth !== columns) {
      bodyWidth = columns
      body = wrap([banner, current.result && safe(current.result), details(current)].filter(Boolean).join('\n'), columns)
      if (current.kind === 'send') {
        for (const line of (current.text ?? '').split('\n')) {
          for (const part of wrap(safe(line), columns - 2)) body.push('│ ' + part)
        }
      }
    }
    const size = height - 3
    const pages = Math.ceil(body.length / size)
    page = Math.max(0, Math.min(page, pages - 1))
    const lines = [paint('warning', fit(header, columns)), ...body.slice(page * size, (page + 1) * size)]
    while (lines.length < height - 2) lines.push('')
    const enabled = pending(current) && !busy && !offline
    shownPage = page
    const last = page === pages - 1
    const choice = approve ? ' 取消  [确认]' : '[取消]  确认 '
    const next = rows.some(row => pending(row) && row.id !== current.id)
    let help = next ? 'Ctrl+G 下一项' : 'Esc 返回聊天'
    if (enabled) {
      rendered = !error && (!approve || last)
      help = last ? `${choice}  ← → 选择 · Enter 提交`
        : approve ? 'PgDn 翻至末页再确认' : '[取消]  PgDn 翻至末页可确认'
    }
    const hint = pages === 1 ? 'Esc 返回' : columns < 28 ? 'Esc PgDn' : 'PgUp/PgDn · Esc 返回'
    const reference = columns >= 52 ? `  ·  #${safe(current.id).slice(0, 8)}` : ''
    lines.push(paint('info', fit(`${page + 1}/${pages} ${hint}${reference}`, columns)))
    lines.push(paint('warning', fit(error || help, columns)))
    return lines
  }

  return {
    key, panel,
    get active() { return Boolean(current) },
    get hint() {
      const count = rows.filter(pending).length
      return count ? `Ctrl+G 待确认 ${count}` : ''
    },
    resize() { if (current) select(current) },
    setOffline(value) {
      if (value && !offline && current) select(current)
      offline = value
    },
  }
}
