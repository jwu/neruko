import { clearLine, clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { versionStatus } from './terminal-version.js'
import { watchBriefs } from './terminal-notifications.js'
import { timeline } from './timeline.js'
import { screenInput } from './terminal-input.js'
import { chatScreen, draftBreak, activityIndicator } from './terminal-screen.js'

const show = (value, print = console.log) => print(JSON.stringify(value, null, 2))
const commands = new Map(Object.entries({
  self: () => ({}), projects: () => ({}), discover: address => address === undefined ? {} : { address },
  register: (project, machine, ...path) => ({ project, machine, cwd: path.join(' ') }),
  adopt: (project, address) => address === undefined ? { project } : { project, address },
  start: project => ({ project }),
  send: (project, ...text) => ({ project, text: text.join(' ') }),
  plans: () => ({}),
  runs: () => ({}),
  subscriptions: () => ({}),
  subscribe: (project, topic, kind = 'info') => ({ project, topic, kind }),
  unsubscribe: (project, topic) => ({ project, topic }),
  emit: (project, topic, id, ...body) => ({ project, topic, id, body: body.join(' ') }),
  timers: () => ({}), cancel: id => ({ id: Number(id) }), tick: () => ({}),
  at: (project, iso, ...body) => ({ project, iso, body: body.join(' ') }),
  every: (project, seconds, ...body) => ({ project, periodMs: Number(seconds) * 1000, body: body.join(' ') }),
  pending: () => ({}),
}))

async function execute(client, command, args, interactive = false, print = console.log, quietSend = false) {
  if (interactive && ['send', 'adopt', 'register', 'start'].includes(command)) {
    const result = await client.call('terminalAction', { kind: command, ...commands.get(command)(...args) })
    if (result?.status === 'pending') {
      if (print === console.log) print('请在全屏终端按 Ctrl+G 核对并决定。')
      return
    }
    if (result?.submissionId || (quietSend && result?.sent)) return
    return show(result, print)
  }
  if (commands.has(command)) return show(await client.call(command, commands.get(command)(...args)), print)
  if (command === 'inbox') return show(await client.call('recent'), print)
  if (command === 'reply') {
    await client.call('reply', { id: Number(args[0]), body: args.slice(1).join(' ') })
    if (interactive) print('已保存，等待 Lead 读取。')
    return
  }
  if (command === 'help') {
    print([...commands.keys(), 'brief', 'status', 'inbox', 'reply', 'abort', 'version', 'help', 'quit'].map(c => '/' + c).join('  '))
    return
  }
  if (command === 'abort') {
    await client.call('abortConversation')
    return
  }
  let receipt
  if (command === 'brief' || command === 'status') receipt = await client.call(command)
  else if (command === 'ask') receipt = await client.submit({ text: args.join(' ').trim() })
  else if (interactive) throw Error('未知命令，输入 /help 查看')
  else throw Error('用法 node neruko.js chat|ask|brief|status|record-project|run-check|run-now|run-result|daily-enable|daily-disable|report|report-once|queue|delivery|retry|readReport|inbox|reply|replies|host|stop|serve|watch|' + [...commands.keys()].join('|'))
  if (receipt.empty) return print('没有待你拍板的事。')
  if (!interactive || !process.stdin.isTTY) print((await client.wait(receipt.submissionId)).text)
}

// Consume Enter before readline clears the draft and the screen follows the tail.
function guardSubmission(rl, client) {
  function guard(_, key) {
    if (client.current || key?.meta || !['return', 'enter'].includes(key?.name)) return
    if (!['/quit', '/version'].includes(rl.line.trim())) key.name = 'escape'
  }
  rl.input.prependListener('keypress', guard)
  rl.once('close', () => rl.input.off('keypress', guard))
}

function redrawPrompt(rl) {
  rl.prompt(true)
  // Dumb terminals only print the prompt. Readline retains the line internally.
  if (process.env.TERM === 'dumb' && rl.terminal && rl.output) rl.output.write(rl.line)
}

async function readLines(client, rl, print, versions, activity) {
  // Pin each line to the connection at Enter, even while awaiting a prior call.
  const sources = []
  if ('current' in client) rl.on('line', () => sources.push(client.current))
  for await (const input of rl) {
    const source = 'current' in client ? sources.shift() : client
    const line = (print ? input.replaceAll(draftBreak, '\n') : input).trim()
    if (line === '/quit') break
    if (activity) activity.busy = true
    if (line === '/version') (print ?? console.log)(await versions.describe())
    else if (line && source) {
      const [command, ...args] = line.startsWith('/') ? line.slice(1).split(/\s+/) : ['ask', line]
      const delivery = (command === 'send' || command === 'ask') && activity?.delivery
      if (delivery) delivery(true, line)
      try {
        await execute(source, command, args, true, print, Boolean(delivery))
        if (delivery) delivery(false, line)
      } catch (error) {
        if (delivery) delivery(false, line, error)
        else (print ?? console.error)(error.message)
      }
    }
    if (activity) activity.busy = false
    if (!print && process.stdin.isTTY && !rl.closed) redrawPrompt(rl)
  }
}

function observe(rl, conversation, inbox, paint, client) {
  const userLabel = paint('user', '>')
  const nerukoLabel = paint('neruko', 'Neruko:')
  // Readline has echoed the submitted line and advanced one row. Only the
  // subscription should leave a permanent copy, even for identical questions.
  const dumb = process.env.TERM === 'dumb'
  if (rl.terminal && rl.output && !dumb) rl.on('line', input => {
    const line = input.trim()
    if (!line || (line.startsWith('/') && !/^\/(ask|brief|status)(?:\s|$)/.test(line))) return
    const current = rl.getPrompt()
    // Measure wrapped input with readline's own ANSI and CJK width rules.
    rl.setPrompt(current + input)
    const { rows } = rl.getCursorPos()
    rl.setPrompt(current)
    moveCursor(rl.output, 0, -1 - rows)
    cursorTo(rl.output, 0)
    clearScreenDown(rl.output)
  })
  let seen = new Set()
  let wasFailed = false
  let prompt
  function clearPrompt() {
    if (!rl.output) return
    if (dumb) return rl.output.write('\n')
    if (rl.terminal && rl.getCursorPos().rows) {
      // Let readline erase all wrapped rows and reset its vertical offset.
      const { line, cursor } = rl
      rl.line = ''
      rl.cursor = 0
      rl.setPrompt('')
      rl.prompt(true)
      rl.setPrompt(prompt)
      rl.line = line
      rl.cursor = cursor
      return
    }
    cursorTo(rl.output, 0)
    clearLine(rl.output, 0)
  }
  let view = conversation.value
  const thinking = activityIndicator(rl, () => drawPrompt())
  function drawPrompt(force = false) {
    if (rl.closed) return
    const { running, partial, queued } = view
    // Keep streaming text in the prompt. Only committed entries enter the scrollback.
    const preview = partial?.slice(-32).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    const waiting = thinking(view.offline ? {} : view, process.stdout.columns || 80)
    const progress = running && (preview || waiting) ? `${nerukoLabel} ${preview || paint('info', waiting)}  ` : ''
    const queue = queued ? paint('warning', `排队 ${queued}`) + '  ' : ''
    const status = view.offline ? paint('warning', '连接已断开，正在重连。可编辑，恢复后按 Enter 发送，/quit 退出。') : progress + queue
    const next = status + userLabel + ' '
    if (!force && prompt === next) return
    if (dumb && prompt && !force) clearPrompt()
    prompt = next
    rl.setPrompt(prompt)
    redrawPrompt(rl)
  }
  function render(nextView) {
    if (rl.closed) return
    if (!rl.output && view.offline !== nextView.offline) console.log(nextView.offline ? '连接已断开，正在重连。' : '已恢复连接。')
    view = nextView
    const { entries, failed } = view
    const fresh = entries.filter(entry => !seen.has(entry.id))
    seen = new Set(entries.map(entry => entry.id))
    const notifyFailure = failed && !wasFailed
    wasFailed = failed
    const changed = fresh.length > 0 || notifyFailure
    if (prompt && changed) clearPrompt()
    for (const entry of fresh) {
      const text = entry.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
      const user = entry.role === 'user'
      const body = text.replace(/\n+$/, '')
      console.log(user ? body : `${nerukoLabel} ${body}\n`)
    }
    if (notifyFailure) console.log(paint('error', '本次回答失败。') + '\n')
    drawPrompt(changed)
  }
  render(conversation.value)
  conversation.start(render)
  let pending = new Set(inbox.value.map(item => item.id))
  let announced = []
  watchBriefs(client, rl, (lines, rows, acknowledge) => {
    if (!lines.length) return
    announced = announced.concat(rows.map(row => row.reportId)).slice(-20)
    clearPrompt()
    console.log(lines.join('\n'))
    redrawPrompt(rl)
    acknowledge()
  })
  function notify(text) {
    clearPrompt()
    console.log(paint('warning', text))
    redrawPrompt(rl)
  }
  inbox.start(items => {
    if (rl.closed) return
    const fresh = items.filter(item => !pending.has(item.id))
    const changed = pending.size !== items.length
    pending = new Set(items.map(item => item.id))
    if (!fresh.length) {
      if (changed) notify(`还有 ${pending.size} 件待决。`)
      return
    }
    // Inbox and notification snapshots for the same ask may arrive in either order.
    function announce() {
      if (rl.closed) return
      const count = fresh.filter(item => !(item.taskEvent && client?.watchNotifications) && !announced.includes(item.id)).length
      if (count) notify(`新增 ${count} 件待决，输入 /brief 查看。`)
    }
    if (client?.watchNotifications) setImmediate(announce)
    else announce()
  })
}

function opening(pending, theme, paint) {
  const commands = ['/brief', '/status', '/projects', '/timers', '/help', '/quit']
  const count = `${pending} 件待决`
  const title = `${paint('neruko', 'Neruko')} · ${paint(pending ? 'warning' : 'info', count)}`
  if (!theme?.logo) return `${title}   ${commands.join('  ')}`

  const columns = process.stdout.columns || 80
  const center = (line, width = line.length) => ' '.repeat(Math.max(0, Math.floor((columns - width) / 2))) + line
  const cat = ['/\\_/\\', '( -.- )', '> ^ <'].map(line => center(line)).join('\n')
  // Measure the unstyled label. Each Chinese character occupies two columns.
  const titleWidth = `Neruko · ${count}`.replace(/[件待决]/g, '  ').length
  const lines = [paint('logo', cat), center(title, titleWidth)]
  let row = ''
  for (const command of commands) {
    if (row && row.length + 2 + command.length > columns) {
      lines.push(center(row))
      row = ''
    }
    row += (row ? '  ' : '') + command
  }
  return [...lines, center(row), ''].join('\n')
}

function handleInterrupts(rl) {
  let last = -Infinity
  function interrupt() {
    const now = Date.now()
    if (now - last < 500) return rl.close()
    last = now
    rl.line = ''
    rl.cursor = 0
    if (rl.output) rl.prompt(true)
  }
  function keypress(_, key) {
    // Readline already raised SIGINT for ETX, but not for Kitty's CSI u.
    if (key?.sequence === '\x03') return
    if (key?.sequence === '\x1b[99;5u') interrupt()
    else last = -Infinity
  }
  function cancelInterrupt() { last = -Infinity }
  rl.input.on('scroll', cancelInterrupt)
  rl.on('SIGINT', interrupt)
  rl.input.on('keypress', keypress)
  rl.once('close', () => {
    rl.input.off('scroll', cancelInterrupt)
    rl.off('SIGINT', interrupt)
    rl.input.off('keypress', keypress)
  })
}

async function chat(client, getTheme, preview, update) {
  const versions = versionStatus(client)
  const activity = { busy: false }
  let conversation, inbox, actions, rl, input
  try {
    if (process.stdin.isTTY) {
      try {
        conversation = await client.watchConversation()
        inbox = await client.watchInbox()
      } catch {
        throw Error('订阅失败，请重新运行 chat 重连。')
      }
    }
    const pending = inbox ? inbox.value : await client.call('pending')
    const theme = conversation && process.stdout.isTTY ? getTheme?.() : undefined
    const paint = theme?.paint ?? ((_, text) => text)
    const full = conversation && process.stdout.isTTY && process.stdout.rows && process.stdout.columns && process.env.TERM !== 'dumb'
    const banner = preview ? `PREVIEW ${preview.replace(/[^a-zA-Z0-9 ._-]/g, '')}` : ''
    const header = count => opening(count, theme, paint)
    let print
    if (full) {
      if (!preview) client.watchAgentCount?.()
      if (!preview && client.watchActions) {
        actions = await client.watchActions()
        actions.decide = (id, approve) => client.decideAction(id, approve)
      }
      if (client.history && conversation.value.before !== undefined) {
        conversation = timeline(conversation, client.history)
      }
      const saved = update?.state
      input = screenInput(process.stdin)
      rl = createInterface({ input, terminal: true, prompt: '' })
      if (saved) {
        rl.line = saved.draft
        rl.cursor = saved.cursor
      }
      print = chatScreen(rl, conversation, inbox, paint, header, theme, banner, actions, preview ? undefined : client,
        { versions: preview ? undefined : versions, update, activity })
    } else {
      if (banner) console.log(paint('warning', banner))
      console.log(header(pending.length))
      // Keep drafts out of redirected output, even during a prompt refresh.
      const redirected = 'current' in client && !process.stdout.isTTY
      const output = redirected ? (process.stderr.isTTY ? process.stderr : undefined) : process.stdout
      rl = createInterface({ input: process.stdin, output, terminal: redirected || process.stdout.isTTY })
      if (!conversation) return await readLines(client, rl, undefined, versions)
      observe(rl, conversation, inbox, paint, preview ? undefined : client)
    }
    if ('current' in client) guardSubmission(rl, client)
    if (rl.terminal) handleInterrupts(rl)
    const disconnect = Promise.race([conversation.closed, inbox.closed]).then(error => {
      if (error && 'current' in client) throw error
      throw Error('连接已断开，请重新运行 chat 重连。')
    })
    const reading = readLines(client, rl, print, versions, activity)
    update?.ready()
    await Promise.race([reading, disconnect])
  } finally {
    versions.stop()
    rl?.close()
    input?.dispose()
    if (rl) process.stdin.pause()
    conversation?.stop()
    inbox?.stop()
    actions?.stop()
  }
}

export async function runTerminal(client, command = 'chat', args = [], getTheme, preview = '', update) {
  switch (command) {
    case 'chat': return chat(client, getTheme, preview, update)
    case 'record-project':
      if (args.length !== 3) throw Error('用法 record-project <项目> <机器> <绝对目录>')
      return show(await client.call('recordProject', { project: args[0], machine: args[1], cwd: args[2] }))
    case 'run-check':
      if (args.length < 2 || args.length > 3) throw Error('用法 run-check work /daily-note [日期]')
      return show(await client.call('runCheck', { project: args[0], command: args[1], argument: args[2] ?? '' }))
    case 'run-now': {
      const [project, command, ...rest] = args
      const argument = rest[0] === '--confirm-date' ? '' : rest.shift()
      if (rest.length !== 5 || rest[0] !== '--confirm-date' || rest[2] !== '--confirm-path' || rest[4] !== '--confirm-update')
        throw Error('用法 run-now work /daily-note [日期] --confirm-date YYYY-MM-DD --confirm-path <真实目录> --confirm-update')
      return show(await client.call('runNow', { project, command, argument,
        confirmDate: rest[1], confirmPath: rest[3], confirmUpdate: true }))
    }
    case 'run-result':
      if (args.length !== 1) throw Error('用法 run-result <运行编号>')
      return show(await client.call('runResult', { runId: args[0] }))
    case 'daily-enable':
      if (args.length !== 5 || args[3] !== '--confirm-path')
        throw Error('用法 daily-enable work 23:50 /daily-note --confirm-path <登记的绝对目录>')
      return show(await client.call('enableDaily', { project: args[0], time: args[1], command: args[2], confirmPath: args[4] }))
    case 'daily-disable':
      if (args.length !== 1) throw Error('用法 daily-disable <计划编号>')
      return show(await client.call('disableDaily', { id: Number(args[0]) }))
    case 'queue': return show(await client.call('queue', {}))
    case 'delivery': case 'retry': case 'readReport':
      return show(await client.call(command, { id: Number(args[0]) }))
    case 'report-once':
    case 'report': {
      const terminal = process.env.HC_TERMINAL_ID
      return console.log(await client.call('report', { lead: args[0], kind: args[1], body: args.slice(command === 'report' ? 2 : 3).join(' '),
        ...(command === 'report-once' && { event: args[2] }),
        ...(terminal && { terminal }) }))
    }
    case 'replies': return show(await client.call('replies', { lead: args[0] }))
    default: return execute(client, command, args)
  }
}
