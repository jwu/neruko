import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { deliveryQueue } from '../src/core/delivery-queue.js'

function fixture(t, beforeInstall = '') {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'))
  const file = join(dir, 'test.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function open(setup = '') {
    const db = new DatabaseSync(file)
    t.after(() => { if (db.isOpen) db.close() })
    db.exec(`CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, kind TEXT, body TEXT)`)
    if (setup) db.exec(setup)
    const queue = deliveryQueue(db)
    function add(source, kind = 'info', body = '样本') {
      db.exec('BEGIN IMMEDIATE')
      const report = db.prepare('INSERT INTO reports(kind,body) VALUES(?,?)').run(kind, body).lastInsertRowid
      queue.enqueue(report, { source, mechanism: 'direct' }, 1000)
      db.exec('COMMIT')
      return report
    }
    return { db, queue, add, open, row: id => db.prepare('SELECT * FROM inbox_queue WHERE report=?').get(id) }
  }
  return open(beforeInstall)
}

test('INBOX-03 旧回报不重放，外层回滚不留下半条消息，等待验收定稿', t => {
  const { db, add, queue } = fixture(t, `INSERT INTO reports VALUES(1,'info','旧版');
    CREATE TABLE task_events(report INTEGER PRIMARY KEY,state TEXT)`)
  db.exec(`BEGIN; INSERT INTO reports VALUES(2,'ask','回滚')`)
  queue.enqueue(2, { source: 'A', mechanism: 'timer' }, 1000)
  db.exec('ROLLBACK')
  const a = add('A'), b = add('B')
  db.exec(`INSERT INTO task_events VALUES(${a},'queued'),(${b},'running')`)
  assert.deepEqual(queue.claim(1000), [])
  db.exec(`UPDATE task_events SET state='ready'`)
  assert.deepEqual(queue.claim(1000).map(j => j.report), [a, b])
})

test('INBOX-03 多连接互斥，部分提交且重开只恢复空缺，迟到结果不能安排工作', t => {
  const { db, add, open, queue } = fixture(t)
  add('A'); add('B'); add('C')
  const other = open()
  const [a, b, c] = queue.claim(1000)
  assert.deepEqual(other.queue.claim(1000), [])
  const done = { action: 'investigate' }
  db.exec('CREATE TABLE work(report INTEGER PRIMARY KEY, action TEXT)')
  const arrange = (conn, job, result) => conn.prepare('INSERT INTO work VALUES(?,?)').run(job.report, result.action)
  assert.throws(() => queue.complete(a, done, (...args) => { arrange(...args); throw Error('中断') }, 1001), /中断/)
  assert.equal(other.row(a.report).state, 'Processing')
  assert.equal(other.db.prepare('SELECT ended FROM inbox_attempts WHERE report=?').get(a.report).ended, null)
  assert.deepEqual(other.db.prepare('SELECT * FROM work').all(), [])
  assert.equal(queue.complete({ ...a, report: b.report }, done, arrange, 1001), false)
  assert.equal(queue.complete(a, done, arrange, 1002), true)
  assert.equal(queue.complete(c, done, undefined, 1002), true)
  assert.equal(queue.complete({ ...b, report: a.report }, done, arrange, 1003), false)
  assert.equal(queue.complete(b, done, arrange, b.lease), false)
  db.close(); other.db.close()
  const fresh = open()
  assert.deepEqual(fresh.queue.claim(b.lease - 1), [])
  const jobs = fresh.queue.claim(b.lease)
  assert.deepEqual(jobs.map(j => j.report), [b.report])
  assert.notEqual(jobs[0].token, b.token)
  assert.equal(jobs[0].attempts, 2)
  assert.equal(fresh.queue.fail(b, '迟到', b.lease), false)
  assert.equal(fresh.queue.complete(b, done, arrange, b.lease), false)
  assert.equal(fresh.queue.complete(jobs[0], done, arrange, b.lease), true)
  const history = fresh.db.prepare('SELECT * FROM inbox_attempts WHERE report=? ORDER BY id').all(b.report)
  assert.deepEqual(history.map(h => h.outcome), ['Retry', 'Processed'])
  assert.equal(history[0].error, 'lease_expired')
  assert.equal(history[0].ended, b.lease)
  assert.deepEqual(JSON.parse(fresh.row(a.report).result), done)
  assert.deepEqual(fresh.db.prepare('SELECT report FROM work ORDER BY report').all().map(r => r.report), [a.report, b.report])
})

test('INBOX-03 退避逐次延长，失败保留原因，重开后人工恢复沿用原编号', t => {
  const { db, add, queue, row, open } = fixture(t)
  const report = add('A')
  let now = 1000
  for (const delay of [1000, 2000, 4000, 8000, 0]) {
    const [job] = queue.claim(now)
    assert.equal(queue.retry(report, now), false)
    assert.equal(queue.fail(job, Error('正文与凭据'), now), true)
    assert.equal(queue.fail(job, '重复', now), false)
    if (!delay) break
    now += delay
    assert.equal(row(report).due, now)
    assert.deepEqual(queue.claim(now - 1), [])
  }
  assert.equal(row(report).state, 'Failed')
  assert.equal(row(report).error, 'processing_failed')
  db.close()
  const next = open()
  assert.deepEqual(next.queue.claim(now), [])
  assert.equal(next.queue.retry(report, now), true)
  assert.equal(next.queue.retry(report, now), false)
  const [job] = next.queue.claim(now)
  assert.equal(job.report, report)
  assert.equal(next.queue.complete(job, { ok: true }, undefined, now), true)
  assert.equal(next.queue.retry(report, now), false)
  const history = next.db.prepare('SELECT started,ended,outcome,error FROM inbox_attempts WHERE report=? ORDER BY id').all(report)
  assert.deepEqual(history.map(h => h.outcome), ['Retry', 'Retry', 'Retry', 'Retry', 'Failed', 'Processed'])
  assert.deepEqual(history.map(h => h.started), [1000, 2000, 4000, 8000, 16000, 16000])
  assert.ok(history.every(h => h.ended === h.started))
  assert.equal(history[4].error, 'processing_failed')
  assert.equal(history[5].error, null)
})

test('INBOX-03 缺少结果不推进，诊断保留已知错误码', t => {
  const { add, queue, db } = fixture(t)
  add('A'); add('A')
  const [a, b] = queue.claim(1000)
  assert.equal(queue.complete(a, null, undefined, 1001), false)
  assert.equal(queue.fail(a, 'invalid_result', 1002), true)
  assert.equal(queue.fail(b, 'persist_failed', 1003), true)
  const history = db.prepare('SELECT error FROM inbox_attempts ORDER BY id').all()
  assert.deepEqual(history.map(h => h.error), ['invalid_result', 'persist_failed'])
})

test('INBOX-03 服务不可用时延后至多五分钟，不消耗失败次数', t => {
  const { add, queue, row } = fixture(t)
  const report = add('A')
  let now = 1000
  for (let i = 0; i < 12; i++) {
    const [job] = queue.claim(now)
    assert.equal(job.attempts, 1)
    assert.equal(queue.defer(job, now), true)
    assert.equal(queue.defer(job, now), false)
    now += Math.min(300000, 1000 * 2 ** i)
    assert.equal(row(report).due, now)
    assert.deepEqual(queue.claim(now - 1), [])
  }
  const [job] = queue.claim(now)
  assert.equal(queue.complete(job, { ok: true }, undefined, now), true)
})

test('INBOX-03 连续租期耗尽也会暂停，独立消息继续认领', t => {
  const { add, queue, row } = fixture(t)
  const report = add('A')
  let now = 1000
  for (let i = 1; i <= 5; i++) {
    const [job] = queue.claim(now)
    assert.equal(job.attempts, i)
    now = job.lease
  }
  const other = add('A')
  assert.deepEqual(queue.claim(now).map(j => j.report), [other])
  assert.equal(row(report).state, 'Failed')
  assert.equal(row(report).error, 'lease_expired')
})

test('INBOX-05 跨批轮转持久化，单来源普通旧项与待决各有一席', t => {
  const { db, queue, add, open } = fixture(t)
  const oldest = add('A')
  for (let i = 0; i < 6; i++) add('A', 'info', '紧急')
  const ask = add('A', 'ask')
  for (const s of 'BCDEFG') for (let i = 0; i < 4; i++) add(s)
  const jobs = queue.claim(1000)
  assert.equal(jobs.length, 8)
  assert.deepEqual(jobs.filter(j => j.source === 'A').map(j => j.report), [oldest, ask])
  assert.deepEqual([...new Set(jobs.map(j => j.source))], [...'ABCD'])
  db.close()
  assert.deepEqual([...new Set(open().queue.claim(1001).map(j => j.source))], [...'EFGA'])
})

test('INBOX-05 按 UTF-8 字节限制批次与来源，大消息不会反复被挤出', t => {
  const { add, queue } = fixture(t)
  const text = '中'.repeat(8000)
  for (const source of 'ABC') { add(source, 'info', text); add(source, 'ask', text) }
  const big = add('D', 'info', text.repeat(3))
  assert.deepEqual(queue.claim(1000).map(j => j.source), ['A', 'B'])
  assert.deepEqual(queue.claim(1001).map(j => j.source), ['C'])
  assert.deepEqual(queue.claim(1002).map(j => j.report), [big])
  assert.deepEqual(queue.claim(1003).map(j => j.kind), ['ask', 'ask'])
})
