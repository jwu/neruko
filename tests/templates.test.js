import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const read = file => readFileSync(file, 'utf8')
const node = (...args) => execFileSync(process.execPath, args, { stdio: 'pipe', encoding: 'utf8' })
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'templates')
  const target = join(dir, '示例 项目')
  cpSync('harness', source, { recursive: true })
  const run = (action, ...args) => node(join(source, 'cli.mjs'), action, target, ...args)
  const check = () => node(join(target, '.lead/check.mjs'))
  return { dir, source, target, run, check }
}

for (const profile of ['general', 'software', 'operations']) {
  test(`${profile} 项目脱离模板源仍能核查，专业角色不串用`, t => {
    const { source, target, run, check } = setup(t)
    run('init', ...profile === 'general' ? [] : [profile])
    rmSync(source, { recursive: true })
    assert.match(check(), new RegExp(profile))
    assert.equal(read(join(target, '.lead/LICENSE')), read('LICENSE'))
    assert.ok(!existsSync(join(target, 'LICENSE')))
    assert.match(read(join(target, '.agents/skills/lead/SKILL.md')), /^---\nname: lead\n/)
    for (const role of ['worker', 'writer', 'reviewer', 'scout']) assert.ok(existsSync(join(target, `.pi/agents/${role}.md`)))
    assert.equal(existsSync(join(target, '.pi/agents/coder.md')), profile === 'software')
    assert.equal(existsSync(join(target, '.pi/agents/operator.md')), profile === 'operations')
    assert.doesNotMatch(read(join(target, 'AGENTS.md')), /neruko/i)
  })
}

test('重复初始化和共享升级保留本地经验，预览不写入', t => {
  const { source, target, run, check } = setup(t)
  run('init', 'software')
  const local = ['AGENTS.md', 'specs/project.md', 'workflows/project.md']
  for (const key of local) appendFileSync(join(target, key), '\n仅本仓使用。\n')
  const before = check()
  assert.match(run('init'), /无需变更/)
  const shared = 'specs/lead.md'
  appendFileSync(join(source, 'base', shared), '\n新增验收条件。\n')
  assert.match(run('plan'), /更新 specs\/lead.md/)
  assert.throws(() => run('init'), /plan/)
  assert.equal(check(), before)
  run('update')
  assert.notEqual(check(), before)
  for (const key of local) assert.match(read(join(target, key)), /仅本仓使用/)
  assert.match(read(join(target, shared)), /新增验收条件/)
  assert.throws(() => run('init', 'operations'), /不能直接替换/)
})

test('遇到既有文件或共享改动时整体停止，保留本地内容', t => {
  const { source, target, run, check } = setup(t)
  mkdirSync(target)
  const entry = join(target, 'AGENTS.md')
  writeFileSync(entry, '已有仓库')
  assert.throws(() => run('init'), /AGENTS.md/)
  assert.equal(read(entry), '已有仓库')
  assert.deepEqual(existsSync(join(target, '.agents')), false)
  rmSync(entry)
  run('init')
  const first = join(target, 'specs/lead.md')
  const before = read(first)
  appendFileSync(join(source, 'base/specs/lead.md'), '上游变更')
  const other = join(target, 'workflows/learn.md')
  appendFileSync(other, '本地变更')
  assert.throws(check, /共享文件已改变/)
  assert.throws(() => run('update'), /learn.md/)
  assert.equal(read(first), before)
  assert.match(read(other), /本地变更/)
  rmSync(other)
  assert.throws(() => run('update'), /learn.md/)
  assert.equal(read(first), before)
})

test('拒绝未知类型和通过软链写入其他目录', t => {
  const { dir, target, run } = setup(t)
  assert.throws(() => run('init', '../seed'), /未知项目类型/)
  assert.ok(!existsSync(target))
  mkdirSync(target)
  symlinkSync(dir, join(target, 'specs'), 'junction')
  assert.throws(() => run('init'), /符号链接/)
  assert.ok(!existsSync(join(dir, 'lead.md')))
})
