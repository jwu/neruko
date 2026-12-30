import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { operations } from '../src/host/operations.js'
import { root } from '../src/paths.js'

function setEnv(t, key, value) {
  const old = process.env[key]
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  process.env[key] = value
}

test('self 默认登记仓根，指定研发仓时只接受绝对路径', async t => {
  const calls = []
  const call = operations('', { registry: { self: path => calls.push(path) } })
  setEnv(t, 'NERUKO_DEV_ROOT', '')
  await call('self')
  process.env.NERUKO_DEV_ROOT = '/dev repo'
  await call('self')
  process.env.NERUKO_DEV_ROOT = '../dev'
  await assert.rejects(call('self'), { code: 'invalid_input' })
  assert.deepEqual(calls, [root, '/dev repo'])
})

test('只从本地 main 历史准备版本，检查通过才发布，保留 current 与旧目录', async t => {
  const { prepare } = await import('../scripts/release.js')
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'neruko-release-'))
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
  process.chdir(dir)
  setEnv(t, 'HOME', dir)
  setEnv(t, 'PATH', `${dir}:${process.env.PATH}`)
  setEnv(t, 'NERUKO_HOME', '/private-data')
  setEnv(t, 'NERUKO_DEV_ROOT', '/dev')
  setEnv(t, 'npm_config_cache', join(dir, 'cache'))
  const base = join(dir, 'install root')
  const releases = join(base, 'releases')
  mkdirSync(join(releases, '52888c9'), { recursive: true })
  symlinkSync('releases/52888c9', join(base, 'current'))
  const env = { HOME: dir, PATH: process.env.PATH }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  mkdirSync('src/host', { recursive: true })
  writeFileSync('src/host/operations.js', readFileSync(join(root, 'src/host/operations.js')))
  git('add', 'src')
  const tree = git('write-tree')
  const commit = git('commit-tree', tree, '-m', 'main')
  git('update-ref', 'refs/heads/main', commit)
  const other = git('commit-tree', tree, '-m', 'other')
  writeFileSync('src/host/operations.js', 'dirty')
  writeFileSync('npm', `#!/bin/sh
set -e
[ "$*" = 'ci --ignore-scripts --no-audit --no-fund' ]
[ "$HOME" != "${dir}" ] && [ -d "$HOME" ] || exit 1
[ -z "$NERUKO_DEV_ROOT" ]
[ "$NERUKO_HOME" != /private-data ]
[ "$npm_config_cache" = "${dir}/cache" ]
[ "$npm_config_prefer_offline" = true ]
[ "$npm_config_fetch_retries" = 1 ]
[ "$npm_config_fetch_timeout" = 20000 ]
[ ! -e .git ]
touch installed
`, { mode: 0o755 })
  writeFileSync('just', '#!/bin/sh\necho private\necho private >&2\nexit 1\n', { mode: 0o755 })
  for (const revision of ['--help', 'HEAD', other]) await assert.rejects(prepare(base, revision), /main|SHA/)
  await assert.rejects(prepare(base), { message: 'just check 失败 (1)' })
  assert.deepEqual(readdirSync(releases), ['52888c9'])
  writeFileSync('just', `#!/bin/sh
set -e
[ "$*" = check ]
[ -z "$npm_config_cache" ]
[ -z "$npm_config_fetch_timeout" ]
[ -f installed ]
[ ! -e .neruko-release.json ]
[ ! -e "${releases}/${commit}" ]
[ -z "$NERUKO_DEV_ROOT" ]
[ "$NERUKO_HOME" != /private-data ]
`, { mode: 0o755 })
  assert.equal(await prepare(base, commit.slice(0, 7)), commit)
  const dest = join(releases, commit)
  assert.deepEqual(JSON.parse(readFileSync(join(dest, '.neruko-release.json'))), { commit })
  assert.deepEqual(readFileSync(join(dest, 'src/host/operations.js')), readFileSync(join(root, 'src/host/operations.js')))
  assert.equal(await prepare(base), commit)
  writeFileSync(join(dest, '.neruko-release.json'), '{}')
  await assert.rejects(prepare(base))
  assert.equal(readlinkSync(join(base, 'current')), 'releases/52888c9')
  assert.ok(existsSync(join(releases, '52888c9')))
})
