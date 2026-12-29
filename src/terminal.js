import { clearLine, clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { chatScreen, draftBreak } from './terminal-screen.js'

const show = (value, print = console.log) => print(JSON.stringify(value, null, 2))
const commands = new Map(Object.entries({
  self: () => ({}), projects: () => ({}), discover: () => ({}),
  register: (project, machine, ...path) => ({ project, machine, cwd: path.join(' ') }),
  adopt: (project, address) => ({ project, address }),
  start: project => ({ project }),
  send: (project, ...text) => ({ project, text: text.join(' ') }),
  subscriptions: () => ({}),
  subscribe: (project, topic, kind = 'info') => ({ project, topic, kind }),
  unsubscribe: (project, topic) => ({ project, topic }),
  emit: (project, topic, id, ...body) => ({ project, topic, id, body: body.join(' ') }),
  timers: () => ({}), cancel: id => ({ id: Number(id) }), tick: () => ({}),
  at: (project, iso, ...body) => ({ project, iso, body: body.join(' ') }),
  every: (project, seconds, ...body) => ({ project, periodMs: Number(seconds) * 1000, body: body.join(' ') }),
  pending: () => ({}),
}))

async function execute(client, command, args, interactive = false, print = console.log) {
  if (commands.has(command)) return show(await client.call(command, commands.get(command)(...args)), print)
  if (command === 'inbox') return show(await client.call('recent'), print)
  if (command === 'reply') {
    await client.call('reply', { id: Number(args[0]), body: args.slice(1).join(' ') })
    if (interactive) print('已保存，等待 Lead 读取。')
    return
  }
  if (command === 'help') {
    print([...commands.keys(), 'brief', 'status', 'inbox', 'reply', 'abort', 'help', 'quit'].map(c => '/' + c).join('  '))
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
  else throw Error('用法 node neruko.js chat|ask|brief|status|report|inbox|reply|replies|host|stop|serve|watch|' + [...commands.keys()].join('|'))
  if (receipt.empty) return print('没有待你拍板的事。')
  if (!interactive || !process.stdin.isTTY) print((await client.wait(receipt.submissionId)).text)
}

async function readLines(client, rl, print) {
  for await (const input of rl) {
    const line = (print ? input.replaceAll(draftBreak, '\n') : input).trim()
    if (line === '/quit') break
    if (line) {
      const [command, ...args] = line.startsWith('/') ? line.slice(1).split(/\s+/) : ['ask', line]
      try { await execute(client, command, args, true, print) } catch (error) { (print ?? console.error)(error.message) }
    }
    if (!print && process.stdin.isTTY && !rl.closed) rl.prompt()
  }
}

function observe(rl, conversation, inbox, paint) {
  const userLabel = paint('user', '>')
  const nerukoLabel = paint('neruko', 'Neruko:')
  // Readline has echoed the submitted line and advanced one row. Only the
  // subscription should leave a permanent copy, even for identical questions.
  if (rl.terminal) rl.on('line', input => {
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
    cursorTo(process.stdout, 0)
    clearLine(process.stdout, 0)
  }
  function render({ entries, running, partial, queued, failed }) {
    if (rl.closed) return
    const fresh = entries.filter(entry => !seen.has(entry.id))
    seen = new Set(entries.map(entry => entry.id))
    const notifyFailure = failed && !wasFailed
    wasFailed = failed
    // Keep streaming text in the prompt. Only committed entries enter the scrollback.
    const preview = partial?.slice(-32).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    const progress = running ? `${nerukoLabel} ${preview || paint('info', '回答中…')}  ` : ''
    const queue = queued ? paint('warning', `排队 ${queued}`) + '  ' : ''
    const next = progress + queue + userLabel + ' '
    if (!fresh.length && !notifyFailure && prompt === next) return
    if (prompt && (fresh.length || notifyFailure)) clearPrompt()
    for (const entry of fresh) {
      const text = entry.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
      const user = entry.role === 'user'
      const body = text.replace(/\n+$/, '')
      console.log(user ? body : `${nerukoLabel} ${body}\n`)
    }
    if (notifyFailure) console.log(paint('error', '本次回答失败。') + '\n')
    prompt = next
    rl.setPrompt(prompt)
    rl.prompt(true)
  }
  render(conversation.value)
  conversation.start(render)
  let pending = new Set(inbox.value.map(item => item.id))
  inbox.start(items => {
    if (rl.closed) return
    const fresh = items.filter(item => !pending.has(item.id)).length
    const changed = fresh || pending.size !== items.length
    pending = new Set(items.map(item => item.id))
    if (!changed) return
    clearPrompt()
    console.log(paint('warning', fresh ? `新增 ${fresh} 件待决，输入 /brief 查看。` : `还有 ${pending.size} 件待决。`))
    rl.prompt(true)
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
  rl.on('SIGINT', interrupt)
  rl.input.on('keypress', keypress)
  rl.once('close', () => {
    rl.off('SIGINT', interrupt)
    rl.input.off('keypress', keypress)
  })
}

async function chat(client, getTheme) {
  let conversation, inbox, rl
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
    const header = count => opening(count, theme, paint)
    let print
    if (full) {
      rl = createInterface({ input: process.stdin, terminal: true, prompt: '' })
      print = chatScreen(rl, conversation, inbox, paint, header, theme?.bubbles)
    } else {
      console.log(header(pending.length))
      rl = createInterface({ input: process.stdin, output: process.stdout })
      if (!conversation) return await readLines(client, rl)
      observe(rl, conversation, inbox, paint)
    }
    if (rl.terminal) handleInterrupts(rl)
    const disconnect = Promise.race([conversation.closed, inbox.closed]).then(() => {
      throw Error('连接已断开，请重新运行 chat 重连。')
    })
    await Promise.race([readLines(client, rl, print), disconnect])
  } finally {
    rl?.close()
    if (rl) process.stdin.pause()
    conversation?.stop()
    inbox?.stop()
  }
}

export async function runTerminal(client, command = 'chat', args = [], getTheme) {
  switch (command) {
    case 'chat': return chat(client, getTheme)
    case 'report': return console.log(await client.call('report', { lead: args[0], kind: args[1], body: args.slice(2).join(' ') }))
    case 'replies': return show(await client.call('replies', { lead: args[0] }))
    default: return execute(client, command, args)
  }
}
