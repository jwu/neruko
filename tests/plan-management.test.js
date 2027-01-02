import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inbox } from '../src/core/inbox.js'
import { operations } from '../src/host/operations.js'
import { dailyScheduler } from '../src/host/daily-scheduler.js'
import { runtime } from '../src/host/runtime.js'

function sample(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'daily-home-')))
  const previous = process.env.HOME
  process.env.HOME = home
  const cwd = join(home, 'real')
  const template = join(cwd, '.pi/prompts/daily-note.md')
  mkdirSync(join(cwd, '.pi/prompts'), { recursive: true })
  writeFileSync(template, 'Synthetic only. $1', { mode: 0o600 })
  mkdirSync(join(home, 'dev/jwu'), { recursive: true })
  symlinkSync(cwd, join(home, 'dev/jwu/work'))
  let now = Date.parse('2026-04-12T23:49:00')
  const clock = () => now
  const db = new DatabaseSync(join(home, 'inbox.sqlite'))
  const box = inbox(home, () => assert.fail('no hc'), clock)
  const execute = operations(home, box)
  const register = { project: 'work', machine: 'local', cwd: '~/dev/jwu/work' }
  const enable = { project: 'work', time: '23:50', command: '/daily-note', confirmPath: cwd }
  const launches = [], commands = []
  const createLead = () => {
    launches.push(true)
    return { close() {}, async run(input) {
      assert.equal(input.cwd, cwd)
      if (!input.beforeSend({ pid: 21, session: 'fake' })) return { status: 'blocked' }
      commands.push(input.command)
      return { status: 'completed', reason: 'settled' }
    } }
  }
  t.after(() => {
    db.close()
    box.close()
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return { box, home, db, clock, createLead, launches, commands, register, enable, execute, template, cwd,
    at(value) { now = Date.parse(value) }, async setup() {
      await execute('recordProject', register)
      return execute('enableDaily', enable)
    } }
}

test('停用计划后启动仍未返回，不另启同日或异日请求', async t => {
  const f = sample(t)
  await f.setup()
  const wait = Promise.withResolvers()
  const daily = dailyScheduler(f.box, () => ({ close() {}, async run() {
    await wait.promise
    return { status: 'blocked' }
  } }))
  const execute = operations(f.home, f.box, { daily })
  const run = day => execute('runNow', { project: 'work', command: '/daily-note', argument: day,
    confirmDate: day, confirmPath: f.cwd, confirmUpdate: true })
  f.at('2026-04-12T23:50:00')
  const pending = daily.tick()
  await execute('disableDaily', { id: 1 })
  const [first] = f.box.plans.runs()
  await assert.rejects(run(first.day), { code: 'invalid_input' })
  await assert.rejects(run('2026-04-11'), { code: 'invalid_input' })
  assert.equal(f.box.plans.runs().length, 1)
  wait.resolve()
  await pending
  assert.equal((await run('2026-04-11')).day, '2026-04-11')
  await daily.close()
})

test('保存终态失败时保留证据并暂缓退出，下次检查只保存结果', async t => {
  const f = sample(t)
  await f.setup()
  f.db.exec("CREATE TRIGGER deny_finish BEFORE UPDATE OF status ON daily_runs WHEN NEW.status='unverified' BEGIN SELECT RAISE(ABORT,'fixture'); END")
  f.at('2026-04-12T23:50:00')
  const daily = dailyScheduler(f.box, f.createLead)
  await daily.tick()
  assert.equal(daily.busy(), true)
  f.db.exec('DROP TRIGGER deny_finish')
  await daily.tick()
  assert.equal(daily.busy(), false)
  assert.equal(f.box.plans.runs()[0].status, 'unverified')
  assert.deepEqual(f.commands, ['/daily-note'])
  await daily.close()
})

test('旧版待投 completed 只证明回合结束，升级后保留原号和未核实说明', async t => {
  const f = sample(t)
  f.db.exec(`INSERT INTO daily_runs(day,key,status,reason) VALUES
    ('2026-04-10','old','completed','未核实日记文件有变化，请核对。')`)
  const daily = dailyScheduler(f.box, f.createLead)
  await daily.tick()
  await daily.tick()
  const rows = f.box.recent()
  assert.equal(rows.length, 1)
  assert.match(rows[0].body, /命令回合已结束.*未核实.*old/)
  assert.doesNotMatch(rows[0].body, /已核实/)
  await daily.close()
})

test('PROJ-01 只登记，不接管会话或覆盖原绑定，路径、模板及计划代次均须匹配', async t => {
  const f = sample(t)
  const { box, register, enable, execute, cwd } = f
  box.registry.register('neruko-dev', 'local', f.home, 't7')
  const prior = box.registry.get('neruko-dev')
  const saved = await execute('recordProject', register)
  assert.deepEqual({ ...saved }, { name: 'work', machine: 'local', cwd, address: null })
  assert.deepEqual(await execute('recordProject', register), saved)
  assert.deepEqual(box.registry.get('neruko-dev'), prior)
  assert.deepEqual(box.plans.list(), [])
  for (const p of [{ cwd: '/missing-demo' }, { machine: 'remote' }, { address: 't7' }])
    await assert.rejects(execute('recordProject', { ...register, ...p }))
  for (const p of [{ time: '23:49' }, { command: '/daily-note today' }, { command: '/other' }, { project: 'neruko-dev' },
    { confirmPath: f.home }, { address: 't7' }, { now: true }])
    await assert.rejects(execute('enableDaily', { ...enable, ...p }), { code: 'invalid_input' })
  const preview = operations(f.home, box, { preview: true })
  await assert.rejects(preview('enableDaily', enable), { code: 'forbidden' })
  const proposal = await execute.prepare({ kind: 'enableDaily', project: 'work', time: '23:50', command: '/daily-note' })
  const plan = await execute('enableDaily', enable)
  assert.equal((await execute('enableDaily', enable)).id, plan.id)
  assert.equal(box.plans.list().length, 1)
  assert.equal((await execute('disableDaily', { id: plan.id })).enabled, false)
  await assert.rejects(execute.confirm(proposal), { code: 'invalid_input' })
  box.registry.register('work', 'local', cwd, 't9')
  assert.equal((await execute('recordProject', register)).address, 't9')
  await assert.rejects(execute('enableDaily', enable))
  assert.deepEqual(f.launches, [])
})

test('TIMER-02 23:49 不启动，23:50 只调一次，次日复用专属 Lead，收件箱重试不重复执行', async t => {
  const f = sample(t)
  const plan = await f.setup()
  assert.match(plan.nextAt, /^2026-04-12T23:50:00/)
  const scheduler = dailyScheduler(f.box, f.createLead)
  await scheduler.tick()
  assert.deepEqual(f.launches, [])
  f.db.exec(`CREATE TRIGGER delay_notice BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'offline'); END`)
  f.at('2026-04-12T23:50:00')
  await Promise.all([scheduler.tick(), scheduler.tick()])
  assert.equal(f.box.plans.outbox().length, 1)
  assert.equal(f.box.recent().length, 0)
  f.db.exec('DROP TRIGGER delay_notice')
  await scheduler.tick()
  await scheduler.tick()
  assert.deepEqual(f.commands, ['/daily-note'])
  assert.equal(f.box.recent().length, 1)
  const row = f.box.ledger.details(f.box.recent()[0].id)
  assert.equal(row.mechanism, 'timer')
  assert.ok(row.notification)
  assert.match(row.body, /回合已结束.*未核实/)
  f.at('2026-04-13T23:50:00')
  await scheduler.tick()
  assert.equal(f.launches.length, 1)
  assert.deepEqual(f.commands, ['/daily-note', '/daily-note'])
  await scheduler.close()
  const restarted = dailyScheduler(f.box, f.createLead)
  await restarted.tick()
  assert.equal(f.box.recent().length, 2)
  assert.equal(f.commands.length, 2)
  await restarted.close()
})

test('未知后即使重新授权，旧进程仍在工作时也不启动第二个', async t => {
  const f = sample(t)
  await f.setup()
  const mock = t.mock.method(process, 'kill', (pid, signal) => {
    assert.deepEqual([pid, signal], [11, 0])
    throw Object.assign(Error(), { code: 'ESRCH' })
  })
  let exited = false, count = 0
  const scheduler = dailyScheduler(f.box, () => {
    if (++count > 1) return f.createLead()
    return { close() {}, exited: () => exited, async run({ beforeSend }) {
      assert.equal(beforeSend({ pid: 11, session: 'old' }), true)
      return { status: 'unknown' }
    } }
  })
  f.at('2026-04-12T23:50:00')
  await scheduler.tick()
  assert.equal(scheduler.busy(), true)
  await f.execute('enableDaily', f.enable)
  f.at('2026-04-13T23:50:00')
  await scheduler.tick()
  assert.equal(count, 1)
  assert.equal(f.box.plans.list()[0].last.status, 'blocked')
  exited = true
  f.at('2026-04-14T23:50:00')
  await scheduler.tick()
  assert.ok(mock.mock.callCount() > 0)
  assert.equal(count, 2)
  assert.deepEqual(f.commands, ['/daily-note'])
  await scheduler.close()
})

test('发送中重启后先确认旧进程已退出，停用期间的重新启用返回明确拒绝', async t => {
  const f = sample(t)
  await f.setup()
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
  t.after(() => child.stdin.end())
  await once(child, 'spawn')
  f.at('2026-04-12T23:50:00')
  const job = f.box.plans.claim()
  assert.ok(f.box.plans.beforeSend(job, { pid: child.pid, session: 'demo' }))
  await f.execute('disableDaily', { id: 1 })
  await assert.rejects(f.execute('enableDaily', f.enable), { code: 'invalid_input' })
  const reopened = inbox(f.home, undefined, f.clock)
  t.after(() => reopened.close())
  const scheduler = dailyScheduler(reopened, f.createLead)
  assert.equal(reopened.plans.list()[0].last.status, 'unknown')
  await f.execute('enableDaily', f.enable)
  f.at('2026-04-13T23:50:00')
  await scheduler.tick()
  assert.equal(reopened.plans.list()[0].last.status, 'blocked')
  assert.equal(f.launches.length, 0)
  const exit = once(child, 'exit')
  child.stdin.end()
  await exit
  f.at('2026-04-14T23:50:00')
  await scheduler.tick()
  assert.deepEqual(f.commands, ['/daily-note'])
  await scheduler.close()
})

test('接受停机后等待其他连接时不再调度', async t => {
  const f = sample(t)
  await f.setup()
  const scheduler = dailyScheduler(f.box, f.createLead)
  scheduler.stop()
  f.at('2026-04-12T23:50:00')
  await scheduler.tick()
  assert.deepEqual(f.launches, [])
  await scheduler.close()
})

test('旧决定接口不能批准计划，新接口可以确认同一请求', async t => {
  const f = sample(t)
  const host = runtime(f.home, f)
  try {
    await host.call('recordProject', f.register)
    const { id } = await host.call('terminalAction', { kind: 'enableDaily', project: 'work', time: '23:50', command: '/daily-note' })
    const decision = { id, approve: true }
    await assert.rejects(host.call('decideAction', decision), { code: 'invalid_input' })
    assert.deepEqual(f.box.plans.list(), [])
    assert.equal((await host.call('decideManagement', decision)).status, 'done')
    assert.equal(f.box.plans.list()[0].enabled, true)
  } finally { await host.close() }
})

for (const variation of ['template', 'rebind', 'launch', 'unknown', 'disable']) {
  test(`TIMER-02 ${variation} 阻塞或未知可查，不盲目重发`, async t => {
    const f = sample(t)
    const { id } = await f.setup()
    const scheduler = dailyScheduler(f.box, () => ({ close() {}, async run({ beforeSend }) {
      f.launches.push(true)
      if (variation === 'launch') throw Error('fixture')
      if (variation === 'disable') f.box.plans.disable(id)
      if (beforeSend({ pid: 11, session: 's1' })) f.commands.push(true)
      throw Error('no receipt')
    } }))
    if (variation === 'template') writeFileSync(f.template, 'changed')
    if (variation === 'rebind') {
      f.box.registry.register('work', 'local', f.cwd, 't9')
      f.box.registry.register('work', 'local', f.cwd)
    }
    f.at('2026-04-12T23:50:00')
    await scheduler.tick()
    await scheduler.tick()
    const [plan] = f.box.plans.list()
    assert.equal(f.launches.length, ['template', 'rebind'].includes(variation) ? 0 : 1)
    assert.equal(plan.last.status, variation === 'unknown' ? 'unknown' : 'blocked')
    assert.equal(f.commands.length, variation === 'unknown' ? 1 : 0)
    assert.equal(f.box.notifications.unread().length, 1)
    if (variation === 'unknown') assert.equal(plan.enabled, false)
    await scheduler.close()
  })
}

test('TIMER-03 Host 正式管理接口可查已加载计划，预览不触发，正式重开不重复', async t => {
  const f = sample(t)
  let host = runtime(f.home, f)
  try {
    await host.call('recordProject', f.register)
    await host.call('enableDaily', f.enable)
    assert.equal((await host.call('plans')).loaded, true)
    assert.equal(f.launches.length, 0)
    await host.close()
    f.at('2026-04-12T23:50:02')
    host = runtime(f.home, { ...f, preview: 'demo' })
    assert.equal((await host.call('plans')).loaded, false)
    await host.close()
    assert.equal(f.launches.length, 0)
    host = runtime(f.home, f)
    await host.call('plans')
    await host.close()
    host = runtime(f.home, f)
    const { plans } = await host.call('plans')
    assert.equal(plans[0].last.status, 'unverified')
    assert.equal(f.commands.length, 1)
  } finally { await host.close() }
})
