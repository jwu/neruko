import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { gap, installActionMetrics, metrics, rejected } from '../src/core/delivery-metrics.js'
import { deliveryQueue } from '../src/core/delivery-queue.js'

function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path)
  t.after(() => { if (db.isOpen) db.close() })
  db.exec('CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, kind TEXT, body TEXT)')
  const queue = deliveryQueue(db)
  const insert = db.prepare('INSERT INTO reports(kind,body) VALUES (?,?)')
  function send(source, count, now, kind = 'info') {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (let i = 0; i < count; i++) {
        const id = insert.run(kind, 'private body').lastInsertRowid
        queue.enqueue(id, { source, mechanism: 'direct' }, now)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (error.code === 'inbox_busy') rejected(db, source, now)
      throw error
    }
  }
  return { db, queue, send }
}

const busy = { code: 'inbox_busy', retryable: true, message: /请重试/ }
const minute = 60_000

test('新发信按成功时间统计，旧回执不补时间，未知回执独立计数', t => {
  const { db } = fixture(t)
  db.exec(`CREATE TABLE action_requests (id TEXT PRIMARY KEY, snapshot TEXT, status TEXT, result TEXT);
    INSERT INTO action_requests VALUES ('old','{"kind":"send","project":"A"}','done',NULL)`)
  installActionMetrics(db)
  const insert = db.prepare("INSERT INTO action_requests VALUES (?,?,'running',NULL)")
  for (const [id, project, kind] of [['sent', 'A', 'send'], ['uncertain', 'B', 'send'], ['other', 'B', 'start']])
    insert.run(id, JSON.stringify({ project, kind, text: 'private content' }))
  db.exec(`UPDATE action_requests SET status='done' WHERE id IN ('sent','other');
    UPDATE action_requests SET status='unknown',result='private outcome' WHERE id='uncertain'`)
  const now = Date.now()
  const snapshot = metrics(db, now)
  assert.equal(snapshot.global.sentPerMinute, 1)
  assert.equal(snapshot.global.unknownReceipts, 1)
  assert.equal(snapshot.sources.find(row => row.source === 'A').sentPerMinute, 1)
  assert.equal(snapshot.sources.find(row => row.source === 'B').unknownReceipts, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /private/)
  assert.equal(metrics(db, now + minute).global.sentPerMinute, 0)
})

test('单来源突发一万条，重开后仍为其他来源和待决项留出容量', t => {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-load-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'load.sqlite')
  const { db, send } = fixture(t, path)
  send('A', 10000, 0)
  assert.throws(() => send('A', 1, 0), busy)
  send('B', 1, 0)
  gap(db, 'B', 0)
  db.close()
  const reopened = fixture(t, path)
  const snapshot = metrics(reopened.db, 1)
  assert.equal(snapshot.global.states.Pending, 10001)
  assert.equal(snapshot.global.rejected, 1)
  assert.equal(snapshot.global.gaps, 1)
  assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM reports').get().n, 10001)
  assert.doesNotMatch(JSON.stringify(snapshot), /private/)
  const batch = reopened.queue.claim(1)
  assert.deepEqual(batch.map(job => job.source).sort(), ['A', 'A', 'B'])
  assert.equal(metrics(reopened.db, 1).global.states.Processing, 3)
  assert.throws(() => reopened.send('A', 1, 2), busy)
  reopened.send('B', 9999, 2)
  assert.throws(() => reopened.send('C', 1, 2), busy)
  reopened.send('A', 100, 2, 'ask')
  assert.throws(() => reopened.send('A', 1, 2, 'ask'), busy)
  reopened.send('C', 100, 2, 'ask')
  assert.throws(() => reopened.send('D', 1, 2, 'ask'), busy)
  assert.equal(metrics(reopened.db, 2).global.backlog, 20200)
})

test('退避占用容量，暂停单列，人工恢复重新计入等待', t => {
  const { db, queue, send } = fixture(t)
  send('A', 1, 0)
  let now = 0
  for (let attempt = 0; attempt < 5; attempt++) {
    const [job] = queue.claim(now)
    assert.ok(queue.fail(job, 'private error', now))
    const { global } = metrics(db, now)
    assert.equal(global.states.Retry, attempt < 4 ? 1 : 0)
    assert.equal(global.states.Failed, attempt < 4 ? 0 : 1)
    assert.equal(global.backlog, global.states.Retry)
    assert.equal(db.prepare('SELECT active FROM inbox_load').get().active, global.backlog)
    now += 1000 * 2 ** attempt
  }
  send('A', 10000, now)
  assert.throws(() => queue.retry(1, now), busy)
  assert.equal(metrics(db, now).global.states.Failed, 1)
  assert.equal(metrics(db, now).global.backlog, 10000)
  const [first] = queue.claim(now)
  assert.ok(queue.complete(first, { next: 'record' }, undefined, now))
  assert.ok(queue.retry(1, now))
  assert.equal(metrics(db, now).global.oldestWaitMs, now)
  assert.equal(db.prepare('SELECT active FROM inbox_load').get().active, 10000)
})

test('持续满载时先拒收，消费释放的容量允许按原来源重试', t => {
  const { db, queue, send } = fixture(t)
  send('A', 9900, 0)
  for (let i = 1; i <= 3; i++) {
    const now = i * minute
    send('A', i === 1 ? 100 : 60, now)
    if (i > 1) {
      for (let j = 0; j < 40; j++) assert.throws(() => send('A', 1, now), busy)
    }
    for (let j = 0; j < 30; j++) {
      for (const job of queue.claim(now)) assert.ok(queue.complete(job, {}, undefined, now))
    }
    const { global } = metrics(db, now)
    assert.equal(global.backlog, 9940)
    assert.equal(global.receivedPerMinute, i === 1 ? 100 : 60)
    assert.equal(global.processedPerMinute, 60)
    assert.equal(global.rejected, (i - 1) * 40)
  }
})

test('每分钟接收 100 条、消费 60 条，连续增长后告警，清空后解除', t => {
  const { db, queue, send } = fixture(t)
  function consume(count, now) {
    while (count > 0) {
      const batch = queue.claim(now)
      assert.ok(batch.length > 0 && batch.length <= count)
      for (const job of batch) assert.ok(queue.complete(job, { note: 'private result' }, undefined, now))
      count -= batch.length
    }
  }
  for (let i = 0; i < 3; i++) {
    send('A', 100, i * minute + 1)
    consume(60, i * minute + 2)
    const snapshot = metrics(db, (i + 1) * minute)
    for (const row of [snapshot.global, snapshot.sources[0]]) {
      assert.equal(row.receivedPerMinute, 100)
      assert.equal(row.processedPerMinute, 60)
      assert.equal(row.lastProcessed, i * minute + 2)
      assert.equal(row.backlog, 40 * (i + 1))
      assert.equal(row.alert, i === 2 ? 'growing' : null)
    }
    assert.doesNotMatch(JSON.stringify(snapshot), /private/)
  }
  assert.equal(metrics(db, 3 * minute).global.oldestWaitMs, 2 * minute - 1)
  assert.equal(metrics(db, 7 * minute).global.alert, 'overdue')
  consume(120, 7 * minute)
  const { global } = metrics(db, 7 * minute)
  assert.equal(global.backlog, 0)
  assert.equal(global.states.Processed, 300)
  assert.equal(global.alert, null)
  assert.equal(global.oldestWaitMs, 0)
})
