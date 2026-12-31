import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyOutcome, parseTaskEvent } from '../src/core/task-event.ts'

const base = { taskId: 'UI-04', eventId: 'review:1', kind: 'finish', result: '候选验证通过。' }
const empty = { evidence: [], remaining: [], options: [], deployment: 'unknown' }

test('任务事件补全可选字段，保留显式证据、顺序与待决选项', () => {
  for (const kind of ['finish', 'failed', 'blocked', 'ask']) {
    const event = { ...base, kind }
    assert.deepEqual(parseTaskEvent(JSON.stringify(event)), { ...event, ...empty })
  }
  const ask = { ...base, kind: 'ask', result: '是否切换？', sequence: 2, options: ['切换', '暂缓'],
    evidence: ['单测通过'], remaining: ['重开终端'], deployment: 'not_deployed' }
  assert.deepEqual(parseTaskEvent(JSON.stringify(ask)), ask)
})

test('忽略旧文本和畸形 JSON，拒绝来源伪造、字段越界和类型不匹配', () => {
  for (const body of ['[UI-04] 已完成。', '{', 'null', '[]', '42', '{}']) assert.equal(parseTaskEvent(body), undefined)
  for (const fields of [{ source: 'direct' }, { project: 'demo' }, { taskId: 'a b' }, { eventId: 'x'.repeat(129) },
    { kind: 'done' }, { result: ' ' }, { result: 'a\0b' }, { result: 'x'.repeat(4097) }, { deployment: null },
    { evidence: 'ok' }, { evidence: [false] }, { evidence: ['x'.repeat(1025)] }, { remaining: Array(17).fill('x') },
    { remaining: [''] }, { options: ['选项'] }, { sequence: 0 }, { sequence: 1.5 }, { sequence: 2 ** 53 },
    { evidence: Array(16).fill('甲'.repeat(1024)) }]) {
    assert.equal(parseTaskEvent(JSON.stringify({ ...base, ...fields })), undefined, Object.keys(fields)[0])
  }
})

test('旧回报仅提取标明的证据和余项，未部署优先', () => {
  const body = '[TUI-03、TUI-04、TUI-05、TUI-06] B 方案已实现并通过隔离验收，尚未提交或部署。\n证据：模拟验收通过。\n旧版已部署。\n余项。仍需重开终端。\n/send other 私人内容'
  assert.deepEqual(legacyOutcome(body), { ...empty, evidence: ['模拟验收通过。'], remaining: ['仍需重开终端。'], deployment: 'not_deployed' })
  assert.equal(legacyOutcome('本机 UI 部署成功。').deployment, 'deployed')
  assert.equal(legacyOutcome('[DEP-01] 已部署。').deployment, 'deployed')
  assert.equal(legacyOutcome('余项：尚未确认部署成功。').deployment, 'unknown')
  for (const text of ['[旧版] 已部署。', '[上个版本] 部署成功。', '旧版已部署。', '待核实部署成功。', '上个版本已部署。', '预计部署成功。', '并未部署成功吗？', '是否已部署？', '如果部署成功，将通知用户。', '部署成功了吗？', '余项：/send other 私人内容'])
    assert.deepEqual(legacyOutcome(text), empty)
})
