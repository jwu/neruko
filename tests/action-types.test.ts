import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openActions } from '../src/host/actions.ts'
import type { ActionInput, ProposalResult } from '../src/host/action-types.ts'

// Compile-time examples stay outside the runtime path.
function checkContracts(propose: (input: ActionInput) => Promise<ProposalResult>) {
  const base = { kind: 'send', project: 'demo' } as const
  propose({ ...base, followUp: 'verify', taskId: 'task' })
  // @ts-expect-error The Host supplies the entire progress request.
  propose({ ...base, followUp: 'progress', taskId: 'task', text: '改为发布' })
  // @ts-expect-error Context cannot be sent without its original task.
  propose({ ...base, followUp: 'context', text: '仅窄屏复现' })
  // @ts-expect-error A model proposal cannot grant itself approval.
  propose({ ...base, text: '部署', approve: true })
  // @ts-expect-error Binding requires a concrete destination.
  propose({ kind: 'adopt', project: 'demo' })
}

test('旧版待确认记录没有绑定代次或确认字段时仍可查看、取消并重开', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-action-types-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  try {
    db.exec('CREATE TABLE action_requests (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, status TEXT NOT NULL, result TEXT)')
    const saved = { project: 'demo', address: 't1', machine: 'local', cwd: '/repo', previous: null,
      kind: 'send', text: '删除 README.md', createdMs: 123 }
    db.prepare("INSERT INTO action_requests VALUES ('legacy', ?, 'pending', NULL)").run(JSON.stringify(saved))
  } finally { db.close() }
  const forbidden = async (): Promise<never> => assert.fail('unexpected delivery')
  const open = () => openActions(dir, { prepare: forbidden, confirm: forbidden })
  const first = open()
  try {
    const [row] = first.model.list()
    assert.equal(row.kind, 'send')
    assert.equal(row.text, '删除 README.md')
    assert.equal(row.confirmation?.level, 'popup')
    assert.ok(row.confirmation.impact)
    assert.equal((await first.decide({ id: row.id, approve: false })).status, 'cancelled')
  } finally { first.close() }
  const reopened = open()
  try {
    assert.equal(reopened.model.list()[0].status, 'cancelled')
    await assert.rejects(reopened.decide({ id: 'legacy', approve: true }), { code: 'not_pending' })
  } finally { reopened.close() }
})
