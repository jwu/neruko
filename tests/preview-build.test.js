import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPreview } from '../scripts/preview-build.js'

const candidate = new URL('../scripts/candidate.js', import.meta.url)
const digest = () => execFileSync(process.execPath, [fileURLToPath(candidate)], { encoding: 'utf8' }).trim()

test('预览按工作树摘要隔离发布，安装失败或缓存损坏时保留原版本', async t => {
  const cwd = process.cwd()
  const env = process.env
  const tmp = mkdtempSync(join(tmpdir(), 'neruko-preview-'))
  t.after(() => {
    process.chdir(cwd)
    process.env = env
    rmSync(tmp, { recursive: true, force: true })
  })
  process.env = { HOME: tmp, PATH: `${tmp}:${env.PATH}`, NERUKO_HOME: '/private-data' }
  mkdirSync(join(tmp, 'repo'))
  process.chdir(join(tmp, 'repo'))
  const base = join(process.cwd(), '.preview')
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  git('init', '-q')
  const files = ['src/main.js', 'neruko.js', 'NERUKO.md', 'package.json', 'package-lock.json',
    'assets/neruko-perch.json', 'scripts/preview-demo.js', 'scripts/preview-host.js', 'scripts/preview-chat.js']
  for (const dir of ['src', 'assets', 'scripts', '.data']) mkdirSync(dir)
  for (const file of files) writeFileSync(file, file)
  writeFileSync('.gitignore', '.preview/\n.data/\nsrc/ignored\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync('src/main.js', 'dirty')
  writeFileSync('src/new.js', 'new')
  writeFileSync('src/ignored', 'ignored')
  writeFileSync('.data/state', 'private')
  writeFileSync('scripts/other.js', 'other')
  writeFileSync('assets/other.json', 'other')
  const expected = digest()
  const builds = join(base, 'builds')
  const dir = join(builds, expected)
  const npm = join(tmp, 'npm')
  writeFileSync(npm, `#!/bin/sh
set -eu
[ "$*" = 'ci --prefer-offline --ignore-scripts --no-audit --no-fund' ]
[ "$HOME" != '${tmp}' ]
[ -z "\${NERUKO_HOME:-}" ]
[ ! -e '${dir}' ]
[ -f package-lock.json ]
mkdir node_modules
`, { mode: 0o755 })
  const result = await buildPreview(base)
  assert.deepEqual(result, { digest: expected, commit, dir })
  assert.equal(digest(), expected)
  assert.equal(readFileSync(join(dir, 'src/main.js'), 'utf8'), 'dirty')
  assert.equal(readFileSync(join(dir, 'src/new.js'), 'utf8'), 'new')
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(),
    [...files, 'src/new.js', 'scripts', 'assets', 'src', 'node_modules'].sort())
  writeFileSync(npm, '#!/bin/sh\nexit 1\n')
  assert.deepEqual(await buildPreview(base), result)
  writeFileSync('notes', 'changes digest only')
  await assert.rejects(buildPreview(base), /npm ci/)
  assert.deepEqual(readdirSync(builds), [expected])
  writeFileSync(npm, '#!/bin/sh\nmkdir node_modules\necho changed > neruko.js\n')
  await assert.rejects(buildPreview(base), /neruko.js/)
  assert.deepEqual(readdirSync(builds), [expected])
  writeFileSync(npm, '#!/bin/sh\nmkdir node_modules\n')
  const [first, second] = await Promise.all([buildPreview(base), buildPreview(base)])
  assert.deepEqual(first, second)
  assert.notEqual(first.digest, expected)
  assert.deepEqual(readdirSync(builds).sort(), [expected, first.digest].sort())
  rmSync('notes')
  writeFileSync(join(dir, 'src/main.js'), 'modified cache')
  await assert.rejects(buildPreview(base))
  assert.equal(readFileSync(join(dir, 'src/main.js'), 'utf8'), 'modified cache')
  symlinkSync('../.data/state', 'src/link')
  await assert.rejects(buildPreview(base), /src\/link/)
  rmSync('src', { recursive: true })
  writeFileSync('.data/main.js', 'private')
  symlinkSync('.data', 'src')
  await assert.rejects(buildPreview(base), /符号链接/)
})
