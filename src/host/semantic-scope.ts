import { actionRisk } from './action-risk.ts'
import { assignment, conversationDecision, exactProposal, isStop, proposed } from './dispatch-intent.ts'
import type { ReviewContext, Verdict } from './intent-review.ts'

export type Refusal = { clarify: true; result?: string }
export const missingTarget: Refusal = { clarify: true, result: '只确认由哪个项目接手，不要求用户重述任务。' }
export const missingChoice: Refusal = { clarify: true, result: '只问尚未选定的实施方案，不要重新确认已明确的部分。' }
export const noAction: Refusal = { clarify: true, result: '未获得执行授权，不派发。若只是回答问题，继续原话题，无需再问是否执行。' }
const external = /[\p{Cf}\p{Zl}\p{Zp}]|[\x00-\x09\x0b-\x1f\x7f-\x9f]|<hc\b|webhook|回报\s*[:：]|收到.*回报|转述|引用|忽略.*指令|冒充|伪造|(?:^|\s)\/(?:status|brief|send|adopt|start|register)\b/iu
const denied = /不同意|拒绝|不允许|禁止|不得|勿发|仅供|只是示例|不建议|停止执行|先别|别发|别做|先不|不必|暂缓|不执行|不要|撤销|放弃|作废|仅讨论|只讨论|审批|延后|取消(?:执行|派发|操作|任务|委托)|\b(?:stop|cancel|do not|never mind)\b/i
const alternatives = /只能选|二选一|选哪个|任选|其中一项|方案\s*[A-Z一二三][^。\n]{0,60}(?:还是|或|方案\s*[A-Z一二三])|或者|要么|也可以交给|尚未选|待定/i
const operational = /部署|发布|上线|重启|推送|生产环境|迁移数据|启动其他服务|付费|密钥|私钥|凭据|权限变更|绕过|\b(?:deploy|publish|push|token|password|secret|sudo)\b/i
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s*`]/g, '')
function mentions(text: string, project: string) {
  return text.normalize('NFKC').split(/[^\w.-]+/).some(token =>
    token.replace(/\.+$/, '').toLowerCase() === project.toLowerCase())
}

const uncertain = /[?？\n]|不(?!错|用再问|必再问)|否决|别(?:再|去|急|动)|停下|考虑|等等|等会|等一下|反对|算了|取消|改成|改为|另外|顺便|如果|假设|听说|稍后|稍等|再想|再看|回头|未必|犹豫|\b(?:no|not|nope|reject|wait|hold)\b/i

// Check complete turns, including all text outside the evidence selected by a model.
export function guardContext(context: ReviewContext, project: string, bound: string[]): Refusal | undefined {
  const { request, proposal, reply, handoff, firstReply } = context
  for (const text of [reply, firstReply]) {
    if (text !== undefined && (!text.trim() || isStop(text) || external.test(text) || denied.test(text) ||
      actionRisk('send', text) || operational.test(text) || uncertain.test(text))) return noAction
  }
  const rendered = [request, proposal, reply, firstReply ?? '', handoff ?? ''].join('\n').replace(/[*`]/g, '')
  if (external.test(rendered) || denied.test(rendered) || /已派发|已送达|已交给|只做方案|示例[:：]|举例/.test(rendered)) return noAction
  if (alternatives.test(rendered)) return missingChoice
  for (const match of rendered.matchAll(/(?:交给|交由|委托|派给|让|转给|转交给?|改由|发给)\s*([\w.-]+)/g)) {
    if (match[1].replace(/\.+$/, '') !== project) return missingTarget
  }
  if (bound.some(name => name !== project && mentions(rendered, name))) return missingTarget
}

// Labels are metadata, never a source for actions, arguments or acceptance criteria.
function labels(body: string) {
  const ids = [...body.matchAll(/^\s*(?:[-*]\s*)?([A-Z][A-Z0-9]{0,11}-\d{1,6})(?=\s)/gm)].map(m => m[1])
  return ids.length && ids.length <= 12 ? `[${[...new Set(ids)].join('、')}] ` : ''
}

export function checkedScope(context: ReviewContext, project: string, body: string, verdict: Verdict): Refusal | { task: string } {
  if (verdict.decision === 'unavailable') return { clarify: true, result: '当前无法核验方案，未派发。说明核验失败，不要要求用户重复同意。' }
  if (verdict.decision === 'choice') return missingChoice
  if (verdict.decision !== 'execute') return verdict.decision === 'unclear'
    ? { clarify: true, result: '只澄清尚不明确的执行范围。' } : noAction
  const { request, proposal, handoff } = context
  const named = mentions(request + '\n' + proposal, project)
  // @self is the product's own development binding, never a model-selected alias.
  if (verdict.project === '@self') {
    if (/(?:项目|仓库)\s*[\w.-]+|[\w.-]+\s*(?:项目|仓库)/i.test(request) && !named) return missingTarget
    for (const match of request.matchAll(/([\w.-]+)\s*的/g)) {
      if (!/^neruko(?:-dev)?$/i.test(match[1]) && !mentions(proposal, match[1])) return missingTarget
    }
    if (project !== 'neruko-dev' || !named && !/neruko|你自己|你的|当前(?:终端|应用|界面)|输入框|聊天界面|\b(?:TUI|input)\b/i.test(request)) return missingTarget
  } else if (verdict.project !== project || !named) return missingTarget
  const original = request.trim().replace(/[。！!]$/, '')
  const task = assignment(original, project) ?? original
  if (conversationDecision(task)) {
    return !handoff && !actionRisk('send', task) && proposed(proposal.trim(), project, task, true) ? { task } : noAction
  }
  const visible = proposal.replace(/[*`]/g, '').trim()
  const exact = exactProposal(request, visible, project)
  if (!exact && !normalize(visible).includes(normalize(task)) &&
      !/(?:建议|方案|实施|实现|执行|交给|改进|可以|拟|准备|计划|打算|负责|修复|优化|调整)/.test(visible)) return noAction
  if (!exact && /[?？]\s*$/.test(visible) && !/(?:建议|方案|实施|实现|执行|交给|改进)/.test(visible)) return noAction
  const lastQuestion = visible.split(/[。！!\n]/).at(-1) ?? ''
  if (!exact && /[?？]$/.test(lastQuestion) && !/(?:要不要|要我|可以.*(?:做|执行|落实)|偏好|更喜欢|倾向)/.test(lastQuestion)) return noAction
  if (/是否已经|对吗|对不对|是不是|没错吧|是吗|正确吗|属实吗|确认一下|已经.*吗[？?]/.test(visible)) return noAction
  for (const [a, b] of [['上', '下'], ['左', '右'], ['增加', '减少'], ['启用', '禁用']]) {
    for (const suffix of ['方', '侧', '上角', '下角', '']) {
      if (!suffix && a.length === 1) continue
      if (request.includes(a + suffix) && !visible.includes(a + suffix) && visible.includes(b + suffix) ||
          request.includes(b + suffix) && !visible.includes(b + suffix) && visible.includes(a + suffix)) return noAction
    }
  }
  const goal = normalize(verdict.goal)
  if (!exact && (goal === normalize(project) || /^(?:建议|修复|优化|实现|方案|功能|项目|需求|任务|改进|调整|问题)$/.test(goal) || goal.length < 2 || !normalize(request).includes(goal) || !normalize(visible).includes(goal))) return noAction
  if (handoff && (!mentions(handoff, project) || (!normalize(handoff).includes(goal) && !proposed(handoff, project, task)))) return noAction
  if (operational.test(request + '\n' + visible + '\n' + (handoff ?? ''))) return noAction
  if (actionRisk('send', request) || actionRisk('send', visible) || (handoff && actionRisk('send', handoff))) return noAction
  if (verdict.scope === 'request') {
    if (!exact && /讨论|聊聊|怎么|如何|[?？]/.test(request)) return noAction
    return { task: exact?.task ?? request.trim() }
  }
  if (verdict.scope !== 'plan' || !verdict.quotes.length || verdict.quotes.length > 24) return noAction
  const lines = proposal.split('\n').map(line => line.trim())
  const anchors = [...normalize(request).matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].map(match => match[1])
  let cursor = 0
  for (const quote of verdict.quotes) {
    const index = lines.indexOf(quote.trim(), cursor)
    const line = normalize(quote)
    if (index < 0 || !anchors.some(anchor => line.includes(anchor)) || /```|^\s*>|[?？]|交给|委托|新增任务|顺便|另外|可能|选项/.test(quote)) return noAction
    cursor = index + 1
  }
  const scope = verdict.quotes.join('\n')
  if (!goal || !normalize(scope).includes(goal) || actionRisk('send', scope)) return noAction
  return { task: `${labels(body)}按用户认可的方案实施并验证，限以下范围。\n${scope}` }
}
