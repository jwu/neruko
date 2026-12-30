import { execFileSync, fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { connect } from '../src/local.js'
import { root } from '../src/paths.js'

const base = join(root, '.preview')
const active = join(base, 'active.json')
const modes = ['demo', 'live']
const usage = '请先在研发仓运行 just preview，正式对话请直接使用 neruko。'

function directory(path, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw Error('预览路径必须是独立目录')
  return path
}

function data(mode, create = false) {
  if (!modes.includes(mode)) throw Error('请选择 demo 或 live')
  const dir = directory(join(base, mode), create)
  for (const file of ['chat.sqlite', 'inbox.sqlite', 'writer.sqlite', 'models.json', 'terminal.json']) {
    const stat = lstatSync(join(dir, file), { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('预览不使用链接的数据文件')
  }
  return dir
}

function selection() {
  if (!existsSync(active)) return
  const state = JSON.parse(readFileSync(active, 'utf8'))
  if (!modes.includes(state.mode) || !/^[a-f0-9]{64}$/.test(state.digest) ||
      !/^[a-f0-9]{40}$/.test(state.commit) || !Number.isSafeInteger(state.pid) || state.pid <= 1)
    throw Error('预览记录无效')
  return state
}

function identity({ mode, digest, commit }) { return `${mode} ${digest} ${commit}` }
function label({ mode, digest }) { return `${mode} ${digest.slice(0, 8)}` }
function describe(state) {
  console.log(`PREVIEW · ${label(state)} · PID ${state.pid}\n基线 ${state.commit}\n候选 ${state.digest}`)
  if (state.mode === 'live') console.log('真实模型模式，预览对话会发送给配置的模型。')
}

async function bounded(work) {
  let timer
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('等待预览 Host 超时')), 15000)
    })])
  } finally { clearTimeout(timer) }
}

async function checkedClient(state) {
  const client = await connect(data(state.mode), { signal: AbortSignal.timeout(5000) })
  try {
    const info = await bounded(client.call('previewInfo'))
    if (info.pid !== state.pid || info.preview !== identity(state)) throw Error('连接与预览记录不匹配')
    return client
  } catch (error) { client.close(); throw error }
}

async function running() {
  const state = selection()
  if (!state) return
  try { (await checkedClient(state)).close() } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
    try { process.kill(state.pid, 0) } catch (cause) {
      if (cause.code === 'ESRCH') return
      throw cause
    }
    throw Error('预览进程尚未退出，请稍后重试')
  }
  return state
}

async function stop(state) {
  const client = await checkedClient(state)
  try {
    const view = await bounded(client.watchConversation())
    if (view.value.running !== false || view.value.queued !== 0) throw Error('预览仍有回答或排队输入，请先等待或在预览中使用 /abort')
    await bounded(client.call('shutdown'))
  } finally { client.close() }
  for (let i = 0; i < 150; i++) {
    try { process.kill(state.pid, 0) } catch (error) {
      if (error.code !== 'ESRCH') throw error
      unlinkSync(active)
      return
    }
    await delay(100)
  }
  throw Error('预览进程尚未退出，请核对状态')
}

async function launch(mode, { dir, digest, commit }) {
  const home = data(mode, true)
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, NERUKO_HOME: home }
  if (mode === 'live') {
    env.NERUKO_MODELS = resolve(process.env.NERUKO_MODELS || join(process.env.HOME, '.pi/agent/models.json'))
    env.NERUKO_MODEL = process.env.NERUKO_MODEL
  }
  const child = fork(join(dir, 'scripts/preview-host.js'), [mode, commit], {
    cwd: dir, env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const state = { mode, digest, commit, pid: child.pid }
  try {
    await bounded(new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', () => reject(Error('预览进程退出')))
      child.once('message', message => message.ready ? resolve() : reject(Error('预览启动失败，请检查数据与配置')))
    }))
    const client = await checkedClient(state)
    try { await bounded(Promise.all([client.watchConversation(), client.watchInbox()])) }
    finally { client.close() }
    const temp = join(base, `.active-${child.pid}`)
    writeFileSync(temp, JSON.stringify(state) + '\n', { flag: 'wx' })
    renameSync(temp, active)
    await bounded(new Promise((resolve, reject) => {
      child.once('disconnect', resolve)
      child.send('published', error => { if (error) reject(error) })
    }))
    child.unref()
    return state
  } catch (error) {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    throw error
  }
}

function openTab(state) {
  if (!process.env.HC_TERMINAL_ID) throw Error('请从 Herdr 运行，或在其他终端输入 neruko preview')
  const terminal = JSON.parse(execFileSync('hc', ['get', process.env.HC_TERMINAL_ID, '--json'], { encoding: 'utf8' }))
  const space = terminal.labels?.['herdr.space']
  if (!space) throw Error('未找到当前 Herdr 空间')
  const spec = { space, name: `Neruko · PREVIEW ${label(state)}`, folder: root, focus: false,
    argv: [process.execPath, join(root, 'scripts/preview.js'), 'chat', state.digest, state.mode] }
  execFileSync('herdr-app', ['do', 'tab.new', JSON.stringify(spec)], { stdio: 'inherit' })
}

export async function preview([command, mode, expectedMode]) {
  process.umask(0o077)
  if (command !== 'start' && !existsSync(base)) {
    if (command === 'status' || command === 'stop') return console.log('预览未运行')
    throw Error(usage)
  }
  directory(base, command === 'start')
  if (['chat', 'tab', 'status'].includes(command)) {
    const state = await running()
    if (command === 'status') return state ? describe(state) : console.log('预览未运行')
    if (!state) throw Error(usage)
    if (command === 'tab') return openTab(state)
    if (mode && (mode !== state.digest || expectedMode !== state.mode)) throw Error('预览已更换，请重新打开标签页')
    const dir = directory(join(base, 'builds', state.digest))
    const { chat } = await import(pathToFileURL(join(dir, 'scripts/preview-chat.js')))
    return chat(data(state.mode), { pid: state.pid, preview: identity(state), label: label(state) })
  }
  // SQLite releases the write lock on exit, including Ctrl+C and crashes.
  const file = join(base, 'maintenance.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('预览维护锁文件无效')
  const lock = new DatabaseSync(file, { timeout: 0 })
  try {
    try { lock.exec('BEGIN IMMEDIATE') } catch (error) {
      if (error.errcode === 5) throw Error('另一个预览维护命令正在运行')
      throw error
    }
    const state = await running()
    if (command === 'stop') {
      if (state) await stop(state)
      return console.log(state ? '已停止预览，体验数据已保留' : '预览未运行')
    }
    if (command === 'reset') {
      if (state) throw Error('请先运行 just preview-stop')
      const dir = data(mode)
      const archive = `${dir}-${Date.now()}`
      renameSync(dir, archive)
      if (selection()?.mode === mode) unlinkSync(active)
      return console.log('原预览数据已归档', archive)
    }
    if (command !== 'start' || !modes.includes(mode)) throw Error('使用 just preview demo 或 just preview live')
    if (state && state.mode !== mode) throw Error('切换模式前请先运行 just preview-stop')
    directory(join(base, 'builds'), true)
    const { buildPreview } = await import('./preview-build.js')
    const build = await buildPreview(base)
    if (state && state.digest !== build.digest) await stop(state)
    describe(state?.digest === build.digest ? state : await launch(mode, build))
    console.log('输入 neruko preview 进入，或在 Herdr 中运行 just preview-tab。')
  } finally { lock.close() }
}

if (import.meta.main ?? (process.argv[1] === import.meta.filename)) preview(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
