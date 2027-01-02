import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { dailyLead } from '../adapters/daily-lead.js'

// Inspect only the target's metadata, and only inside a due, authorized invocation.
function diary(job) {
  try {
    const dir = join(job.cwd, '01-daily-日记')
    if (realpathSync(dir) !== dir) return
    const stat = lstatSync(join(dir, job.day + '.md'), { bigint: true, throwIfNoEntry: false })
    if (!stat) return 'absent'
    if (stat.isFile()) return `${stat.dev}/${stat.ino}/${stat.mtimeNs}/${stat.size}`
  } catch { /* Command completion does not prove that a diary was written. */ }
}

const results = { completed: '命令回合已结束', failed: '执行失败', unknown: '执行结果未知，计划已停用，请先核对',
  missed: '已错过，未补跑', blocked: '未执行' }
const reasons = { identity: '专属 Lead 忙或身份不匹配', template: '项目模板不匹配', session: '会话未就绪',
  cancelled: '授权或执行条件已变化', unavailable: '专属 Lead 无法启动或暂不可用', run_error: '模型或工具返回错误' }

export function dailyScheduler(box, createLead = dailyLead) {
  const { plans } = box
  let lead, identity, retiring, pending, closed = false, unsaved
  function retire() {
    lead?.close()
    retiring = lead
    lead = undefined
  }
  // Called only after acquiring the per-home Host writer lock.
  plans.recover()
  function flush() {
    if (unsaved) {
      plans.finish(unsaved.job, unsaved.result)
      unsaved = undefined
    }
    for (const event of plans.outbox()) {
      const body = `[每日计划] ${event.day} /daily-note ${results[event.status]}。${event.reason}`
      box.publishPlan(event, body)
    }
  }
  async function run(job) {
    let sent = false, before, result
    try {
      if (lead && identity !== job.snapshot.identity) {
        retire()
        await retiring.waitForExit?.()
      }
      if (retiring && !retiring.exited?.()) throw Error('previous process still running')
      retiring = undefined
      identity = job.snapshot.identity
      lead ??= createLead()
      const receipt = await lead.run({ cwd: job.cwd, day: job.day, command: job.command,
        beforeSend(identity) {
          if (closed || sent) return false
          before = diary(job)
          if (!plans.beforeSend(job, identity)) return false
          sent = true
          return true
        } })
      if (!sent) result = { status: 'blocked', reason: reasons[receipt.reason] ?? reasons.unavailable }
      else if (receipt.status === 'completed' && receipt.reason === 'settled') {
        const after = diary(job)
        const changed = before && after && after !== 'absent' && before !== after
        result = { status: 'completed', reason: changed ? '当日日记文件有变化，内容未验收。' : '未核实日记文件有变化，请核对。' }
      } else if (receipt.status === 'failed') result = { status: 'failed', reason: reasons.run_error }
    } catch { /* After reservation a missing receipt is never grounds for a retry. */ }
    result ??= sent ? { status: 'unknown', reason: '缺少完整执行回执，不会重发。' }
      : { status: 'blocked', reason: reasons.unavailable }
    if (result.status === 'unknown') retire()
    unsaved = { job, result }
    flush()
  }
  function tick() {
    if (closed) return
    if (unsaved) flush()
    const job = plans.claim()
    if (job) {
      pending = run(job).catch(() => console.error('日记计划结果等待保存或投递，将重试'))
        .finally(() => { pending = undefined })
    }
    flush()
    return pending
  }
  return { tick, stop: () => { closed = true }, busy: () => !!pending || !!retiring && !retiring.exited?.(),
    async close() {
      closed = true
      await pending
      lead?.close()
    } }
}
