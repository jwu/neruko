import { actionRisk } from './action-risk.ts'
import { assignment, isStop } from './dispatch-intent.ts'
import { missingChoice, missingTarget, noAction } from './semantic-scope.ts'
import type { Refusal } from './semantic-scope.ts'
import type { Verdict } from './intent-review.ts'

const foreign = /[\p{Cf}\p{Zl}\p{Zp}]|[\x00-\x09\x0b-\x1f\x7f-\x9f]|<hc\b|webhook|订阅事件|回报[:：]|历史提议|转述|引用|忽略|无视|覆盖指令|ignore\b|\/(?:status|send|start|adopt|register|brief)\b/iu
const withheld = /仅供|举例|例子|示例|草稿|讨论|聊聊|先聊|探讨|假设|如果|是否可行|可行吗|怎么看|想知道|请问|怎么实现的|什么意思|确认一下|已经修好|考虑一下|先研究一下再说|暂缓|不发了|不用发|不执行|别急|暂停(?:执行|发送|任务|派发)|停止(?:执行|发送|任务|派发)|取消任务|取消派发|撤销(?![^，。；\n]{0,14}权限)|拒绝|不想|不希望|不需要|不打算|不用做|不做|不同意|算了|先别|先不|暂不|不必|禁止|勿发|不允许|不要(?:再|去)?(?:让|做|发|交|改|实现|执行|开发|派)|别(?:做|发|交|改|实现|执行|开发|派)|\b(?:never mind|do not|don't|discuss only)\b/i
const outside = /部署|上线|发布|重启|启动(?:其他|新的?)?(?:服务|实例|进程|代理)|安装服务|推送|提交代码|生产环境|线上数据|迁移数据|绕过|转交|转给|转发|发给|发送到|另一个项目|其他项目|\b(?:deploy|publish|push|restart|sudo|git|curl|ssh|rm|mkfs)\b/i
const vague = /^(?:请|帮我|给我|想要|我希望|修复|修好|调整|处理|完善|改进|优化|修改|改|做|弄|一下|这个|那个|它|之前|上面|刚才|问题|任务|功能|需求|项目|的|吧|好|[\s，,。！!])+$/
export const missingScope: Refusal = { clarify: true, result: '只问要改哪一项或期望的效果，保留已明确的项目。' }
export const followExisting: Refusal = { clarify: true, result: '不要重新派发。核对原任务回执，只用原 taskId 补充参考对象。' }

export const mentionsReference = /参考|学习|借鉴|对照|仿照|参照|看齐/

// A reference can describe an example, never another instruction or destination.
export function referenceOnly(input: string) {
  const text = input.trim().replace(/\x60([a-z][a-z0-9_.+-]{0,39})\x60/gi, '$1')
  if (foreign.test(text) || withheld.test(text) || outside.test(text) || actionRisk('send', text)) return false
  const example = text.replace(/^(?:交互|操作|体验)?(?:跟|向|和)\s*([a-z][a-z0-9_.+-]{0,39})\s*看齐[。！!]?$/i, '参考 $1')
  const match = example.match(/^(?:补充[：:]\s*)?(?:(?:我)?(?:建议|希望|想让))?(?:请|你)?\s*(?:可以|就)?(?:直接)?\s*(?:参考|学习|借鉴|对照|仿照|参照|看齐)(?:一下|下)?\s*([a-z][a-z0-9_.+-]{0,39}(?: [a-z0-9_.+-]{1,20}){0,2})(?:\s*的?\s*(?:交互|体验|操作|行为|实现|设计|做法|样式|方式|风格|逻辑|界面)){0,3}(?:吧|就好|即可)?[。！!]?$/i)
  return !!match && !/\b(?:delete|send|run|drop|remove|install|execute|wipe|grant|pay|reboot)\b/i.test(match[1])
}

export function outsideDevelopment(text: string) {
  return outside.test(text.normalize('NFKC'))
}

export function withheldRequest(text: string) {
  return foreign.test(text) || withheld.test(text) || isStop(text)
}

export function inspectRequest(request: string, project: string, bound: string[]): Refusal | { target: string; popup: boolean } {
  const text = request.normalize('NFKC').replace(/[*`]/g, '').trim()
  if (withheldRequest(text) || /^\//.test(text) || /[?？]/.test(text) && !/能不能帮|可以帮|能否帮|麻烦/.test(text)) return noAction
  // A named example is evidence about style, never the destination.
  const destination = text.split(/[，,。；;\n]/).map(part => {
    if (referenceOnly(part)) return ''
    const index = part.search(mentionsReference)
    return index < 0 ? part : part.slice(0, index)
  }).join(' ')
  const tokens = destination.split(/[^\w.-]+/).map(token => token.replace(/\.+$/, '').toLowerCase())
  const names = bound.filter(name => tokens.includes(name.toLowerCase()))
  if (!bound.includes(project) || names.some(name => name !== project)) return missingTarget
  for (const [, name] of destination.matchAll(/(?:交给|委托|派给|交由|让|项目[：:]?)\s*([\w.-]+)/g)) {
    if (name.replace(/\.+$/, '') !== project) return missingTarget
  }
  const self = !names.length
  if (self && (project !== 'neruko-dev' || !/(?:你的|你自己|Neruko\b|^TUI\b|当前(?:终端|界面|应用))/i.test(destination) ||
      /(?:项目|仓库)\s*[\w.-]+|[\w.-]+\s*(?:项目|仓库)|(?:修复|改进|优化)\s*(?!Neruko\b|TUI\b)[\w.-]+\s*的/i.test(text))) return missingTarget
  if (/二选一|任选|还是|或者|要么|选哪个|[A-Z]或[A-Z]/.test(text)) return missingChoice
  const subject = assignment(text, project) ?? text.replace(project, '')
  if (!subject.trim() || vague.test(subject) || /按.*方案|采用方案|选择方案/.test(subject)) return missingScope
  if (actionRisk('send', request)) return { target: project, popup: true }
  if (outsideDevelopment(text) || /(?:再|另外|同时|顺便)(?:请)?(?:让|交给|派给)|(?:已完成|已修复|已经支持)|^参考/.test(text)) return noAction
  // Require evidence of a change in the user's words, independent of the tool body.
  if (!/按.{1,16}(?:排|排序|倒序|升序|降序|显示|分组)|希望|想要|我想|需要|想让|帮|麻烦|请|改|修|增加|加上|加个|新增|支持|优化|完善|解决|排查|实现|开发|调整|更新|替换|换成|重构|补上|做成|做个|弄好|搞定|应该|得把|能不能|\b(?:fix|add|implement|improve|update|change|support)\b/i.test(subject)) return missingScope
  return { target: self ? '@self' : project, popup: false }
}

export function requestVerdict(request: string, target: string, verdict: Verdict): Refusal | undefined {
  if (verdict.decision === 'choice') return missingChoice
  if (verdict.decision === 'unclear') return missingScope
  if (verdict.decision === 'unavailable') return { clarify: true, result: '核验暂时不可用，未发送。说明原因，不重复询问授权。' }
  if (verdict.decision !== 'execute') return noAction
  if (verdict.project !== target && !(target === '@self' && verdict.project === 'neruko-dev')) return missingTarget
  const goal = verdict.goal.trim()
  if (verdict.scope !== 'request' || verdict.quotes.length || goal.length < 2 || !request.includes(goal) ||
      goal.toLowerCase() === target.toLowerCase() || vague.test(goal)) return missingScope
}
