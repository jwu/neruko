import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { dailyPlans } from '../src/core/daily-plans.js'

const session = { pid: 123, session: 'test-session' }

function setup(t, initialize) {
  const home = mkdtempSync(join(tmpdir(), 'neruko-calendar-'))
  const file = join(home, 'inbox.sqlite')
  const connections = new Set()
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  if (initialize) {
    const db = new DatabaseSync(file)
    try { initialize(db) } finally { db.close() }
  }
  const snapshot = { project: 'work', machine: 'local', cwd: join(home, 'sample'), version: 1,
    identity: 'fixture', time: '23:50', command: '/daily-note' }
  let now, revoked = false
  function at(time) { now = Date.parse(time) }
  at('2026-03-07T23:49:59')
  function open() {
    const db = new DatabaseSync(file)
    connections.add(db)
    const plans = dailyPlans(db, saved => {
      assert.deepEqual(saved, snapshot)
      if (revoked) throw Error('private detail')
    }, () => now)
    return { db, plans }
  }
  return { ...open(), file, open, snapshot, at, revoke() { revoked = true } }
}

test('启用严格取下次，嵌套事务可回滚，重复启用和多连接共用同一日记录', t => {
  const { db, plans, at, open, snapshot } = setup(t)
  db.exec('BEGIN IMMEDIATE')
  const { id } = plans.enable(snapshot)
  assert.equal(plans.disable(id).enabled, false)
  db.exec('ROLLBACK')
  assert.deepEqual(plans.list(), [])
  at('2026-03-07T23:50:00')
  assert.match(plans.enable(snapshot).nextAt, /^2026-03-08T23:50:00[+-]\d\d:\d\d$/)
  assert.equal(plans.enable(snapshot).id, id)
  assert.equal(plans.claim(), undefined)
  const second = open().plans
  at('2026-03-08T23:50:59')
  const job = plans.claim()
  assert.deepEqual(job.snapshot, snapshot)
  assert.equal(second.claim(), undefined)
  assert.equal(plans.beforeSend(job, session), true)
  assert.equal(second.beforeSend(job, session), false)
  assert.equal(plans.finish(job, { status: 'completed', reason: '完成' }), true)
  assert.equal(second.finish(job, { status: 'failed' }), false)
  assert.deepEqual(second.list()[0].last, { day: job.day, status: 'completed', reason: '完成' })
  db.close()
  const reopened = open().plans
  assert.equal(reopened.claim(), undefined)
  const [event] = reopened.outbox()
  assert.equal(event.project, 'work')
  assert.equal(event.day, '2026-03-08')
  second.ack(event.key)
  assert.deepEqual(reopened.outbox(), [])
})

test('兼容已有库，时区和夏令时按当地日历重算，回拨不重放', t => {
  const old = process.env.TZ
  t.after(() => { if (old === undefined) delete process.env.TZ; else process.env.TZ = old })
  process.env.TZ = 'America/New_York'
  const { db: reopened, plans, snapshot, at } = setup(t, db => db.exec(`CREATE TABLE timers (
    id INTEGER PRIMARY KEY, project TEXT, due INTEGER, period INTEGER, body TEXT);
    INSERT INTO timers VALUES(1,'sample',1,1,'original')`))
  assert.equal(reopened.prepare('SELECT body FROM timers').get().body, 'original')
  assert.equal(plans.enable(snapshot).nextAt, '2026-03-07T23:50:00-05:00')
  at('2026-03-07T23:50:00')
  const job = plans.claim()
  assert.equal(plans.finish(job, { status: 'failed', reason: '启动失败' }), true)
  assert.equal(plans.list()[0].nextAt, '2026-03-08T23:50:00-04:00')
  process.env.TZ = 'America/Los_Angeles'
  assert.equal(plans.list()[0].nextAt, '2026-03-08T23:50:00-07:00')
  at('2026-03-07T23:50:00')
  assert.equal(plans.claim(), undefined)
  at('2026-03-08T23:50:00')
  assert.equal(plans.claim().day, '2026-03-08')
  at('2026-03-06T23:50:00')
  assert.equal(plans.claim(), undefined)
})

test('错过多日合并回报，跳过到点分钟不补跑，次日可正常执行', t => {
  const { plans, snapshot, at, open } = setup(t)
  plans.enable(snapshot)
  at('2026-03-12T23:51:00')
  const second = open().plans
  assert.equal(second.claim(), undefined)
  assert.equal(plans.claim(), undefined)
  const [missed] = plans.outbox()
  assert.equal(missed.status, 'missed')
  assert.match(missed.reason, /03-07.*03-12/)
  at('2026-03-12T23:50:00')
  assert.equal(plans.claim(), undefined)
  at('2026-03-15T23:50:01')
  assert.equal(second.claim().day, '2026-03-15')
  assert.deepEqual(plans.outbox().map(item => item.day), ['2026-03-12', '2026-03-14'])
})

test('范围固定，撤权后启用和领取均需复验，停用不依赖原授权', t => {
  const { plans, snapshot, at, revoke } = setup(t)
  const initial = plans.generation()
  for (const invalid of [{ project: 'other' }, { machine: 'remote' }, { command: '/other' }, { time: '23:51' }])
    assert.throws(() => plans.enable({ ...snapshot, ...invalid }), /范围/)
  assert.equal(plans.generation(), initial)
  const { id } = plans.enable(snapshot)
  const generation = plans.generation()
  assert.notEqual(generation, initial)
  revoke()
  assert.throws(() => plans.enable(snapshot))
  at('2026-03-07T23:50:01')
  assert.equal(plans.claim(), undefined)
  assert.equal(plans.outbox()[0].status, 'blocked')
  assert.doesNotMatch(plans.outbox()[0].reason, /private/)
  assert.equal(plans.disable(id).nextAt, null)
  assert.notEqual(plans.generation(), generation)
  const disabled = plans.generation()
  plans.disable(id)
  assert.notEqual(plans.generation(), disabled)
})

test('独立线程同时抢占同一日，只有一个连接拿到任务', async t => {
  const { plans, snapshot, file } = setup(t)
  plans.enable(snapshot)
  const source = `
    import { parentPort, workerData } from 'node:worker_threads'
    import { DatabaseSync } from 'node:sqlite'
    import { dailyPlans } from '${new URL('../src/core/daily-plans.js', import.meta.url).href}'
    const db = new DatabaseSync(workerData.file, { timeout: 3000 })
    const plans = dailyPlans(db, () => {}, () => workerData.now)
    parentPort.postMessage('ready')
    parentPort.once('message', () => {
      const job = plans.claim()
      db.close()
      parentPort.postMessage(job)
    })`
  const workerData = { file, now: Date.parse('2026-03-07T23:50:00') }
  const workers = [1, 2].map(() => new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData }))
  t.after(() => Promise.all(workers.map(w => w.terminate())))
  await Promise.all(workers.map(w => once(w, 'message')))
  const jobs = await Promise.all(workers.map(w => {
    const result = once(w, 'message')
    w.postMessage('claim')
    return result
  }))
  assert.equal(jobs.flat().filter(Boolean).length, 1)
})

test('发送许可必须独立提交，外层回报事务回滚后仍可重新发布', t => {
  const { plans, at, snapshot, db } = setup(t)
  plans.enable(snapshot)
  at('2026-03-07T23:50:00')
  const job = plans.claim()
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => plans.beforeSend(job, session))
  db.exec('ROLLBACK')
  assert.equal(plans.beforeSend(job, session), true)
  assert.equal(plans.finish(job, { status: 'failed' }), true)
  const [event] = plans.outbox()
  db.exec('BEGIN IMMEDIATE')
  assert.equal(plans.ack(event.key), true)
  db.exec('ROLLBACK')
  assert.deepEqual(plans.outbox(), [event])
})

for (const condition of ['停用再启用', '撤权', '改命令', '无效会话', '超时', '跨日', '回拨']) {
  test(`发送前${condition}，拦截且不重试`, t => {
    const { plans, snapshot, at, revoke } = setup(t)
    const { id } = plans.enable(snapshot)
    at('2026-03-07T23:50:05')
    const job = plans.claim()
    if (condition === '停用再启用') { plans.disable(id); plans.enable(snapshot) }
    if (condition === '撤权') revoke()
    if (condition === '改命令') job.command = '/other'
    if (condition === '超时') at('2026-03-07T23:52:00')
    if (condition === '跨日') at('2026-03-08T23:50:00')
    if (condition === '回拨') at('2026-03-07T23:50:01')
    assert.equal(plans.beforeSend(job, condition === '无效会话' ? { ...session, pid: 0 } : session), false)
    assert.equal(plans.outbox()[0].status, 'blocked')
    at('2026-03-07T23:50:55')
    assert.equal(plans.claim(), undefined)
    assert.equal(plans.beforeSend(job, session), false)
  })
}

test('发送记录提交期间跨日，拒绝交付已过期的命令', t => {
  const { db, snapshot } = setup(t)
  let now = Date.parse('2026-03-07T23:49:00'), crossing = false
  const plans = dailyPlans(db, () => {}, () => crossing && !db.isTransaction ? Date.parse('2026-03-08T00:01:00') : now)
  plans.enable(snapshot)
  now += 60000
  const job = plans.claim()
  crossing = true
  assert.equal(plans.beforeSend(job, session), false)
  assert.equal(plans.list()[0].last.status, 'blocked')
})

for (const sending of [false, true]) {
  test(`重启恢复${sending ? '发送中' : '启动中'}记录，不重发，回报持久化`, t => {
    const { plans, db, snapshot, at, open } = setup(t)
    plans.enable(snapshot)
    at('2026-03-07T23:50:00')
    const job = plans.claim()
    if (sending) assert.equal(plans.beforeSend(job, session), true)
    assert.deepEqual(plans.outbox(), [])
    const generation = plans.generation()
    db.close()
    const recovered = open().plans
    recovered.recover()
    recovered.recover()
    assert.equal(recovered.claim(), undefined)
    assert.equal(recovered.finish(job, { status: 'completed' }), false)
    assert.equal(recovered.list()[0].enabled, !sending)
    assert.equal(recovered.generation() !== generation, sending)
    const events = open().plans.outbox()
    assert.deepEqual(events.map(row => row.status), [sending ? 'unknown' : 'blocked'])
    assert.equal(recovered.ack(events[0].key), true)
    assert.deepEqual(open().plans.outbox(), [])
    at('2026-03-08T23:50:00')
    if (sending) {
      assert.equal(recovered.claim(), undefined)
      assert.match(recovered.enable(snapshot).nextAt, /^2026-03-09/)
    } else assert.equal(recovered.claim().day, '2026-03-08')
  })
}

test('同日启动可宽限一分钟，跨日忙碌拦截，未知结果停用', t => {
  const { plans, snapshot, at } = setup(t)
  plans.enable(snapshot)
  at('2026-03-07T23:50:59')
  const job = plans.claim()
  at('2026-03-07T23:51:12')
  assert.equal(plans.beforeSend(job, session), true)
  at('2026-03-08T23:50:00')
  assert.equal(plans.claim(), undefined)
  assert.deepEqual(plans.list()[0].current, { day: job.day, status: 'sending' })
  assert.equal(plans.outbox()[0].status, 'blocked')
  assert.equal(plans.finish(job, { status: 'unknown', reason: '无法核实' }), true)
  assert.equal(plans.list()[0].last.status, 'unknown')
  assert.equal(plans.list()[0].enabled, false)
  at('2026-03-09T23:50:00')
  assert.equal(plans.claim(), undefined)
})
