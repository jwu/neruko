import { dailyLead } from '../adapters/daily-lead.js'
import { inspectDiary } from '../core/diary.js'

const results = { completed: '命令回合已结束', failed: '执行失败', unknown: '执行结果未知，请先核对',
  missed: '已错过，未补跑', blocked: '未执行', existing: '已有日记，未执行命令', unverified: '未确认写入日记' }
const reasons = { identity: '专属 Lead 忙或身份不匹配', template: '项目模板不匹配', session: '会话未就绪',
  cancelled: '授权或执行条件已变化', unavailable: '专属 Lead 无法启动或暂不可用', run_error: '模型或工具返回错误' }

function evidence({ invoked, before, artifact }) {
  const call = invoked === true ? '已确认调用' : invoked === false ? '未调用' : '调用未核实'
  const file = !before || !artifact || before.state === 'unsafe' || artifact.state === 'unsafe'
    ? '文件变化未知' : before.state !== artifact.state || before.digest !== artifact.digest ? '文件有变化' : '文件无变化'
  const log = artifact?.logState === 'placeholder' ? '日志仍为默认开场白' :
    artifact?.logState === 'present' ? '日志有非默认正文' : artifact?.logState === 'empty' ? '日志为空' :
      artifact?.state === 'absent' ? '日记不存在' : '日志未核实'
  return `${call}，${file}，${log}。`
}

function outcome(receipt, before, artifact) {
  if (receipt?.status === 'failed' && receipt.reason === 'run_error')
    return { status: 'failed', invoked: true, reason: reasons.run_error, artifact }
  if (receipt?.status !== 'completed' || receipt.reason !== 'settled')
    return { status: 'unknown', invoked: null, reason: '缺少完整执行回执，不会重发。', artifact }
  if (artifact.state !== 'present' || artifact.logDigest === before.logDigest || artifact.logState !== 'present')
    return { status: 'unverified', invoked: true, reason: '命令回合已结束，未核实有效日志变化，请核对。', artifact }
  return { status: 'completed', invoked: true, reason: '已核实日记文件变化且日志有内容，内容未验收。', artifact }
}

export function dailyScheduler(box, createLead = dailyLead) {
  const { plans } = box
  let lead, identity, retiring, closed = false, unsaved
  const pending = new Set()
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
      const source = event.source === 'manual' ? '立即执行' : '每日计划'
      const body = `[${source}] ${event.day} /daily-note ${results[event.status]}。${event.reason} ${evidence(event)} 运行 ${event.key}`
      box.publishPlan(event, body)
    }
  }
  async function execute(job) {
    const inspect = () => inspectDiary(job.cwd, job.day)
    let sent = false, before, receipt
    const initial = inspect()
    if (initial.state === 'unsafe') return { status: 'blocked', reason: '无法安全核实原日记文件。' }
    try {
      if (lead && identity !== job.snapshot.identity) {
        retire()
        await retiring.waitForExit?.()
      }
      if (retiring && !retiring.exited?.()) throw Error('previous process still running')
      retiring = undefined
      if (closed) return { status: 'blocked', reason: reasons.cancelled }
      identity = job.snapshot.identity
      lead ??= createLead()
      receipt = await lead.run({ cwd: job.cwd, day: job.day, command: job.command, argument: job.argument,
        beforeSend(identity) {
          if (closed || sent) return false
          before = inspect()
          if (before.state === 'unsafe') return false
          if (!plans.beforeSend(job, { ...identity, before })) return false
          sent = true
          return true
        } })
    } catch { /* A missing receipt after reservation is never grounds for a retry. */ }
    if (!sent) {
      return { status: 'blocked', invoked: false, reason: reasons[receipt?.reason] ?? reasons.unavailable }
    }
    return outcome(receipt, before, inspect())
  }
  function start(job) {
    const promise = execute(job).then(result => {
      if (result.status === 'unknown') retire()
      unsaved = { job, result }
      flush()
    }).catch(() => console.error('日记运行结果等待保存或投递，将重试'))
      .finally(() => pending.delete(promise))
    pending.add(promise)
    return promise
  }
  function submit(snapshot) {
    if (closed) throw Object.assign(Error('Host 正在停止'), { code: 'invalid_input' })
    const { job, run } = plans.apply(snapshot, busy())
    if (job) start(job)
    return plans.inspectRun(run.runId)
  }
  function tick() {
    if (closed) return
    if (unsaved) flush()
    const job = plans.claim()
    if (job) start(job)
    flush()
    return Promise.all(pending)
  }
  const busy = () => !!pending.size || !!unsaved || !!retiring && !retiring.exited?.()
  return { tick, submit, stop: () => { closed = true }, busy,
    async close() {
      closed = true
      await Promise.all(pending)
      lead?.close()
      if (unsaved) flush()
    } }
}
