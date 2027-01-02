import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { inbox } from '../src/core/inbox.js'
import { openActions } from '../src/host/actions.ts'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-receipts-'))
  const box = inbox(dir, () => assert.fail('unexpected Herdr'))
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  const address = `direct:${crypto.randomUUID()}`
  box.registry.register('demo', 'local', dir, address)
  const sent = []
  const execute = {
    prepare: input => ({ ...input, address, machine: 'local', cwd: dir, bindingVersion: box.events.binding('demo'),
      previous: box.registry.get('demo') }),
    confirm(snapshot, actionId) {
      const receipt = { sent: true, id: crypto.randomUUID(), address }
      sent.push({ snapshot, actionId, receipt })
      box.notifications.track({ ...snapshot, actionId }, receipt, 0)
      throw Object.assign(Error('回执丢失'), { code: 'outcome_unknown' })
    },
  }
  let actions = openActions(dir, execute)
  t.after(() => { actions.close(); db.close(); box.close(); rmSync(dir, { recursive: true }) })
  const turn = { requestId: crypto.randomUUID(), id: 1 }
  const propose = (input = { text: '核对构建' }, request = turn) => {
    actions.model.begin(request.requestId)
    return actions.model.propose({ kind: 'send', project: 'demo', ...input }, request)
  }
  return { db, sent, propose, address, execute, restart() { actions.close(); actions = openActions(dir, execute) },
    get actions() { return actions } }
}

test('重开按原操作和直连回执恢复，重复请求不重发，发送指标只记一次', async t => {
  const m = fixture(t)
  const row = await m.propose()
  const [{ snapshot, actionId, receipt }] = m.sent
  assert.equal(snapshot.address, m.address)
  assert.equal(snapshot.text, '核对构建')
  assert.equal(actionId, row.id)
  m.restart()
  const recovered = await m.propose()
  assert.equal(recovered.id, row.id)
  assert.equal(recovered.status, 'done')
  assert.ok(recovered.result.endsWith(receipt.id))
  m.restart()
  assert.deepEqual(await m.propose(), recovered)
  assert.equal(m.sent.length, 1)
  assert.deepEqual(m.db.prepare('SELECT action, source FROM inbox_sent').all().map(r => ({ ...r })),
    [{ action: row.id, source: 'demo' }])
})

test('同一任务的前台跟进只认自己的证据，旧库缺证据时不借首发回执', async t => {
  for (const evidence of [true, false]) {
    const m = fixture(t)
    const initial = await m.propose()
    m.restart()
    const request = { requestId: crypto.randomUUID(), id: 2 }
    const input = { taskId: initial.id, followUp: 'verify' }
    const row = await m.propose(input, request)
    assert.equal(row.status, 'unknown')
    if (!evidence) m.db.prepare('DELETE FROM send_evidence WHERE action=?').run(row.id)
    m.restart()
    const recovered = await m.propose(input, request)
    assert.equal(recovered.id, row.id)
    assert.equal(recovered.status, evidence ? 'done' : 'unknown')
    if (evidence) assert.ok(recovered.result.endsWith(m.sent[1].receipt.id))
    assert.equal(m.sent.length, 2)
  }
})

test('空回执、错址或直连缺编号不能证明送达', async t => {
  for (const receipt of [{}, { sent: true, address: 't2', id: crypto.randomUUID() }, { sent: true }]) {
    const m = fixture(t)
    m.execute.confirm = () => ({ address: m.address, ...receipt })
    assert.equal((await m.propose()).status, 'unknown')
  }
})

test('原任务、正文、项目、地址、代次或直连回执不符时保留未知，不借同项目证据', async t => {
  for (const change of ["task='other'", "request='另一条'", "project='other'", "address='t2'", 'version=version+1', null]) {
    const m = fixture(t)
    const row = await m.propose()
    m.db.exec(change ? `UPDATE task_origins SET ${change}` : 'UPDATE tracked_sends SET direct=NULL')
    m.restart()
    assert.equal((await m.propose()).status, 'unknown', change)
    assert.equal((await m.propose(undefined, { requestId: crypto.randomUUID(), id: 2 })).id, row.id)
    assert.equal(m.sent.length, 1)
  }
})
