import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHost } from '../src/host/server.js'
import { connect } from '../src/local.js'
import { runtime } from '../src/host/runtime.js'
import { targetDate } from '../src/core/diary.js'

const day = '2027-01-03'
const placeholder = '## 日志\n美好的一天，从这里开始\n\n## 待办\n- [ ] N/A\n'
const contents = '## 日志\nSYNTHETIC_PRIVATE\n## 待办\n'

test('没有持续计划时，临时 Host 在客户端断开后等一次性回执，再释放服务', { timeout: 8000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'manual-host-')))
  const old = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const cwd = join(home, 'dev/jwu/work')
  mkdirSync(join(cwd, '.pi/prompts'), { recursive: true })
  mkdirSync(join(home, '.pi/agent/bin'), { recursive: true })
  writeFileSync(join(cwd, '.pi/prompts/daily-note.md'), 'Test $1', { mode: 0o600 })
  writeFileSync(join(home, '.pi/agent/bin/pi'), `#!/bin/sh
sleep 0.4
echo settled > "$HOME/finished"
exit 1
`, { mode: 0o700 })
  const ready = Promise.withResolvers()
  const done = runHost(home, { temporary: true, ready: ready.resolve })
  await ready.promise
  const client = await connect(home)
  let run
  try {
    await client.call('recordProject', { project: 'work', machine: 'local', cwd })
    run = await client.call('runNow', { project: 'work', command: '/daily-note', argument: '2020-01-01',
      confirmDate: '2020-01-01', confirmPath: cwd, existingOnly: false })
    assert.equal(run.status, 'starting')
  } finally { client.close() }
  await done
  assert.equal(readFileSync(join(home, 'finished'), 'utf8').trim(), 'settled')
  const host = runtime(home)
  try {
    const result = await host.call('runResult', { runId: run.runId })
    assert.equal(result.status, 'blocked')
    assert.match(result.reason, /无法启动/)
  } finally { await host.close() }
})

test('日期按当地日历解析，跨年须明写年份，不容许归一化非法日期、附加命令或未来日期', () => {
  const now = new Date(2027, 0, 3, 0, 1)
  for (const arg of ['', '01-03', day]) assert.deepEqual(targetDate(arg, now), { day, checkedOn: day })
  assert.equal(targetDate('2024-02-29', now).day, '2024-02-29')
  for (const arg of ['12-31', '1-3', '01-04', '2026-02-29', '2024-13-01', '2024-04-31', '01-03\n/start', null, 3])
    assert.throws(() => targetDate(arg, now), { code: 'invalid_input' })
})

async function setup(t, handler, plan = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'run-now-')))
  const old = process.env.HOME
  process.env.HOME = home
  const cwd = join(home, 'dev/jwu/work'), notes = join(cwd, '01-daily-日记')
  const path = join(notes, day + '.md')
  mkdirSync(join(cwd, '.pi/prompts'), { recursive: true })
  mkdirSync(notes)
  writeFileSync(join(cwd, '.pi/prompts/daily-note.md'), 'Sample $1', { mode: 0o600 })
  const launches = [], sends = []
  let now = Date.parse(day + 'T01:00:00')
  const options = { clock: () => now, createLead() {
    launches.push(true)
    return { close() {}, async run(input) {
      assert.equal(input.cwd, cwd)
      assert.equal(input.command, '/daily-note')
      if (handler === 'appeared') writeFileSync(path, placeholder)
      if (!input.beforeSend({ pid: process.pid, session: 'fixture' })) return { status: 'blocked' }
      sends.push(input.argument)
      if (typeof handler === 'function') return handler({ input, path })
      if (handler !== 'unchanged') writeFileSync(join(notes, input.day + '.md'), contents)
      return { status: 'completed', reason: 'settled' }
    } }
  } }
  let host = runtime(home, options)
  t.after(async () => {
    await host.close()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const call = (...args) => host.call(...args)
  const request = { project: 'work', command: '/daily-note', argument: '01-03', confirmDate: day, confirmPath: cwd, existingOnly: false }
  await call('recordProject', { project: 'work', machine: 'local', cwd })
  if (plan) await call('enableDaily', { project: 'work', command: '/daily-note', confirmPath: cwd, time: '23:50' })
  return { launches, sends, path, cwd, call, request, run: overrides => call('runNow', { ...request, ...overrides }),
    set: time => { now = Date.parse(time) }, async reopen(preview) {
      await host.close()
      host = runtime(home, { ...options, preview })
      await call('plans')
    } }
}

test('已有日记只核实，同日短日期、完整日期和计划共用编号，次日计划不变', async t => {
  const f = await setup(t)
  writeFileSync(f.path, placeholder)
  const run = await f.run({ existingOnly: true })
  assert.equal(run.status, 'existing')
  assert.equal(run.artifact.logState, 'placeholder')
  assert.equal(run.artifact.path, f.path)
  for (const argument of [day, '']) assert.equal((await f.run({ argument })).runId, run.runId)
  f.set(day + 'T23:50:02')
  await f.reopen()
  assert.equal(f.launches.length, 0)
  assert.equal(readFileSync(f.path, 'utf8'), placeholder)
  const [plan] = (await f.call('plans')).plans
  assert.equal(plan.enabled, true)
  assert.match(plan.nextAt, /^2027-01-04T23:50/)
  assert.equal((await f.call('recent')).length, 1)
  f.set('2027-01-04T23:50:00')
  await f.reopen()
  assert.deepEqual(f.sends, [undefined])
})

test('未配置计划也可独立立即执行，发送规范日期并回读文件证据，重启后不再写入', async t => {
  const f = await setup(t, null, false)
  const [a, b] = await Promise.all([f.run(), f.run({ argument: '' })])
  assert.equal(a.runId, b.runId)
  assert.deepEqual(f.sends, [day])
  await f.reopen()
  assert.deepEqual((await f.call('plans')).plans, [])
  const result = await f.call('runResult', { runId: a.runId })
  assert.equal(result.status, 'completed')
  assert.equal(result.artifact.logState, 'present')
  assert.deepEqual(result.artifact, result.observed)
  assert.doesNotMatch(JSON.stringify([result, await f.call('recent')]), /SYNTHETIC_PRIVATE/)
  assert.equal((await f.run()).runId, a.runId)
  assert.equal(f.launches.length, 1)
})

test('不同日期遇忙不抢占，断线后保留未知及现场证据，手动权限不关闭计划', async t => {
  const wait = Promise.withResolvers()
  const f = await setup(t, async ({ path }) => {
    await wait.promise
    writeFileSync(path, contents)
    throw Error('lost')
  })
  const a = await f.run()
  try {
    assert.equal((await f.run({ argument: day })).runId, a.runId)
    await assert.rejects(f.run({ argument: '01-02', confirmDate: '2027-01-02' }), { code: 'invalid_input' })
  } finally { wait.resolve() }
  await f.reopen()
  const b = await f.run()
  assert.equal(b.status, 'unknown')
  assert.equal(b.observed.logState, 'present')
  assert.equal(b.runId, a.runId)
  assert.equal((await f.call('plans')).plans[0].enabled, true)
  assert.deepEqual(f.sends, [day])
})

for (const [mode, status] of [['unchanged', 'unverified'], ['appeared', 'existing']]) {
  test(`发送前出现文件或回合无产物时不误报成功 ${mode}`, async t => {
    const f = await setup(t, mode)
    const { runId } = await f.run()
    await f.reopen()
    assert.equal((await f.call('runResult', { runId })).status, status)
    assert.equal(f.sends.length, mode === 'appeared' ? 0 : 1)
  })
}

test('跨日确认失效，拒绝错日期、错路径、额外参数、符号链接及预览写入', async t => {
  const f = await setup(t)
  for (const p of [{ existingOnly: true }, { confirmDate: '2026-01-03' }, { confirmPath: '/tmp' }, { project: 'other' },
    { command: '/other' }, { argument: '01-03 test' }, { address: 't999' }])
    await assert.rejects(f.run(p), { code: 'invalid_input' })
  const { id } = await f.call('terminalAction', { kind: 'runNow', project: 'work', command: '/daily-note', argument: '' })
  await assert.rejects(f.call('decideAction', { id, approve: true }), { code: 'invalid_input' })
  f.set('2027-01-04T00:00:01')
  assert.equal((await f.call('decideManagement', { id, approve: true })).status, 'failed')
  symlinkSync(join(f.cwd, '.pi/prompts/daily-note.md'), f.path)
  await assert.rejects(f.run(), { code: 'invalid_input' })
  assert.deepEqual(await f.call('runs'), [])
  await f.reopen('demo')
  await assert.rejects(f.run(), { code: 'forbidden' })
  assert.equal(f.launches.length, 0)
})
