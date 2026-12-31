import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { parseTaskEvent } from '../src/core/task-event.ts'

const taskId = '00000000-0000-4000-8000-000000000006'
const labels = ['TRACE-01', 'TUI-09', 'TRACE-02', 'DEP-09']
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-briefs-'))
  const box = inbox(dir)
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  t.after(() => { db.close(); box.close(); rmSync(dir, { recursive: true, force: true }) })
  box.registry.register('demo', 'local', dir, 'fake')
  box.notifications.track({ project: 'demo', actionId: taskId, text: labels.join('、') }, { address: 'fake' }, 0)
  return { box, db }
}

test('合发后按原任务更新阻塞和生效状态，重复回报不增加播报', t => {
  const { box } = fixture(t)
  const post = (eventId, result, kind) => {
    const body = JSON.stringify({ taskId, eventId, result, kind, deployment: kind === 'blocked' ? 'unknown' : 'deployed' })
    const report = box.report('demo', 'info', body)
    assert.equal(box.report('demo', 'info', body), report)
    assert.equal(box.events.claim().report, report)
    box.events.complete(report)
    return report
  }
  post('old', 'TUI-09 当前窗口仍为旧版。', 'blocked')
  const other = post('other', 'DEP-09 同版验证通过。', 'finish')
  const before = box.notifications.briefs()
  assert.equal(before.length, 2)
  const blocked = before.find(row => row.status === 'blocked')
  assert.match(blocked.summary, /仍为旧版/)
  const updated = post('new', 'TUI-09 当前窗口已切换，功能验证通过。', 'finish')
  const after = box.notifications.briefs()
  assert.equal(after.length, 2)
  assert.equal(after.find(row => row.key === blocked.key).reportId, updated)
  assert.ok(after.some(row => row.reportId === other))
  assert.ok(after.every(row => row.status === 'completed'))
})

test('EVT-06 旧库 #27 和 #28 从左端精确识别同一派发的两项交付，原样重试保留编号', t => {
  const { box, db } = fixture(t)
  const bodies = ['DEP-09 已本机部署 TUI-09。', 'TRACE-01、TRACE-02 已完成。'].map((result, i) =>
    JSON.stringify({ taskId, eventId: 'legacy-' + i, result, kind: 'finish' }))
  for (const [i, body] of bodies.entries()) {
    const event = parseTaskEvent(body)
    const id = i + 27
    db.prepare("INSERT INTO reports(id,lead,kind,body) VALUES(?,'demo','info',?)").run(id, body)
    db.prepare("INSERT INTO task_events VALUES(?,?,'demo','report',?,'finish',NULL,?,'ready')")
      .run(id, taskId, event.eventId, JSON.stringify(event))
    db.prepare("INSERT INTO notifications(reportId,project,taskId,status,summary,shown,identity) VALUES(?,'demo',?,'completed',?,1,?)")
      .run(id, labels.join('、'), event.result, 'event:' + id)
  }
  const raw = () => db.prepare('SELECT * FROM task_events ORDER BY report').all()
  const before = raw()
  const entries = box.notifications.briefs()
  assert.deepEqual(entries.map(r => [r.reportId, r.taskId, r.shown]), [[27, 'DEP-09', true], [28, 'TRACE-01、TRACE-02', true]])
  assert.deepEqual(bodies.map(body => box.report('demo', 'info', body)), [27, 28])
  assert.deepEqual(raw(), before)
  const next = { taskId, eventId: 'new', kind: 'finish', result: 'TRACE-02、TRACE-01 已补证据。' }
  box.report('demo', 'info', JSON.stringify(next))
  box.events.complete(box.events.claim().report)
  assert.deepEqual(box.notifications.briefs().map(row => row.key), entries.map(row => row.key))
  assert.equal(box.notifications.briefs()[1].reportId, 29)
  assert.equal(box.recent().length, 3)
})

test('EVT-06 旧委托从原文补足具名交付，匿名完成和尾部引用不能改变明确任务', t => {
  const { box, db } = fixture(t)
  db.exec(`UPDATE task_origins SET labels='["DEP-09"]',request='DEP-09 和 [TRACE] 调查';
    UPDATE tracked_sends SET labels='["DEP-09"]'`)
  const post = (eventId, result, kind) => box.report('demo', kind === 'ask' ? 'ask' : 'info',
    JSON.stringify({ taskId, eventId, result, kind }))
  const q = post('q', 'TRACE 选哪个？', 'ask')
  assert.equal(box.notifications.briefs()[0].taskId, 'TRACE')
  post('finish', 'DEP-09 已完成。', 'finish')
  assert.deepEqual(box.pending().map(r => r.id), [q])
  assert.throws(() => box.report('demo', 'info', JSON.stringify({ taskId: 'TRACE', eventId: 'alias',
    result: '完成。', kind: 'finish' })), { code: 'invalid_input' })
  const single = '00000000-0000-4000-8000-000000000007'
  box.notifications.track({ project: 'demo', actionId: single, text: '[A-01] 定字号' }, { address: 'fake' }, 2)
  const choice = box.report('demo', 'ask', JSON.stringify({ taskId: single, kind: 'ask', eventId: 'ask', result: '选哪种？' }))
  const anonymous = box.report('demo', 'info', '已完成。')
  const reference = box.report('demo', 'info', '已完成，参考 A-01。')
  box.notifications.ingest()
  assert.deepEqual(box.pending().map(r => r.id), [q, choice])
  assert.equal(box.notifications.briefs().find(r => r.reportId === anonymous).taskId, '未关联')
  assert.equal(db.prepare('SELECT 1 FROM task_events WHERE report=?').get(reference), undefined)
})

test('EVT-06 冲突标签和未知组不能清除单项待决，未归属仍校验顺序和完成终态', t => {
  const { box } = fixture(t)
  const post = (eventId, result, kind, sequence, original = taskId) => box.report('demo', kind === 'ask' ? 'ask' : 'info',
    JSON.stringify({ taskId: original, eventId, result, kind, sequence }))
  const q = post('q', 'DEP-09 选择哪个？', 'ask', 1)
  assert.throws(() => post('x', '[TRACE-01] 已完成。', 'finish', 2, 'DEP-09'), { code: 'invalid_input' })
  post('mixed', 'DEP-09 、OTHER-02 已完成。', 'finish', 2)
  post('group', 'DEP-09 , TRACE-01 已完成。', 'finish', 2)
  assert.throws(() => post('stale', 'TRACE-01、 DEP-09 已完成。', 'finish', 1), { code: 'invalid_input' })
  assert.deepEqual(box.pending().map(r => r.id), [q])
  post('anonymous', '已完成。', 'finish', 5)
  assert.throws(() => post('late', '卡住。', 'blocked', 6), { code: 'invalid_input' })
  assert.throws(() => post('reverse', '已完成。', 'finish', 1), { code: 'invalid_input' })
  assert.deepEqual(box.pending().map(r => r.id), [q])
})

test('EVT-06 不用事件号、未知编号、尾部引用或相似前缀猜测，已读待决超出历史窗口仍可见', t => {
  const { box } = fixture(t)
  function post(result, eventId, kind = 'finish') {
    box.report('demo', kind === 'ask' ? 'ask' : 'info', JSON.stringify({ taskId, eventId, kind, result }))
    const { report } = box.events.claim()
    box.events.complete(report)
    const row = box.notifications.briefs().find(entry => entry.reportId === report)
    box.notifications.acknowledge([row.id])
    return row
  }
  const question = post('DEP-09 是否需要部署？', 'q', 'ask')
  const rows = ['已完成 TUI-09。', 'TRACE-010 已完成。', 'TRACE-01、OTHER-03 已完成。', '已完成。']
    .map((result, i) => post(result, 'DEP-09:' + i))
  assert.equal(new Set(rows.map(row => row.key)).size, 4)
  assert.ok(rows.every(row => row.taskId === taskId))
  for (let i = 0; i < 41; i++) post('完成第 ' + i + ' 项。', 'x' + i)
  const snapshot = box.notifications.briefs()
  assert.equal(snapshot.length, 41)
  assert.deepEqual(snapshot.find(row => row.key === question.key).pending, [question.reportId])
  box.reply(question.reportId, '不用部署')
  assert.equal(box.notifications.briefs().length, 40)
})
