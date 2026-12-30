import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
async function run(command, args, options) {
  try { return await execute(command, args, options) } catch (error) {
    const failure = new Error(`${command} ${args[0]} 失败 (${error.code ?? error.signal})`)
    failure.code = error.code
    throw failure
  }
}

const legacy = '52888c9109f7c1602331fb021be6619d5ffae735'
const manifest = '.neruko-release.json'

async function resolveCommit(revision, env) {
  const git = async (...args) => (await run('git', args, { env })).stdout.trim()
  const main = await git('rev-parse', '--verify', 'refs/heads/main^{commit}')
  if (revision === 'main') return main
  if (typeof revision !== 'string' || !/^[a-f0-9]{7,40}$/i.test(revision)) throw new Error('请指定 main 或提交 SHA')
  const commit = await git('rev-parse', `--disambiguate=${revision.toLowerCase()}`)
  if (!/^[a-f0-9]{40}$/.test(commit) || await git('cat-file', '-t', commit) !== 'commit')
    throw new Error('未找到唯一的提交 SHA')
  try { await git('merge-base', '--is-ancestor', commit, main) } catch (error) {
    if (error.code !== 1) throw error
    throw new Error('提交不在本地 main 历史中')
  }
  return commit
}

async function ensureDevRoot(dir, commit) {
  const file = join(dir, 'src/host/operations.js')
  const source = await readFile(file, 'utf8')
  if (source.includes('process.env.NERUKO_DEV_ROOT')) return
  const original = 'self: [[], () => box.registry.self(root)],'
  if (commit !== legacy || !source.includes(original)) throw new Error('该版本不支持 NERUKO_DEV_ROOT')
  await writeFile(file, source.replace(original, `self: [[], () => {
      const cwd = process.env.NERUKO_DEV_ROOT || root
      if (!isAbsolute(cwd)) throw invalid('NERUKO_DEV_ROOT 必须是绝对路径')
      return box.registry.self(cwd)
    }],`))
}

export async function prepare(base, revision = 'main') {
  if (!isAbsolute(base)) throw new Error('安装目录必须是绝对路径')
  const releases = join(base, 'releases')
  await mkdir(releases, { recursive: true })
  if (!(await lstat(releases)).isDirectory()) throw new Error('releases 必须是目录')
  const temp = await mkdtemp(join(releases, '.prepare-'))
  try {
    const env = { PATH: process.env.PATH, HOME: temp, NERUKO_HOME: join(temp, 'data'), GIT_NO_REPLACE_OBJECTS: '1' }
    const commit = await resolveCommit(revision, env)
    const dest = join(releases, commit)
    const existing = await lstat(dest).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (existing) {
      if (existing.isDirectory() && JSON.parse(await readFile(join(dest, manifest), 'utf8')).commit === commit) return commit
      throw new Error('已有版本目录与提交不符')
    }
    const cwd = join(temp, 'release')
    const archive = join(temp, 'source.tar')
    await mkdir(cwd)
    await run('git', ['archive', '--format=tar', `--output=${archive}`, commit], { env })
    await run('tar', ['-xf', archive], { cwd, env })
    await ensureDevRoot(cwd, commit)
    const npmEnv = {
      ...env,
      npm_config_cache: process.env.npm_config_cache || join(homedir(), '.npm'),
      npm_config_prefer_offline: 'true',
      npm_config_fetch_retries: '1',
      npm_config_fetch_timeout: '20000',
    }
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, env: npmEnv })
    await run('just', ['check'], { cwd, env })
    await writeFile(join(cwd, manifest), JSON.stringify({ commit }) + '\n', { flag: 'wx' })
    await rename(cwd, dest)
    return commit
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
