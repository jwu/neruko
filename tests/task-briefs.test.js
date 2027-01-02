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
function fixture(t, text = labels.join('、')) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-briefs-'))
  let box = inbox(dir)
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  t.after(() => { db.close(); box.close(); rmSync(dir, { recursive: true, force: true }) })
  box.registry.register('demo', 'local', dir, 'fake')
  box.notifications.track({ project: 'demo', actionId: taskId, text }, { address: 'fake' }, 0)
  return { box, db, dir, reopen() { box.close(); box = inbox(dir); return box } }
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

test('EVT-06 冲突标签和未知组不能清除单项待决，明确组仍校验顺序和完成终态', t => {
  const { box } = fixture(t)
  const post = (eventId, result, kind, sequence, original = taskId) => box.report('demo', kind === 'ask' ? 'ask' : 'info',
    JSON.stringify({ taskId: original, eventId, result, kind, sequence }))
  const q = post('q', 'DEP-09 选择哪个？', 'ask', 1)
  assert.throws(() => post('x', '[TRACE-01] 已完成。', 'finish', 2, 'DEP-09'), { code: 'invalid_input' })
  post('mixed', 'DEP-09 、OTHER-02 已完成。', 'finish', 2)
  post('group', 'DEP-09 , TRACE-01 已完成。', 'finish', 2)
  assert.throws(() => post('stale', 'TRACE-01、 DEP-09 已完成。', 'finish', 1), { code: 'invalid_input' })
  assert.deepEqual(box.pending().map(r => r.id), [q])
  assert.throws(() => post('late', 'DEP-09、TRACE-01 卡住。', 'blocked', 6), { code: 'invalid_input' })
  assert.deepEqual(box.pending().map(r => r.id), [q])
})

for (const kind of ['blocked', 'ask']) for (const first of ['finish', kind]) {
  test(`多项派发未标子项，先 ${first} 再 ${first === kind ? 'finish' : kind}，重开后各自保留`, t => {
    const { box, reopen } = fixture(t)
    const post = (store, event, sequence) => {
      const result = { finish: '已完成。', blocked: '缺少授权。', ask: '请决定。' }[event]
      const body = JSON.stringify({ taskId, eventId: event, kind: event, result, sequence })
      const envelope = event === 'ask' ? 'ask' : 'info'
      const id = store.report('demo', envelope, body)
      assert.equal(store.report('demo', envelope, body), id)
      assert.throws(() => store.report('demo', envelope, body.replace(result, '修改结果。')), { code: 'invalid_input' })
      return id
    }
    const a = post(box, first, 5)
    const reopened = reopen()
    const b = post(reopened, first === kind ? 'finish' : kind, 1)
    for (const id of [a, b]) {
      assert.equal(reopened.events.claim().report, id)
      reopened.events.complete(id)
    }
    const rows = reopened.notifications.briefs()
    assert.equal(new Set(rows.map(r => r.key)).size, 2)
    assert.deepEqual(rows.map(r => r.status), ['completed', kind === 'ask' ? 'decision' : 'blocked'])
    const pending = kind === 'ask' ? [first === kind ? a : b] : []
    assert.deepEqual(rows[1].pending, pending)
    assert.deepEqual(reopened.pending().map(r => r.id), pending)
  })
}

test('多项派发未标子项的完成不能截断后续旧文本回报', t => {
  const { box, db } = fixture(t)
  const finish = box.report('demo', 'info', `[任务 ${taskId}] 已完成。`)
  box.notifications.ingest()
  assert.equal(db.prepare('SELECT completed FROM tracked_sends').get().completed, 0)
  const blocked = box.report('demo', 'info', `[任务 ${taskId}] 受阻：缺授权。`)
  const ask = box.report('demo', 'ask', `[任务 ${taskId}] 是否继续？`)
  for (const id of [finish, blocked, ask]) {
    assert.equal(box.events.claim().report, id)
    box.events.complete(id)
  }
  assert.deepEqual(box.notifications.briefs().map(r => r.reportId), [finish, blocked, ask])
  assert.deepEqual(box.pending().map(r => r.id), [ask])
})

test('旧委托从原文补足子项后，匿名完成仍允许后续无号旧文本提示', t => {
  const { box, db, reopen } = fixture(t)
  db.exec(`UPDATE task_origins SET labels='["DEP-09"]',request='DEP-09 和 [TRACE] 调查';
    UPDATE tracked_sends SET labels='["DEP-09"]'`)
  const finish = box.report('demo', 'info', '已完成。')
  box.notifications.ingest()
  const reopened = reopen()
  const blocked = reopened.report('demo', 'info', '受阻：没有授权。')
  reopened.notifications.ingest()
  assert.deepEqual(reopened.notifications.briefs().map(r => [r.reportId, r.taskId]), [[finish, '未关联'], [blocked, '未关联']])
  assert.equal(reopened.events.claim(), undefined)
})

test('report-once 同文不同号分别待决，重放沿用原编号，旧式同文保留原件和合并关系', t => {
  const { box, db, reopen } = fixture(t)
  const question = '[TUI-09] 是否继续？'
  const ask = event => box.report('demo', 'ask', question, undefined, undefined, { event })
  const original = ask(), merged = ask(), first = ask('first'), second = ask('second')
  assert.equal(ask('first'), first)
  assert.deepEqual(box.pending().map(r => r.id), [original, first, second])
  const notice = db.prepare('SELECT id FROM notifications WHERE reportId=?').get(original)
  box.reply(first, '继续')
  const reopened = reopen()
  assert.equal(reopened.recent().length, 4)
  assert.equal(reopened.ledger.disposition(merged).notification, notice.id)
  assert.deepEqual(reopened.notifications.briefs()[0].pending, [second, original])
  assert.deepEqual(db.prepare('SELECT report,notification FROM notification_merges').all().map(r => [r.report, r.notification]),
    [[merged, notice.id]])
})

test('多项派发仅有派发号的旧式阻塞合并，同文稳定事件独立，已有待决仍可回复', t => {
  const { box, db } = fixture(t)
  const question = box.report('demo', 'ask', `[任务 ${taskId}] 是否继续？`)
  const post = event => box.report('demo', 'info', `[任务 ${taskId}] 受阻：缺授权。`, undefined, undefined, { event })
  const prior = post(), merged = post(), first = post('one'), second = post('two')
  box.notifications.ingest()
  assert.deepEqual(box.notifications.briefs().map(r => r.reportId), [question, prior, first, second])
  assert.equal(box.ledger.disposition(merged).notification, box.ledger.disposition(prior).notification)
  assert.equal(db.prepare(`SELECT n.reportId FROM notification_merges m JOIN notifications n ON n.id=m.notification
    WHERE m.report=?`).get(merged).reportId, prior)
  assert.deepEqual(box.pending().map(r => r.id), [question])
  box.reply(question, '继续')
})

test('单任务无编号阻塞保留待决，稳定事件号不能补造子项或验收权限', t => {
  const { box } = fixture(t, '[TUI-09] 检查布局')
  const ask = box.report('demo', 'ask', '[TUI-09] 是否继续？')
  const blocked = ['a', 'b'].map(event => box.report('demo', 'info', '阻塞：缺授权。', undefined, undefined, { event }))
  box.notifications.ingest()
  assert.deepEqual(box.notifications.briefs().filter(r => r.taskId === '未关联').map(r => r.reportId), blocked)
  assert.deepEqual(box.pending().map(r => r.id), [ask])
  assert.equal(box.events.claim().report, ask)
  box.events.complete(ask)
  assert.equal(box.events.claim(), undefined)
})

test('验收按项目轮转，项目内按回报号，跳过忙碌和正在验收的任务', t => {
  const { box, dir } = fixture(t)
  for (const project of ['alpha', 'zulu']) {
    box.registry.register(project, 'local', dir, project)
    box.notifications.track({ project, actionId: project, text: '检查布局' }, { address: project }, 0)
  }
  const post = (project, n) => box.report(project, 'info', JSON.stringify({ taskId: project === 'demo' ? taskId : project,
    eventId: 'event-' + n, kind: 'blocked', result: '受阻。' }))
  const first = post('demo', 1), second = post('demo', 2)
  const a = post('alpha', 1), z = post('zulu', 1), next = post('zulu', 2)
  assert.equal(box.events.claim().report, first)
  box.events.complete(first)
  assert.equal(box.events.claim().report, z)
  assert.equal(box.events.claim([taskId]).report, a)
  assert.equal(box.events.claim([taskId]), undefined)
  box.events.complete(z)
  assert.equal(box.events.claim().report, second)
  assert.equal(box.events.claim().report, next)
})

test('验收分批清理失效回报，下一次认领继续推进', t => {
  const { box, db } = fixture(t)
  for (let i = 0; i < 17; i++) {
    const id = box.report('demo', 'ask', JSON.stringify({ taskId, eventId: 'q' + i, kind: 'ask', result: '继续吗？' }))
    box.reply(id, '继续')
  }
  const valid = box.report('demo', 'info', JSON.stringify({ taskId, eventId: 'ok', kind: 'finish', result: '已完成。' }))
  assert.equal(box.events.claim(), undefined)
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE state='obsolete'").get().n, 16)
  assert.equal(box.events.claim().report, valid)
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
