import { Transform } from 'node:stream'

const graphicsPrefix = '\x1b_Gi=52418;'
const controls = /\x1b\[(<[\d;]*(?:[Mm]|(?=[\x00-\x1f]))|\d+;\d+[A-Z~])/
const graphicsReply = /([^\x00-\x1f]*)(\x1b\\|\x1b?$|(?=[\x00-\x1f]))/
const reports = new RegExp(`${controls.source}|${graphicsPrefix}${graphicsReply.source}`, 'g')

// A host OS or a Kitty disambiguation request alone cannot tell us that
// the frontend forwards Command+C. Remember only keys seen in this TUI.
export function copyShortcuts(platform = process.platform, env = process.env) {
  const remote = env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION
  let control = !remote && ['linux', 'win32'].includes(platform)
  let command = false
  return {
    get hint() {
      if (command && platform === 'darwin' && !remote) return 'Cmd+C'
      return control ? 'Ctrl+C' : ''
    },
    accept(sequence) {
      if (sequence === '\x03' || sequence === '\x1b[99;5u') control = true
      else if (sequence === '\x1b[99;9u') command = true
      else return sequence === '\x18' || sequence === '\x1b[120;5u'
      return true
    },
  }
}

// Keep partial enhanced chords across chunk boundaries. A lone Esc still
// uses the ordinary terminal timeout.
const copyPrefixes = new Set()
for (const chord of ['99;5u', '99;9u', '27;5;99~', '120;5u',
  '99;5:1u', '99;5:2u', '99;5:3u', '99;9:1u', '99;9:2u', '99;9:3u']) {
  for (let n = 0; n < chord.length; n++) copyPrefixes.add('\x1b[' + chord.slice(0, n))
}

const navigation = new Map([
  ['1;5H', 'top'], ['1;5~', 'top'], ['7;5~', 'top'],
  ['1;5F', 'bottom'], ['4;5~', 'bottom'], ['8;5~', 'bottom'],
  ['1;6A', 'previous'], ['1;6B', 'next'],
])

function wheelSteps() {
  const localMac = process.platform === 'darwin' &&
    !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY
  let last, direction
  return button => {
    const sign = button & 1 ? 1 : -1
    const now = performance.now()
    const gap = now - last
    // Local macOS and tight bursts already deliver individual lines.
    const fast = !localMac && sign === direction && gap >= 5 && gap < 100
    const lines = fast ? Math.min(6, Math.round(100 / gap)) : 1
    last = now
    direction = sign
    return sign * lines * (button & 8 ? 5 : 1)
  }
}

function mouseEvent(code, steps) {
  const match = /^<(\d+);(\d+);(\d+)[Mm]$/.exec(code)
  if (!match) return
  const [button, x, y] = match.slice(1).map(Number)
  const base = button & ~28 // Ignore Shift, Alt and Ctrl when identifying the button.
  if (base === 64 || base === 65) return { type: 'wheel', lines: steps(button), x, y }
  if (base === 0 || base === 32) {
    const type = code.endsWith('m') ? 'release' : base === 32 ? 'drag' : 'press'
    return { type, x, y }
  }
}

// Readline also listens for keypress. Consume modal keys before it can edit
// the draft, submit a line, or raise SIGINT. Paste markers may span chunks.
export function guardDecisionKeys(rl, decision, draftBreak, copy) {
  const handle = decision?.key ?? (() => false)
  let pasting = false
  function guard(text, key) {
    const sequence = key.sequence
    if (key.name === 'paste-start' || key.name === 'paste-end') {
      pasting = key.name === 'paste-start'
    } else if (pasting || (rl.input.restoring && (sequence === '\r' || sequence === '\n'))) {
      if (!handle('paste')) {
        if (sequence === '\r' || sequence === '\n') rl.write(draftBreak)
        else if (text && !/[\x00-\x1f\x7f-\x9f]/.test(text)) return
      }
    } else if (!rl.input.restoring && copy?.(sequence)) {
      // Do not deliver a copy chord to the decision or readline.
    } else if (!handle(sequence)) return
    Object.assign(key, { name: 'escape', sequence: '', ctrl: false, meta: false })
  }
  // A bare Esc is ambiguous until the terminal's escape sequence timeout.
  // Associate it with the displayed request at arrival, before any redraw.
  rl.input.isPasting = () => pasting
  if (decision) rl.input.escapeTarget = () => !pasting && decision.escapeTarget
  rl.input.prependListener('keypress', guard)
  rl.once('close', () => {
    delete rl.input.copyTarget
    delete rl.input.isPasting
    delete rl.input.escapeTarget
    rl.input.off('keypress', guard)
  })
}

export function screenInput(source) {
  const steps = wheelSteps()
  let pending = '', timer, escapeTarget, copyTarget
  function send(text) {
    // Readline splits Kitty event types and xterm modifyOtherKeys into
    // printable suffixes. Normalize presses only, dropping repeat and key-up.
    text = text.replace(/\x1b\[99;([59]):([123])u/g,
      (_, modifier, event) => event === '1' ? `\x1b[99;${modifier}u` : '')
      .replaceAll('\x1b[27;5;99~', '\x1b[99;5u')
    if (text) input.push(Buffer.from(text, 'latin1'))
  }
  function isReport() {
    return pending.startsWith('\x1b[<') || pending.startsWith(graphicsPrefix)
  }
  function flush() {
    clearTimeout(timer)
    if (pending === '\x1b' && input.escapeTarget) {
      // Emit an unambiguous Esc rather than starting a second readline timer.
      if (escapeTarget && escapeTarget === input.escapeTarget()) send('\x1b[27u')
    } else if (!isReport()) send(pending)
    pending = ''
  }
  const input = new Transform({
    transform(chunk, encoding, done) {
      // Match ASCII controls without decoding split UTF-8 characters.
      clearTimeout(timer)
      let text = pending + chunk.toString('latin1')
      const continued = pending.length
      // Kitty Enter and Esc may straddle a redraw or even a replacement dialog.
      if (continued && input.escapeTarget && escapeTarget !== input.escapeTarget())
        text = text.replace(/^\x1b\[(?:13|27)u/, '')
      if (continued && copyTarget !== input.copyTarget?.())
        text = text.replace(/^\x1b\[(?:99;[59](?::[123])?u|27;5;99~|120;5u)/, '')
      pending = ''
      let start = 0
      // A control byte can interrupt an incomplete report. Keep the byte.
      for (const match of text.matchAll(reports)) {
        const [report, code, reply, terminator] = match
        const type = navigation.get(code)
        if (code && !type && !code.startsWith('<')) continue
        send(text.slice(start, match.index))
        start = match.index + report.length
        if (reply !== undefined) {
          if (terminator === '\x1b\\') {
            if (reply === 'OK') input.emit('graphics')
          } else if (start === text.length) {
            // Keep only enough of a split reply to distinguish OK from errors.
            pending = graphicsPrefix + ('OK'.startsWith(reply) ? reply : '!') + terminator
          }
          continue
        }
        const event = type ? { type } : mouseEvent(code, steps)
        if (event) input.emit('scroll', event)
      }
      if (!pending) {
        const tail = text.slice(start)
        const escape = tail.lastIndexOf('\x1b')
        if (escape >= 0 && (graphicsPrefix.startsWith(tail.slice(escape)) || copyPrefixes.has(tail.slice(escape)))) {
          pending = tail.slice(escape)
        } else {
          pending = tail.match(/\x1b\[(?:<[\d;]{0,32}|13|27?|[1478](?:;[56]?)?)?$/)?.[0] ?? ''
        }
        send(tail.slice(0, tail.length - pending.length))
      }
      if (!continued || pending.length !== text.length) {
        escapeTarget = input.escapeTarget?.()
        copyTarget = pending && input.copyTarget?.()
      }
      // Keep incomplete decision keys here, not in readline's independent
      // escape parser, so even a slow suffix is checked against the original row.
      const decisionPrefix = input.escapeTarget && /^\x1b\[(?:13?|27?)?$/.test(pending)
      // A slow CSI suffix must not become printable text in readline.
      const copyPrefix = copyPrefixes.has(pending)
      if (pending && !decisionPrefix && !copyPrefix && !pending.startsWith('\x1b[<')) timer = setTimeout(flush, isReport() ? 250 : 50)
      done()
    },
    flush(done) {
      flush()
      done()
    },
  })
  input.setRawMode = value => source.setRawMode?.(value)
  input.dispose = () => {
    clearTimeout(timer)
    source.unpipe(input)
    input.destroy()
  }
  return source.pipe(input)
}
