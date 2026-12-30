// Maintenance commands run from the development checkout, outside both releases.
import { execFileSync, fork, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { localHost } from '../src/local.js'
import { root, defaultHome } from '../src/paths.js'

const sha = /^[a-f0-9]{40}$/
function releaseAt(base, link) {
  const path = join(base, link)
  if (!lstatSync(path).isSymbolicLink()) throw Error(`${link} 必须是版本链接`)
  const dir = realpathSync(path)
  if (dirname(dir) !== join(base, 'releases') || !/^[a-f0-9]{7,40}$/.test(basename(dir)))
    throw Error(`${link} 未指向本机版本目录`)
  return basename(dir)
}

function verify(base, name) {
  const dir = join(base, 'releases', name)
  if (realpathSync(dir) !== dir) throw Error('版本目录不能是软链')
  if (sha.test(name)) {
    const marker = JSON.parse(readFileSync(join(dir, '.neruko-release.json'), 'utf8'))
    if (marker.commit !== name) throw Error('版本与验收记录不匹配')
  }
  for (const file of ['neruko.js', 'src/host/launcher.js', 'NERUKO.md', 'node_modules']) {
    if (!existsSync(join(dir, file))) throw Error(`版本缺少 ${file}`)
  }
  return dir
}

// Allocate both the new and recovery links while the old Host is still up.
function stageLinks(base, lock, current, previous, release) {
  const changes = []
  if (current !== release) {
    for (const [link, before, after] of [['previous', previous, current], ['current', current, release]]) {
      const path = join(base, link), staged = join(lock, link), backup = join(lock, link + '.old')
      symlinkSync(join('releases', after), staged)
      if (before) symlinkSync(join('releases', before), backup)
      changes.push({ path, staged, backup: before && backup })
    }
  }
  return changes
}

// Inspect the writer without attaching a client or starting a stopped Host.
function status(base, home) {
  console.log('当前入口', releaseAt(base, 'current'))
  if (existsSync(join(base, 'previous'))) console.log('上一版本', releaseAt(base, 'previous'))
  console.log('数据目录', home)
  const writer = join(home, 'writer.sqlite')
  if (!existsSync(writer)) throw Error('未找到原数据目录中的写锁文件')
  const result = spawnSync('lsof', ['-nP', '-t', writer], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (!result.stdout.trim()) return console.log('未检测到 Host 写入进程')
  for (const pid of result.stdout.trim().split(/\s+/)) {
    const command = execFileSync('ps', ['-ww', '-p', pid, '-o', 'command='], { encoding: 'utf8' }).trim()
    const path = command.match(/ (\/.*)\/(?:src\/host\/launcher\.js|neruko\.js host)$/)?.[1]
    const source = path && dirname(path) === join(base, 'releases') ? basename(path)
      : path === root ? '研发仓启动，无法确定已加载的提交' : '无法确认版本'
    console.log(`运行中的 Host PID ${pid}，${source}`)
  }
}

async function bounded(operation, label) {
  let timer
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(`${label}超时`)), 15000)
    })])
  } finally { clearTimeout(timer) }
}

async function inspect(client) {
  const [chat, inbox] = await bounded(Promise.all([client.watchConversation(), client.watchInbox()]), '读取快照')
  if (!Array.isArray(chat.value?.entries) || !Array.isArray(inbox.value) ||
      typeof chat.value.running !== 'boolean' || !Number.isSafeInteger(chat.value.queued) || chat.value.queued < 0)
    throw Error('Host 快照不完整')
  return chat
}

async function waitForExit(pid) {
  for (let i = 0; i < 150; i++) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    await delay(100)
  }
  throw Error(`旧 Host PID ${pid} 尚未退出，未强制终止。请核对服务状态`)
}

async function launch(dir, home, host) {
  const child = fork(join(dir, 'src/host/launcher.js'), [], {
    cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, NERUKO_HOME: home, NERUKO_DEV_ROOT: root },
  })
  let client
  try {
    await bounded(new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', () => reject(Error('Host 启动失败')))
      child.once('message', message => message.ready ? resolve() : reject(Error(message.error || '写锁被其他进程占用')))
    }), '启动 Host')
    child.disconnect()
    client = await host.connect(AbortSignal.timeout(5000))
    const { pid } = await bounded(client.call('attach'), '连接 Host')
    if (pid !== child.pid) throw Error('连接到了其他 Host')
    const chat = await inspect(client)
    if (!Object.hasOwn(chat.value, 'before')) throw Error('Host 缺少历史分页')
    child.unref()
    return pid
  } catch (error) {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM')
      child.unref()
      await waitForExit(child.pid)
    }
    throw error
  } finally { client?.close() }
}

export async function deploy(base, home, revision) {
  base = realpathSync(base)
  if (!lstatSync(home).isDirectory()) throw Error('请指定真实的数据目录')
  home = realpathSync(home)
  const lock = join(base, '.switching')
  mkdirSync(lock, { mode: 0o700 })
  try {
    const current = releaseAt(base, 'current')
    const previous = lstatSync(join(base, 'previous'), { throwIfNoEntry: false }) && releaseAt(base, 'previous')
    if (revision === 'rollback' && !previous) throw Error('没有可回退的上一版本')
    if (revision !== 'rollback' && !sha.test(revision)) throw Error('请指定准备步骤返回的完整提交编号')
    const release = revision === 'rollback' ? previous : revision
    const original = verify(base, current), target = verify(base, release)
    const changes = stageLinks(base, lock, current, previous, release)
    const host = localHost(home)
    const client = await host.connect(AbortSignal.timeout(5000))
    let pid
    try {
      const chat = await inspect(client)
      if (chat.value.running || chat.value.queued) throw Error('回答中或仍有排队消息，请稍后更新')
      pid = (await bounded(client.call('attach'), '确认进程')).pid
      if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('无法确认 Host 进程')
      if (!chat.active || chat.value.running !== false || chat.value.queued !== 0) throw Error('连接已断开或仍有排队消息')
      await bounded(client.call('shutdown'), '停止 Host')
    } finally { client.close() }
    await waitForExit(pid)
    const applied = []
    try {
      for (const change of changes) {
        renameSync(change.staged, change.path)
        applied.push(change)
      }
      return { pid: await launch(target, home, host), release }
    } catch (error) {
      const problems = [`切换失败（${error.message}）`]
      for (const { path, backup } of applied.reverse()) {
        try {
          if (backup) renameSync(backup, path)
          else unlinkSync(path)
        } catch (failure) { problems.push(`${basename(path)} 链接恢复失败（${failure.message}）`) }
      }
      try {
        await launch(original, home, host)
        problems.push(`已重新启动 ${current}`)
      } catch (failure) { problems.push(`旧版启动失败（${failure.message}）`) }
      throw Error(problems.join('，'))
    }
  } finally { rmSync(lock, { recursive: true, force: true }) }
}

async function main([action, revision]) {
  process.umask(0o077)
  const install = join(homedir(), '.local/share/neruko')
  if (action === 'prepare') {
    const { prepare } = await import('./release.js')
    console.log('已准备', await prepare(install, revision))
    return
  }
  const base = realpathSync(install)
  const home = process.env.NERUKO_HOME ?? defaultHome
  if (action === 'status') return status(base, home)
  if (action !== 'activate') throw Error('请选择 status、prepare 或 activate')
  if (realpathSync(home) !== realpathSync(defaultHome)) throw Error('当前数据目录与本仓默认目录不同，未切换个人服务')
  const result = await deploy(base, home, revision)
  console.log(`Host 已验证，PID ${result.pid}，版本 ${result.release}`)
}

if (import.meta.main ?? (process.argv[1] === import.meta.filename)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
