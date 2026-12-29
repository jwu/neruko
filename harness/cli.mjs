import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

const home = import.meta.dirname
const manifest = '.lead/template.json'
const hash = data => createHash('sha256').update(data).digest('hex')
const usage = `node harness/cli.mjs init <目录> [general|software|operations]
node harness/cli.mjs plan <目录>
node harness/cli.mjs update <目录>`

function loadLayer(layer) {
  const root = join(home, layer)
  if (!lstatSync(root).isDirectory()) throw Error(`模板目录无效 ${layer}`)
  const files = []
  function visit(dir) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      const key = dir + item.name
      if (item.isDirectory() && item.name !== '.git') visit(key + '/')
      else if (item.isFile() && (key === '.lead/LICENSE' || /\.(md|mjs)$/.test(item.name))) files.push([key, readFileSync(join(root, key))])
      else throw Error(`模板含不支持的文件 ${layer}/${key}`)
    }
  }
  visit('')
  return files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}

// Never follow an existing symlink into another project, even for a preview.
function current(root, key) {
  let path = root
  for (const part of key.split('/')) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return null
    if (path === join(root, key) ? !stat.isFile() : !stat.isDirectory())
      throw Error(`目标类型冲突或含符号链接 ${path}`)
  }
  return readFileSync(path)
}

function run([action, target, type, ...extra]) {
  if (!action || action === '--help') return console.log(usage)
  if (!target || !['init', 'plan', 'update'].includes(action) || extra.length || (action !== 'init' && type)) throw Error(usage)
  const root = resolve(target)
  if (root === home || root.startsWith(home + sep)) throw Error('目标不能放在模板源目录内')
  const stat = lstatSync(root, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw Error('目标必须是目录，不能是符号链接')
  const record = current(root, manifest)
  const previous = record ? JSON.parse(record) : null
  if (record && (previous?.format !== 1 || !previous.files || !previous.profile ||
      hash(JSON.stringify(previous.files)) !== previous.version)) throw Error('模板记录不完整')
  if (!previous && action !== 'init') throw Error('目标还没有初始化')
  const profile = type ?? previous?.profile ?? 'general'
  if (!/^[a-z][a-z0-9-]*$/.test(profile) || !readdirSync(join(home, 'profiles')).includes(profile)) throw Error(`未知项目类型 ${profile}`)
  if (previous && profile !== previous.profile) throw Error(`已有项目类型为 ${previous.profile}，不能直接替换`)

  const owned = new Map()
  const local = new Set()
  for (const layer of ['base', `profiles/${profile}`, 'seed']) {
    for (const [key, data] of loadLayer(layer)) {
      if (owned.has(key)) throw Error(`模板重复定义 ${key}`)
      owned.set(key, data)
      if (layer === 'seed') local.add(key)
    }
  }
  const files = {}, writes = [], conflicts = []
  for (const [key, data] of owned) {
    const path = join(root, key)
    const old = current(root, key)
    if (previous && local.has(key)) {
      if (!old) conflicts.push(key)
      continue
    }
    const digest = hash(data)
    if (!local.has(key)) files[key] = digest
    if (old?.equals(data)) continue
    const prior = previous?.files[key]
    if (old ? hash(old) !== prior : prior !== undefined) conflicts.push(key)
    else writes.push({ path, key, data, old })
  }
  for (const key of Object.keys(previous?.files ?? {})) {
    if (!Object.hasOwn(files, key)) conflicts.push(key + ' 已从模板移除，请人工核对')
  }
  const version = hash(JSON.stringify(files))
  console.log(`${profile} ${version.slice(0, 12)} · ${root}`)
  for (const item of writes) console.log(item.old ? '更新' : '新增', item.key)
  if (conflicts.length) throw Error(`保留现有文件，未写入。请核对\n${conflicts.join('\n')}`)
  if (action === 'plan') return console.log(`预览结束，${writes.length} 个文件待写入`)
  if (previous && action === 'init' && version !== previous.version) throw Error('模板已变更，请先用 plan 检查，再用 update 更新')
  if (!writes.length && previous?.version === version) return console.log('无需变更')
  for (const { path, key, data, old } of writes) {
    mkdirSync(dirname(path), { recursive: true })
    if (old) {
      if (!old.equals(current(root, key))) throw Error(`写入前文件已改变 ${key}`)
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, data, { flag: 'wx' })
      renameSync(tmp, path)
    } else writeFileSync(path, data, { flag: 'wx' })
  }
  mkdirSync(join(root, '.lead'), { recursive: true })
  const tmp = join(root, `${manifest}.${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify({ format: 1, profile, version, files }, null, 2) + '\n', { flag: 'wx' })
  renameSync(tmp, join(root, manifest))
  console.log('进入项目目录，运行 node .lead/check.mjs，再启动 Pi 输入 /skill:lead')
}

try { run(process.argv.slice(2)) } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
