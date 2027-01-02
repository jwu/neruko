import { mkdirSync } from 'node:fs'
import { fork } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultHome } from './paths.js'
import { localHost } from './local.js'
import { terminalSession } from './terminal-session.js'
import { terminalTheme } from './terminal-settings.js'
import { runTerminal } from './terminal.js'
import { receiveUpdate, superviseTerminal, terminalChild, terminalHome } from './terminal-update.js'

// Fork only before any user operation. A lost reply must never replay a send.
function launch() {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./host/launcher.js', import.meta.url), [], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    child.once('error', reject)
    child.once('exit', () => reject(Error('Host 启动失败')))
    child.once('message', result => {
      if (child.connected) child.disconnect()
      child.unref()
      if (result.error) reject(Error(result.error))
      else resolve()
    })
  })
}

async function open(host, command) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { return await host.connect() } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
      if (command === 'stop') throw Error('此目录没有运行中的 Host')
      if (attempt === 0 || attempt === 20) await launch()
      else await delay(40)
    }
  }
  throw Error('无法连接 Host，请检查是否有旧版对话进程占用目录')
}

async function main() {
  process.umask(0o077)
  const [command = 'chat', ...args] = process.argv.slice(2)
  if (command === 'preview') {
    if (args.length) throw Error('用法 neruko preview')
    const { preview } = await import('../scripts/preview.js')
    return preview(['chat'])
  }
  const dir = process.env.NERUKO_HOME ?? defaultHome
  if (!dir.trim()) throw Error('NERUKO_HOME 不能为空')
  if (command === 'chat' && terminalChild(args)) {
    const update = await receiveUpdate()
    const host = localHost(dir)
    const session = await terminalSession(onState => host.observe(onState))
    return runTerminal(session, command, args.slice(1), () => terminalTheme(dir), '', update)
  }
  if (command === 'run-check') {
    let client
    try { client = await localHost(dir, { create: false }).connect() } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw Error('此目录没有运行中的 Host')
      throw error
    }
    try { return await runTerminal(client, command, args) } finally { client.close() }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (command === 'host') {
    const { runHost } = await import('./host/server.js')
    return runHost(dir, { ready: () => console.log(`Neruko Host 已启动（PID ${process.pid}）`) })
  }
  if (command === 'serve' || command === 'watch') {
    const { runSource } = await import('./host/sources.js')
    return runSource(dir, command, args[0])
  }
  const home = command === 'chat' && terminalHome(dir)
  const host = localHost(home?.path ?? dir)
  const client = await open(host, command)
  try {
    if (command === 'stop') {
      await client.call('shutdown')
      console.log('已请求停止 Host')
      return
    }
    if (command === 'chat') {
      await client.call('attach')
      if (home) return superviseTerminal(args, home)
    }
    const session = command === 'chat' && process.stdin.isTTY
      ? await terminalSession(onState => host.observe(onState, client))
      : client
    await runTerminal(session, command, args, () => terminalTheme(dir))
  } finally { client.close() }
}

try { await main() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
