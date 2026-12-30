import { execFile, execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { candidate } from './candidate.js'

const execute = promisify(execFile)
const required = ['neruko.js', 'NERUKO.md', 'package.json', 'package-lock.json', 'assets/neruko-perch.json',
  'scripts/preview-demo.js', 'scripts/preview-host.js', 'scripts/preview-chat.js']

async function reusable(dir, files) {
  const stat = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!stat) return false
  if (!stat.isDirectory() || !(await lstat(join(dir, 'node_modules'))).isDirectory())
    throw new Error('已有预览目录无效')
  const pending = ['']
  let count = 0
  for (const parent of pending) {
    for (const entry of await readdir(join(dir, parent), { withFileTypes: true })) {
      const file = join(parent, entry.name)
      if (file === 'node_modules') continue
      if (entry.isDirectory()) {
        pending.push(file)
        continue
      }
      if (!entry.isFile() || !files.get(file)?.body.equals(await readFile(join(dir, file))))
        throw new Error(`已有预览内容与摘要不符：${file}`)
      count++
    }
  }
  if (count !== files.size) throw new Error('预览文件不完整')
  return true
}

export async function buildPreview(base) {
  const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim()
  const files = new Map()
  const digest = candidate((file, stat, body) => {
    if (!file.startsWith('src/') && !required.includes(file) && !/^package[^/]*\.json$/.test(file)) return
    if (!stat.isFile()) throw new Error(`预览只接受普通文件：${file}`)
    files.set(file, { body, mode: stat.mode & 0o777 })
  })
  for (const file of required) if (!files.has(file)) throw new Error(`缺少预览文件：${file}`)
  const builds = resolve(base, 'builds')
  await mkdir(builds, { recursive: true })
  if (!(await lstat(builds)).isDirectory()) throw new Error('builds 必须是目录')
  const dir = join(builds, digest)
  const result = { digest, commit, dir }
  if (await reusable(dir, files)) return result

  const temp = await mkdtemp(join(builds, '.prepare-'))
  try {
    const cwd = join(temp, 'preview')
    for (const [file, { body, mode }] of files) {
      const path = join(cwd, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, body, { flag: 'wx', mode })
    }
    const env = { PATH: process.env.PATH, HOME: temp, npm_config_cache: process.env.npm_config_cache || join(homedir(), '.npm') }
    try {
      await execute('npm', ['ci', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, env })
    } catch (error) {
      throw new Error(`npm ci 失败 (${error.code ?? error.signal})`)
    }
    await reusable(cwd, files)
    try { await rename(cwd, dir) } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !await reusable(dir, files)) throw error
    }
    return result
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
