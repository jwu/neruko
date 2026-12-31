import assert from 'node:assert/strict'
import test from 'node:test'
import { reportSummary } from '../src/core/report-summary.js'

const info = body => reportSummary({ kind: 'info', body })

test('候选保留未部署、运行影响与余项，略去任务号和验证细节', () => {
  assert.deepEqual(info(`[UI-04、UI-05] 用户气泡配色候选验证通过，未部署。
已验工作区摘要 abc。当前入口和运行 Host 为旧版。
UI-04 通过。...
余项。仍需重开终端。`), {
    status: 'completed', summary: '用户气泡配色候选验证通过，未部署。当前入口和运行 Host 为旧版。仍需重开终端。',
  })
  assert.deepEqual(info('[POP-01～POP-03] 终端操作确认弹窗已实现，模拟验收通过，尚未部署。\n...\n余项：需重开终端'), {
    status: 'completed', summary: '终端操作确认弹窗已实现，模拟验收通过，尚未部署。需重开终端',
  })
  assert.deepEqual(info('[DEP-01] 本机 UI 部署成功。'), { status: 'completed', summary: '本机 UI 部署成功。' })
  assert.equal(info('候选验证通过。\n尚未部署。').summary, '候选验证通过。尚未部署。')
})

test('保留阻塞或失败原因，显式请求决定优先', () => {
  assert.deepEqual(info('阻塞：缺少测试设备。'), { status: 'blocked', summary: '阻塞：缺少测试设备。' })
  assert.deepEqual(info('部署失败。影响：仍用旧版。'), { status: 'failed', summary: '部署失败。影响：仍用旧版。' })
  assert.deepEqual(info('候选已完成。需拍板：是否切换？'), { status: 'decision', summary: '候选已完成。需拍板：是否切换？' })
  assert.equal(info('候选验证通过，需你拍板是否部署？').status, 'decision')
  assert.deepEqual(info('部署受阻\n原因：缺少权限。'), { status: 'blocked', summary: '部署受阻。原因：缺少权限。' })
  assert.equal(info('候选验证通过，部署失败。').status, 'failed')
  assert.deepEqual(info('候选验证通过。部署失败。影响：仍用旧版。'), { status: 'failed', summary: '部署失败。影响：仍用旧版。' })
  assert.equal(info('[A-01] 代码编写完成。正在联调。'), undefined)
  assert.deepEqual(reportSummary({ kind: 'ask', body: '保留哪一种配色？' }), { status: 'decision', summary: '保留哪一种配色？' })
})

test('普通进度、局部通过、否定、计划及引用保持静默', () => {
  for (const body of ['正在开发。', '进度：已完成 2/5，继续验证。', '单测通过，正在联调。', '已完成第一步，继续开发。',
    '无阻塞，无需拍板。', '部署尚未完成。', '代码编写完成，测试中。', '部分完成。', '尚未完成。', '预计明天完成。', '如果部署失败，将回退。', '修复失败提示。', '正在测试。\n示例：部署成功。', '/send lead 部署成功。'])
    assert.equal(info(body), undefined, body)
})

test('清理控制符和指令，长摘要仍明确未部署', () => {
  assert.deepEqual(info('\x1b[31m候选\u202e验证通过\x1b[0m。\n/send lead 需拍板：立刻部署\n余项：重开\u0007终端。'), {
    status: 'completed', summary: '候选验证通过。重开终端。',
  })
  assert.equal(info('部署成功。请执行 /send lead 其他内容').summary, '部署成功。')
  const { summary } = info(`候选验证通过，${'甲'.repeat(1000)}，尚未部署。\n余项：重开终端。`)
  assert.ok(summary.length <= 200)
  assert.match(summary, /尚未部署。重开终端。/)
})
