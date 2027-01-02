import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

const blocked = reason => ({ status: 'blocked', reason })

function environment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HC_|HERDR_|NERUKO_|PI_|TMUX|TERM_PROGRAM|PWD$|OLDPWD$)/.test(key)))
  env.PATH = [join(homedir(), '.pi/agent/bin'), dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter)
  return env
}

function validArgument(argument, day) {
  if (argument === '') return true
  if (typeof argument !== 'string' || argument !== day || !/^\d{4}-\d{2}-\d{2}$/.test(argument)) return false
  const date = new Date(argument)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === argument
}

// Pi 1.12 substitutes once. With at most one argument, only slices including $1 have a value.
function expand(body, argument) {
  return body.replace(/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_, target, fallback, start, length, simple) => {
      if (start) return Number(start) <= 1 && (length === undefined || Number(length) > 0) ? argument : ''
      const key = target ?? simple
      const value = key === '@' || key === 'ARGUMENTS' || Number(key) === 1 ? argument : ''
      return value || fallback || ''
    })
}

// Pi caches templates at startup. Never send to a process with an outdated copy.
function template(path, argument) {
  if (realpathSync(path) !== path) return
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const end = raw.startsWith('---') ? raw.indexOf('\n---', 3) : -1
  const source = end < 0 ? raw : raw.slice(end + 4)
  const body = expand(source, argument).trim()
  if (argument && (!body.includes(argument) || body === expand(source, '').trim())) return
  if (!body || body === '/daily-note' || body === `/daily-note ${argument}`) return
  return { hash: createHash('sha256').update(raw).digest('hex'), body }
}

function matches(message, expected) {
  const content = message?.content
  const text = Array.isArray(content) && content.length === 1 && content[0].type === 'text'
    ? content[0].text : content
  return message?.role === 'user' && typeof text === 'string' && text.trim() === expected
}

// Session events have no request ID. Only accept one contiguous run on this pipe.
function observe(expected) {
  let started = false, expanded = false, ended = false, stopped = false, failed = false
  const tools = new Set()
  return event => {
    switch (event.type) {
      case 'agent_start':
        if (started) throw Error()
        started = true
        break
      case 'message_end':
        if (event.message.role === 'user') {
          if (!started || expanded || !matches(event.message, expected)) throw Error()
          expanded = true
        }
        if (event.message.role === 'assistant') {
          if (!expanded || ended) throw Error()
          if (!event.message.stopReason) throw Error()
          stopped = event.message.stopReason === 'stop'
          if (event.message.errorMessage || (!stopped && event.message.stopReason !== 'toolUse')) failed = true
        }
        if (event.message.role === 'toolResult') {
          if (typeof event.message.isError !== 'boolean') throw Error()
          if (event.message.isError) failed = true
        }
        break
      case 'tool_execution_start':
        if (!event.toolCallId || tools.has(event.toolCallId)) throw Error()
        tools.add(event.toolCallId)
        break
      case 'tool_execution_end':
        if (typeof event.isError !== 'boolean') throw Error()
        if (!tools.delete(event.toolCallId) && !event.isError) throw Error()
        if (event.isError) failed = true
        break
      case 'agent_end': {
        const messages = event.messages
        const users = messages.filter(m => m.role === 'user')
        if (!expanded || ended || event.willRetry !== false || users.length !== 1 || !matches(users[0], expected)) throw Error()
        ended = true
        const final = messages.at(-1)
        if (tools.size || final.role !== 'assistant' || !final.stopReason ||
            messages.some(m => m.role === 'toolResult' && typeof m.isError !== 'boolean')) throw Error()
        if (!failed && (!stopped || final.stopReason !== 'stop')) throw Error()
        if (messages.some(m => m.role === 'toolResult' && m.isError || m.errorMessage)) failed = true
        break
      }
      case 'agent_settled':
        if (!ended || typeof event.aborted !== 'boolean') throw Error()
        return !failed && event.aborted === false
    }
  }
}

function connect(spawnPi, cwd, path) {
  const child = spawnPi('pi', ['--mode', 'rpc', '--no-session', '--no-approve', '--no-extensions',
    '--no-context-files', '--no-skills', '--no-mcp', '--no-prompt-templates', '--prompt-template', path], {
    cwd, env: environment(), stdio: ['pipe', 'pipe', 'ignore'],
  })
  const exit = Promise.withResolvers()
  let buffer = '', sequence = 0, pending, closed = false, active = false, exited = false
  function close() {
    closed = true
    pending?.reject(Error())
    pending = undefined
    // Pi 1.12 aborts active work on EOF. Keep draining a retired pipe until settled.
    if (!active && !child.stdin.writableEnded) child.stdin.end()
  }
  function gone() {
    exited = true
    exit.resolve()
    active = false
    close()
  }
  for (const stream of [child, child.stdin, child.stdout]) stream.on('error', close)
  child.once('exit', gone)
  child.once('close', gone)
  child.stdout.once('end', close)
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      try {
        const event = JSON.parse(line)
        if (event.type === 'agent_start' || event.type === 'message_start' ||
            event.command === 'get_state' && event.data?.isStreaming === true) active = true
        if (event.type === 'agent_settled' || event.command === 'get_state' && event.data?.isStreaming === false) active = false
        if (closed) { close(); continue }
        if (event.type === 'response') {
          if (!pending || pending.id !== event.id || pending.type !== event.command || pending.received) throw Error()
          if (event.success !== true || pending.observe && event.data?.disposition !== 'started') {
            if (event.success === false || event.data?.disposition === 'handled') active = false
            throw Error()
          }
          pending.received = true
          pending.data = event.data
        } else if (pending?.observe) {
          const outcome = pending.observe(event)
          if (outcome !== undefined) pending.outcome = outcome
        } else if (event.type === 'agent_start' || event.type === 'message_start') throw Error()
        if (pending?.received && (!pending.observe || pending.outcome !== undefined)) {
          pending.resolve(pending.observe ? pending.outcome : pending.data)
          pending = undefined
        }
      } catch { close() }
    }
  })
  function alive() {
    return !closed && Number.isSafeInteger(child.pid) && child.pid > 0 && child.stdin.writable
  }
  function request(type, body, observer) {
    return new Promise((resolve, reject) => {
      if (!alive() || pending) throw Error()
      const id = String(++sequence)
      pending = { id, type, observe: observer, resolve, reject }
      if (observer) active = true
      child.stdin.write(JSON.stringify({ id, type, ...body }) + '\n')
    })
  }
  async function waitForExit() {
    let timer
    try {
      await Promise.race([exit.promise, new Promise(resolve => { timer = setTimeout(resolve, 3000) })])
    } finally { clearTimeout(timer) }
  }
  return { pid: child.pid, alive, request, close, exited: () => exited, waitForExit }
}

function idle(state, session) {
  return typeof state.sessionId === 'string' && !!state.sessionId.trim() && !state.sessionFile &&
    (!session || session === state.sessionId) && state.isStreaming === false && state.isCompacting === false &&
    state.pendingMessageCount === 0 && Number.isSafeInteger(state.messageCount) && state.messageCount >= 0
}

export function dailyLead({ spawnPi = spawn, timeout = 30 * 60_000 } = {}) {
  let rpc, directory, hash, session, sentDay, busy = false, closed = false
  function close() {
    closed = true
    if (!busy) rpc?.close()
  }
  async function run({ cwd, day, command, argument = '', signal, beforeSend }) {
    if (closed || busy || signal?.aborted || sentDay === day || !day || command !== '/daily-note' ||
        !validArgument(argument, day) ||
        typeof cwd !== 'string' || !isAbsolute(cwd) || typeof beforeSend !== 'function') return blocked('unavailable')
    busy = true
    let sent = false
    const interrupt = () => rpc?.close()
    const timer = setTimeout(interrupt, timeout)
    signal?.addEventListener('abort', interrupt, { once: true })
    try {
      if (rpc?.exited()) {
        rpc = session = undefined
      }
      const root = realpathSync(cwd)
      const path = join(root, '.pi/prompts/daily-note.md')
      const prompt = template(path, argument)
      if (!prompt || (rpc && (directory !== root || hash !== prompt.hash))) return blocked('template')
      if (!rpc) {
        directory = root
        hash = prompt.hash
        rpc = connect(spawnPi, root, path)
      }
      let state = await rpc.request('get_state')
      if (!idle(state, session)) return blocked('identity')
      if (sentDay && session) {
        const result = await rpc.request('new_session')
        if (result.cancelled !== false) return blocked('session')
        state = await rpc.request('get_state')
        if (!idle(state) || state.sessionId === session) return blocked('session')
        sentDay = undefined
      }
      session = state.sessionId
      if (state.messageCount !== 0) return blocked('session')
      const { commands } = await rpc.request('get_commands')
      const candidates = commands.filter(c => c.name === 'daily-note')
      const info = candidates[0]?.sourceInfo
      if (candidates.length !== 1 || candidates[0].source !== 'prompt' || info?.scope !== 'project' ||
          info.path !== path || info.source !== 'local' || info.origin !== 'top-level') return blocked('template')
      state = await rpc.request('get_state')
      if (!idle(state, session) || state.messageCount !== 0 || !rpc.alive() || closed || signal?.aborted ||
          template(path, argument)?.hash !== hash) return blocked('identity')
      if (beforeSend({ pid: rpc.pid, session }) !== true || closed || signal?.aborted || !rpc.alive()) return blocked('cancelled')
      sent = true
      sentDay = day
      const message = argument ? `${command} ${argument}` : command
      const ok = await rpc.request('prompt', { message }, observe(prompt.body))
      const final = await rpc.request('get_state')
      if (!idle(final, session) || !rpc.alive() || final.messageCount < 2) throw Error()
      return ok ? { status: 'completed', reason: 'settled' } : { status: 'failed', reason: 'run_error' }
    } catch {
      if (!sent) return blocked('unavailable')
      close()
      return { status: 'unknown', reason: 'unconfirmed' }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', interrupt)
      busy = false
      if (closed) rpc?.close()
    }
  }
  return { run, close, exited: () => !rpc || rpc.exited(), waitForExit: () => rpc?.waitForExit() }
}
