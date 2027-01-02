import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { openActions } from '../src/host/actions.ts'
import { terminalDecision } from '../src/terminal-decision.js'

const register = { kind: 'register', project: 'work', machine: 'local', cwd: '/fixture' }
const enable = { kind: 'enableDaily', project: 'work', time: '23:50', command: '/daily-note' }
const run = { kind: 'runNow', project: 'work', command: '/daily-note', argument: '01-02' }
const disable = { kind: 'disableDaily', project: 'work', id: 7 }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-plan-auth-'))
  inbox(dir).close()
  const calls = []
  let generation = 'first'
  const execute = {
    prepare(input) {
      const base = { ...register, kind: input.kind, address: '', bindingVersion: 1, identity: 'private', previous: null }
      if (input.kind === 'runNow') return { ...base, ...input, day: '2026-01-02', checkedOn: '2026-01-03', mode: 'execute-v2' }
      if (input.kind === 'register') return { ...base, ...input }
      return { ...base, time: enable.time, command: enable.command, generation,
        ...(input.id && { planId: input.id }), previous: { name: 'work', machine: 'local', cwd: '/fixture', address: null } }
    },
    confirm(snapshot) {
      if (snapshot.generation && snapshot.generation !== generation)
        throw Object.assign(Error('计划已变化'), { code: 'invalid_input' })
      calls.push(snapshot)
      return { message: '变更已保存' }
    },
  }
  let queue = openActions(dir, execute)
  t.after(() => { queue.close(); rmSync(dir, { recursive: true, force: true }) })
  function turn(id) {
    const requestId = `turn-${id}`
    queue.model.begin(requestId)
    return { id, requestId }
  }
  return { dir, calls, turn, execute, get queue() { return queue }, propose: (input, id) => queue.model.propose(input, turn(id)),
    reopen() { queue.close(); queue = openActions(dir, execute) }, change() { generation = 'second' } }
}

test('登记和每日计划只凭待确认快照执行，重开、重放和并发决定不重复授权', async t => {
  const f = fixture(t)
  for (const [i, input] of [register, enable, disable].entries()) {
    const row = await f.propose(input, i + 1)
    assert.equal(row.status, 'pending')
    assert.equal(row.confirmation.level, 'popup')
    assert.equal(row.kind, input.kind)
    assert.equal(row.address, '')
    for (const key of ['identity', 'bindingVersion', 'generation', 'taskId']) assert.ok(!(key in row))
    if (input !== register) {
      assert.equal(row.time, enable.time)
      assert.equal(row.command, enable.command)
      assert.equal(row.planId, input.id)
    }
    assert.equal(f.calls.length, i)
    f.reopen()
    assert.deepEqual(await f.propose(input, i + 1), row)
    const decision = { id: row.id, approve: true }
    await assert.rejects(f.queue.decide({ ...decision, cwd: '/other' }), { code: 'invalid_input' })
    await assert.rejects(f.queue.decide(decision, false), { code: 'invalid_input' })
    assert.equal(f.queue.model.list().find(row => row.id === decision.id).status, 'pending')
    const done = f.queue.decide(decision, true)
    await assert.rejects(f.queue.decide(decision), { code: 'not_pending' })
    assert.equal((await done).result, '变更已保存')
    assert.equal(f.calls.length, i + 1)
    assert.equal(f.calls[i].identity, 'private')
    assert.equal(f.calls[i].dispatchId, undefined)
    assert.deepEqual(f.queue.model.list(row.id), [])
    await assert.rejects(f.propose({ kind: 'send', project: 'work', taskId: row.id, followUp: 'progress' }, 20 + i), /任务未发送/)
  }
})

test('重开后旧核实提议不能复用为补写授权，只有新提议可跨轮合并', async t => {
  const f = fixture(t)
  const old = await f.propose(run, 1)
  const db = new DatabaseSync(join(f.dir, 'inbox.sqlite'))
  try {
    db.prepare(`UPDATE action_requests SET snapshot=json_set(json_remove(snapshot,'$.mode'),
      '$.existing',json('true'),'$.confirmation.impact','已有日记，只核实文件，不覆盖，不启动 Pi。') WHERE id=?`).run(old.id)
  } finally { db.close() }
  f.reopen()
  const replay = await f.propose(run, 1)
  assert.equal(replay.id, old.id)
  assert.match(replay.confirmation.reason, /失效/)
  const fresh = await f.propose(run, 2)
  assert.notEqual(fresh.id, old.id)
  assert.match(fresh.confirmation.impact, /补写/)
  assert.equal((await f.propose(run, 3)).id, fresh.id)
  assert.deepEqual(f.calls, [])
})

test('短屏未展示完整日期和命令前，Enter 只能翻页', async t => {
  const f = fixture(t)
  const row = await f.propose(run, 1)
  const decide = t.mock.fn(async () => ({ ...row, status: 'done' }))
  const ui = terminalDecision({ value: [row], start() {}, decide }, () => {}, text => [text], text => text, (_, text) => text)
  ui.key('\x07')
  const render = () => {
    const lines = []
    ui.overlay(lines, 90, 6)
    return lines.join('\n')
  }
  assert.match(render(), /一次.*同日[\s\S]*按模板.*原文.*补写[\s\S]*翻页 Enter/)
  ui.key('\r')
  assert.equal(decide.mock.callCount(), 0)
  assert.match(render(), /2026-01-02/)
  ui.key('\x1b[6~')
  assert.match(render(), /daily-note 2026-01-02[\s\S]*确认 Enter/)
  ui.key('\r')
  assert.equal(decide.mock.callCount(), 1)
})

test('立即运行只授权快照中的日期，旧接口和重放不能执行', async t => {
  const f = fixture(t)
  const row = await f.propose(run, 1)
  assert.equal(row.status, 'pending')
  assert.equal(row.day, '2026-01-02')
  assert.equal(row.argument, '01-02')
  assert.equal(row.command, run.command)
  assert.equal(row.time, undefined)
  assert.equal(row.confirmation.level, 'popup')
  f.reopen()
  assert.deepEqual(await f.propose(run, 1), row)
  const decision = { id: row.id, approve: true }
  await assert.rejects(f.queue.decide(decision, false), { code: 'invalid_input' })
  await assert.rejects(f.queue.decide({ ...decision, day: '2026-01-03' }, true), { code: 'invalid_input' })
  assert.deepEqual(f.calls, [])
  const ui = terminalDecision({ value: [row], start() {}, decide: (id, approve) => f.queue.decide({ id, approve }, true) },
    () => {}, text => [text], text => text, (_, text) => text)
  ui.key('\x07')
  const lines = []
  ui.overlay(lines, 90, 24)
  const frame = lines.join('\n')
  for (const field of ['work', '/fixture', '立即运行', '2026-01-02', '/daily-note 2026-01-02', '（01-02）', '一次', '同日', '不重复', '模型和工具', '按模板', '原文', '补写'])
    assert.ok(frame.includes(field), frame)
  assert.doesNotMatch(frame, /23:50/)
  ui.key('\r')
  await t.waitFor(() => assert.match(ui.receipt, /变更已保存/))
  await assert.rejects(f.queue.decide(decision, true), { code: 'not_pending' })
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].day, row.day)
  assert.equal(f.calls[0].checkedOn, '2026-01-03')
  assert.equal(f.calls[0].mode, 'execute-v2')
  assert.ok(!('existing' in f.calls[0]))
})

test('同轮调查互斥，跨轮只合并同一目录、计划编号和代次', async t => {
  const f = fixture(t)
  await f.queue.model.lead({ view: 'lead', project: 'missing' }, f.turn(1), 'turn')
  await assert.rejects(f.propose(register, 1), /只读调查/)
  const first = await f.propose(register, 2)
  assert.equal((await f.queue.model.lead({ view: 'lead', project: 'missing' }, f.turn(2), 'turn')).code, 'forbidden')
  assert.equal((await f.propose(register, 3)).id, first.id)
  assert.notEqual((await f.propose({ ...register, cwd: '/other' }, 4)).id, first.id)
  await f.queue.decide({ id: first.id, approve: false })
  assert.equal((await f.propose(register, 3)).status, 'cancelled')
  const old = await f.propose(disable, 5)
  assert.notEqual((await f.propose({ ...disable, id: 8 }, 6)).id, old.id)
  f.change()
  assert.notEqual((await f.propose(disable, 7)).id, old.id)
  assert.equal((await f.queue.decide({ id: old.id, approve: true })).status, 'failed')
  assert.deepEqual(f.calls, [])
})

test('计划回执缺失时保留未知状态，重开后相同快照不自动重试', async t => {
  const f = fixture(t)
  f.execute.confirm = snapshot => { f.calls.push(snapshot) }
  const row = await f.propose(enable, 1)
  const result = await f.queue.decide({ id: row.id, approve: true })
  assert.equal(result.status, 'unknown')
  f.reopen()
  assert.deepEqual(await f.propose(enable, 2), result)
  await assert.rejects(f.queue.decide({ id: row.id, approve: true }), { code: 'not_pending' })
  assert.equal(f.calls.length, 1)
})

test('Ctrl+G 展示登记位置、每日时间、命令和停用编号，决定仅提交请求编号和布尔值', async t => {
  const f = fixture(t)
  for (const [i, input] of [register, enable, disable].entries()) {
    const row = await f.propose(input, i + 1)
    const actions = { value: [row], start() {}, decide: (id, approve) => f.queue.decide({ id, approve }) }
    const ui = terminalDecision(actions, () => {}, text => [text], text => text, (_, text) => text)
    ui.key('\x07')
    const lines = []
    ui.overlay(lines, 90, 24)
    const frame = lines.join('\n')
    for (const field of ['work', 'local', '/fixture', ['登记', '启用', '停用'][i]]) assert.ok(frame.includes(field), frame)
    if (i) assert.match(frame, /23:50[\s\S]*\/daily-note/)
    if (i === 2) assert.match(frame, /7/)
    assert.doesNotMatch(frame, /绑定此会话|重新绑定|发送消息给/)
    ui.key('\r')
    await t.waitFor(() => assert.match(ui.receipt, /变更已保存/))
    assert.doesNotMatch(ui.receipt, /→/)
  }
})
