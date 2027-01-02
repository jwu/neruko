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

test('旧 existing 可被计划和手动重新领取，保留快照、回报及领取顺序', t => {
  const { db, plans, snapshot, at, open } = setup(t, db => db.exec(`CREATE TABLE daily_runs (
    day TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
    started INTEGER, pid INTEGER, session TEXT, reported INTEGER NOT NULL DEFAULT 0,
    source TEXT, argument TEXT, snapshot TEXT, artifact TEXT);
    INSERT INTO daily_runs(day,key,status,reason,reported,source,argument,snapshot,artifact) VALUES
      ('2026-03-06','ack','existing','旧',1,'manual','03-06','{"version":5}',NULL),
      ('2026-03-07','pending','existing','保留',0,'manual','','{"version":6}','{"bytes":9}')`))
  plans.enable(snapshot)
  assert.match(plans.list()[0].nextAt, /^2026-03-07/)
  db.exec('BEGIN IMMEDIATE')
  assert.ok(plans.manual(snapshot, '2026-03-06', '03-06').job)
  db.exec('ROLLBACK')
  assert.equal(db.prepare('SELECT key FROM daily_runs WHERE reported=1').get().key, 'ack')
  const first = plans.manual(snapshot, '2026-03-06', '03-06').job
  plans.finish(first, { status: 'blocked', invoked: false })
  at('2026-03-07T23:50:00')
  const job = plans.claim()
  assert.equal(plans.claim(), undefined)
  const before = { bytes: 9 }, artifact = { bytes: 10 }
  assert.ok(plans.beforeSend(job, { ...session, before }))
  db.close()
  const second = open().plans
  assert.deepEqual(second.runById(job.key).before, before)
  assert.equal(second.runById(job.key).invoked, null)
  assert.ok(second.finish(job, { status: 'failed', invoked: true, artifact }))
  assert.equal(second.manual(snapshot, job.day, '').run.runId, job.key)
  assert.deepEqual(second.runs().map(row => row.runId), [job.key, first.key, 'pending', 'ack'])
  assert.equal(second.savedSnapshot('ack'), '{"version":5}')
  assert.equal(second.savedSnapshot('pending'), '{"version":6}')
  assert.equal(second.savedSnapshot('missing'), null)
  assert.equal(second.runById('pending').invoked, false)
  assert.equal(second.runById('ack').status, 'existing')
  assert.deepEqual(second.outbox().map(row => row.key), [first.key, 'pending', job.key])
  assert.deepEqual(second.outbox()[1].artifact, before)
  for (const row of [second.runs()[0], second.runById(job.key), second.outbox()[2]]) {
    assert.deepEqual(row.before, before)
    assert.deepEqual(row.artifact, artifact)
    assert.equal(row.invoked, true)
  }
  assert.equal(second.ack('ack'), false)
  assert.equal(second.ack('pending'), true)
  assert.equal(open().plans.ack('pending'), false)
})

test('计划未调用时允许显式新请求，保持原计划回执及当日日历上界', t => {
  const { db, plans, at, snapshot, open } = setup(t)
  plans.enable(snapshot)
  at('2026-03-07T23:50:00')
  const job = plans.claim()
  plans.finish(job, { status: 'blocked', invoked: false })
  const retry = plans.manual(snapshot, job.day, '').job
  assert.notEqual(retry.key, job.key)
  assert.equal(plans.list()[0].last.status, 'blocked')
  assert.ok(plans.beforeSend(retry, { ...session, before: { state: 'absent' } }))
  plans.finish(retry, { status: 'failed', invoked: false })
  assert.equal(plans.claim(), undefined)
  assert.equal(plans.available(job.day), true)
  const next = plans.manual(snapshot, job.day, '').job
  assert.ok(plans.beforeSend(next, session))
  plans.finish(next, { status: 'failed', invoked: null })
  db.close()
  const second = open().plans
  assert.equal(second.manual(snapshot, job.day, '').run.runId, next.key)
  assert.deepEqual(second.runById(retry.key).before, { state: 'absent' })
  assert.deepEqual(second.outbox().map(row => row.invoked), [false, false, null])
  assert.equal(second.list()[0].last.status, 'blocked')
})

test('可用性查询只读，排除忙碌、占用和未退出进程', t => {
  const { db, plans, snapshot } = setup(t)
  const day = '2026-03-07'
  assert.equal(plans.available(day), true)
  const { job } = plans.manual(snapshot, day, '')
  assert.equal(plans.available('2026-03-06'), false)
  assert.equal(plans.occupied(day).key, job.key)
  plans.beforeSend(job, session)
  plans.finish(job, { status: 'unknown', invoked: null })
  const probe = t.mock.method(process, 'kill', () => true)
  assert.equal(plans.available('2026-03-06'), false)
  probe.mock.mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  db.exec('PRAGMA query_only=ON')
  assert.equal(plans.available('2026-03-06'), true)
  assert.equal(plans.available(day), false)
  assert.equal(db.prepare('SELECT pid FROM daily_unresolved').get().pid, session.pid)
})

test('一次性认领和外层事务一起回滚，重开后按同一编号核对快照和回报', t => {
  const { db, plans, snapshot, open } = setup(t)
  const day = '2026-03-06'
  db.exec('BEGIN IMMEDIATE')
  const rolled = plans.manual(snapshot, day, '03-06')
  db.exec('ROLLBACK')
  assert.equal(plans.runById(rolled.run.runId), undefined)
  const { job, run } = plans.manual(snapshot, day, '03-06')
  assert.deepEqual(run, { runId: job.key, day, project: 'work', command: '/daily-note', argument: '03-06',
    source: 'manual', status: 'starting', reason: '', invoked: false })
  assert.equal(job.manual, true)
  assert.equal(job.argument, day)
  assert.deepEqual(plans.list(), [])
  db.close()
  const second = open().plans
  assert.deepEqual(second.manual(snapshot, day, day), { run })
  assert.equal(second.beforeSend(job, session), true)
  assert.equal(second.finish(job, { status: 'unverified', invoked: true }), true)
  const terminal = { ...run, status: 'unverified', invoked: true }
  assert.deepEqual(second.runs(), [terminal])
  assert.deepEqual(second.manual(snapshot, day, day), { run: terminal })
  assert.equal(second.outbox()[0].runId, job.key)
  assert.equal(second.outbox()[0].source, 'manual')
  second.ack(job.key)
  assert.deepEqual(open().plans.runById(job.key), terminal)
})

test('手动需核实范围和日期，拒绝忙碌请求不占用异日', t => {
  const { plans, snapshot, at } = setup(t)
  for (const day of ['2026-02-29', '2026-03-08', '2026-3-7'])
    assert.throws(() => plans.manual(snapshot, day, day), { code: 'invalid_input' })
  assert.throws(() => plans.manual(snapshot, '2026-03-06', ''), { code: 'invalid_input' })
  assert.throws(() => plans.manual({ ...snapshot, project: 'other' }, '2026-03-07', ''), /范围/)
  plans.enable(snapshot)
  at('2026-03-07T23:50:00')
  const job = plans.claim()
  assert.throws(() => plans.manual(snapshot, '2026-03-05', '03-05'), { code: 'invalid_input' })
  assert.equal(plans.runs().length, 1)
  plans.finish(job, { status: 'failed' })
  assert.ok(plans.manual(snapshot, '2026-03-05', '03-05').job)
})

test('手动不受计划停用影响，跨午夜仍在 120 秒内，产物元数据持久化', t => {
  const { plans, snapshot, at, open } = setup(t)
  const { id } = plans.enable(snapshot)
  at('2026-03-07T23:59:00')
  const { job } = plans.manual(snapshot, '2026-03-06', '03-06')
  plans.disable(id)
  at('2026-03-08T00:00:59')
  assert.equal(plans.beforeSend(job, session), true)
  const artifact = { path: '2026-03-06.md', bytes: 12, digest: 'fixture' }
  assert.equal(plans.finish(job, { status: 'completed', artifact }), true)
  const second = open().plans
  assert.deepEqual(second.runById(job.key).artifact, artifact)
  assert.deepEqual(second.runs()[0].artifact, artifact)
  assert.equal(second.list()[0].enabled, false)
})

for (const condition of ['超时', '回拨', '篡改快照', '变更日期参数', '撤权']) {
  test(`手动发送前${condition}拦截并保留原编号`, t => {
    const { plans, snapshot, at, revoke } = setup(t)
    const { job } = plans.manual(snapshot, '2026-03-07', '')
    if (condition === '超时') at('2026-03-07T23:51:59')
    if (condition === '回拨') at('2026-03-07T23:49:58')
    if (condition === '篡改快照') job.snapshot.version++
    if (condition === '变更日期参数') job.argument = '03-07'
    if (condition === '撤权') revoke()
    assert.equal(plans.beforeSend(job, session), false)
    const run = plans.runById(job.key)
    assert.equal(run.status, 'blocked')
    assert.equal(run.invoked, false)
    assert.equal(plans.occupied(job.day), undefined)
    if (condition !== '撤权') assert.notEqual(plans.manual(snapshot, job.day, '').job.key, job.key)
  })
}

test('手动失联重启保留计划，旧进程退出前不允许再启动', t => {
  const { db, plans, at, snapshot, open } = setup(t)
  plans.enable(snapshot)
  const generation = plans.generation()
  const { job } = plans.manual(snapshot, '2026-03-07', '')
  assert.equal(plans.beforeSend(job, session), true)
  db.close()
  const second = open().plans
  second.recover()
  assert.equal(second.generation(), generation)
  assert.equal(second.list()[0].enabled, true)
  assert.equal(second.manual(snapshot, job.day, '').run.status, 'unknown')
  const probe = t.mock.method(process, 'kill', () => true)
  at('2026-03-08T23:50:00')
  assert.throws(() => second.manual(snapshot, '2026-03-08', ''), { code: 'invalid_input' })
  assert.equal(second.claim(), undefined)
  assert.equal(second.list()[0].last.status, 'blocked')
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [[session.pid, 0], [session.pid, 0]])
  probe.mock.mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  at('2026-03-09T23:50:00')
  assert.equal(second.claim().day, '2026-03-09')
})

test('今天手动占用顺延排期，补记按空档合并，旧日手动不回拨计划', t => {
  const { plans, snapshot, at } = setup(t)
  plans.enable(snapshot)
  at('2026-03-12T10:00:00')
  for (const day of ['2026-03-09', '2026-03-11', '2026-03-12']) {
    const { job } = plans.manual(snapshot, day, day)
    assert.ok(plans.beforeSend(job, session))
    assert.equal(plans.finish(job, { status: 'completed', invoked: true }), true)
  }
  assert.match(plans.list()[0].nextAt, /^2026-03-13/)
  at('2026-03-12T23:50:00')
  assert.equal(plans.claim(), undefined)
  const missed = plans.outbox().filter(row => row.status === 'missed')
  assert.deepEqual(missed.map(row => row.day), ['2026-03-08', '2026-03-10'])
  assert.match(missed[0].reason, /03-07.*03-08/)
  assert.match(missed[1].reason, /03-10.*03-10/)
  const retry = plans.manual(snapshot, missed[0].day, '03-08').job
  assert.notEqual(retry.key, missed[0].key)
  assert.equal(plans.runById(missed[0].key).status, 'missed')
  plans.finish(retry, { status: 'blocked', invoked: false })
  plans.finish(plans.manual(snapshot, '2026-03-06', '03-06').job, { status: 'existing' })
  at('2026-03-07T23:50:00')
  assert.equal(plans.claim(), undefined)
  at('2026-03-13T23:50:00')
  const job = plans.claim()
  assert.equal(plans.manual(snapshot, job.day, '').run.runId, job.key)
})

test('旧库的计划记录可查，最近二十条按领取顺序返回', t => {
  const { plans, snapshot, open } = setup(t, db => db.exec(`CREATE TABLE daily_runs (
    day TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
    started INTEGER, pid INTEGER, session TEXT, reported INTEGER NOT NULL DEFAULT 0);
    INSERT INTO daily_runs(day,key,status,reason) VALUES('2026-03-07','old','completed','完成')`))
  const old = { runId: 'old', day: '2026-03-07', project: 'work', command: '/daily-note', argument: '',
    source: 'scheduled', status: 'completed', reason: '完成', invoked: null }
  assert.deepEqual(plans.manual(snapshot, old.day, ''), { run: old })
  for (let i = 21; i >= 1; i--) {
    const day = `2026-02-${String(i).padStart(2, '0')}`
    plans.finish(plans.manual(snapshot, day, day).job, { status: 'existing' })
  }
  const second = open().plans
  assert.equal(second.runs().length, 20)
  assert.equal(second.runs()[0].day, '2026-02-01')
  assert.deepEqual(second.runById('old'), old)
})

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

for (const mixed of [false, true]) test(`独立线程${mixed ? '手动与计划' : '计划之间'}同时抢占同一日，只有一个连接拿到任务`, async t => {
  const { db, plans, snapshot, file } = setup(t)
  plans.enable(snapshot)
  if (mixed) db.exec(`INSERT INTO daily_runs(day,key,status,reason,source)
    VALUES('2026-03-07','legacy','existing','旧核验','manual')`)
  const source = `
    import { parentPort, workerData } from 'node:worker_threads'
    import { DatabaseSync } from 'node:sqlite'
    import { dailyPlans } from '${new URL('../src/core/daily-plans.js', import.meta.url).href}'
    const db = new DatabaseSync(workerData.file, { timeout: 3000 })
    const plans = dailyPlans(db, () => {}, () => workerData.now)
    parentPort.postMessage('ready')
    parentPort.once('message', mode => {
      const result = mode === 'manual' ? plans.manual(workerData.snapshot, '2026-03-07', '') : { job: plans.claim() }
      db.close()
      parentPort.postMessage(result)
    })`
  const workerData = { file, snapshot, now: Date.parse('2026-03-07T23:50:00') }
  const modes = mixed ? ['manual', 'claim', 'manual'] : ['claim', 'claim']
  const workers = modes.map(() => new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData }))
  t.after(() => Promise.all(workers.map(w => w.terminate())))
  await Promise.all(workers.map(w => once(w, 'message')))
  const results = await Promise.all(workers.map(async (w, i) => {
    const result = once(w, 'message')
    w.postMessage(modes[i])
    return (await result)[0]
  }))
  const jobs = results.map(result => result.job).filter(Boolean)
  assert.equal(jobs.length, 1)
  if (mixed) {
    assert.equal(plans.runById('legacy').invoked, false)
    assert.deepEqual(plans.outbox().map(row => row.key), ['legacy'])
  }
  for (const [i, mode] of modes.entries()) if (mode === 'manual') assert.equal(results[i].run.runId, jobs[0].key)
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
