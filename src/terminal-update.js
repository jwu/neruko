import { fork } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { deployedVersion, releasePath, runningVersion } from './version.js'

const childFlag = '--neruko-terminal'

// Older releases don't understand the handshake and could launch their own Host.
function entry(sha) {
  const dir = releasePath(sha)
  if (!dir) return null
  const file = join(dir, 'neruko.js')
  try {
    for (const path of [file, join(dir, 'src/terminal-update.js')]) {
      if (realpathSync(path) !== path || !statSync(path).isFile()) return null
    }
    return file
  } catch { return null }
}

function identity(dir) {
  const { dev, ino } = statSync(dir, { bigint: true })
  return `${dev}:${ino}`
}

export function terminalHome(dir) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.env.NERUKO_HOME ||
      !runningVersion || runningVersion !== deployedVersion() || !entry(runningVersion)) return null
  const path = realpathSync(dir)
  return { path, id: identity(path) }
}

export function terminalChild(args) {
  return process.send && args[0] === childFlag
}

export async function receiveUpdate() {
  process.once('disconnect', () => process.exit(1))
  const [{ sha, state, failed, previous, home }] = await once(process, 'message')
  process.channel.unref()
  if (!runningVersion || sha !== runningVersion || !process.stdin.isTTY || !process.stdout.isTTY ||
      (previous && sha !== deployedVersion())) throw Error('无法确认终端版本')
  if (realpathSync(home.path) !== home.path || identity(home.path) !== home.id)
    throw Error('Host 数据目录已改变')
  let ready = false, requested = false
  return {
    state, previous, blocked: previous ? null : failed.at(-1) ?? null,
    ready() {
      if (!ready) process.send({ ready: sha })
      ready = true
    },
    request(target, state) {
      if (!ready || requested || !process.connected || target === sha || failed.includes(target) ||
          target !== deployedVersion() || !entry(target)) return false
      requested = true
      process.send({ target, state })
      return true
    },
  }
}

// Wait for close (including IPC drain) before giving stdin to another process.
function runChild(file, start, args, timeout) {
  return new Promise(resolve => {
    let child, ready = false, request, stopped, timer, expired = false
    try {
      child = fork(file, ['chat', childFlag, ...args], {
        stdio: 'inherit', execArgv: [], env: { ...process.env, NERUKO_HOME: start.home.path },
      })
    } catch { return resolve({ code: 1 }) }
    function stop(signal) {
      stopped = signal
      child.kill(signal)
    }
    const signals = ['SIGINT', 'SIGHUP', 'SIGTERM']
    for (const signal of signals) process.on(signal, stop)
    if (timeout) timer = setTimeout(() => {
      expired = true
      child.kill('SIGTERM')
      timer = setTimeout(() => child.kill('SIGKILL'), 1000)
    }, timeout)
    child.on('message', message => {
      if (expired || stopped) return
      if (message?.ready === start.sha) {
        clearTimeout(timer)
        ready = true
      } else if (ready && message?.target && !request) request = message
    })
    // Spawn errors also emit close. Only that event may release the terminal.
    child.once('error', () => { if (child.connected) child.disconnect() })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      for (const name of signals) process.off(name, stop)
      resolve({ ready, request, stopped, code: code ?? 128 + (constants.signals[signal] ?? 0) })
    })
    child.send(start, error => { if (error && child.connected) child.kill() })
  })
}

export async function superviseTerminal(args, home) {
  let sha = runningVersion, state, previous = null
  const failed = []
  while (true) {
    const file = entry(sha)
    const result = file && (!previous || sha === deployedVersion())
      ? await runChild(file, { sha, state, failed, previous, home }, args, previous ? 8000 : 0)
      : { code: 1 }
    if (!result.stopped && previous && !result.ready) {
      failed.push(sha)
      sha = previous
      previous = null
      continue
    }
    if (result.stopped || !result.request || result.code !== 0) {
      // During handoff the old screen leaves bracketed paste enabled for the
      // replacement. Also clean it up if neither child made it to a first frame.
      if (state && !result.ready) process.stdout.write('\x1b[?2004l')
      process.exitCode = result.code
      return
    }
    previous = sha
    sha = result.request.target
    state = result.request.state
  }
}
