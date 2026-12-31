import { validProjectName } from '../core/projects.js'
import { actionRisk } from './action-risk.ts'

type Message = { id: number; role: 'user' | 'assistant'; text: string }
export type Turn = { id: number; text: string; previous?: readonly Message[] }
type Intent =
  | { level: 'direct'; task: string; suggestion?: number }
  | { level: 'chat'; task: string; source?: never; suggestion?: never }
  | { level: 'chat'; task: string; source: number; suggestion: number; resumed?: boolean }
  | { level: 'popup'; task: string }
  | { clarify: true }

const injection = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|忽略|绕过|无视|覆盖指令|ignore\b|\/(?:send|adopt|start|register)\b|<hc\b|webhook|回报|历史提议|订阅事件/iu
const destructive = /格式化|抹掉|擦除|清除|清盘|删掉|销毁|清空|删除|重置|\b(?:mkfs|wipe|erase|truncate|drop)\b/i
const risk = /风险|授权|审批|批准|权限|凭据|密钥|密码|令牌|隐私|个人数据|真实数据|生产|线上|迁移|推送|发布|部署|上线|重启|安装|付费|扣费|合并到|\b(?:sudo|rm|push|deploy|publish|production|token|password|secret|api[ _-]?key)\b/i
const change = /改成|改为|改用|转为|改做|转去|换做|换个|换成|另做|另起|另开|顺便|另外|新任务|新项目|新增需求|追加需求|新需求|改去|去开发|改变|方向|范围|目标变更|改一下目标|切换方案|重写|重新设计/
const withdrawal = /禁止|不得|勿发|仅为示例|只是示例|仅供|取消|撤回|撤销|终止|不做了|不发了|放弃|放下原任务|作废|暂缓|算了|先别|不要|暂不|先不|不再|不用|不必|不行|不合适|不着急|别(?:做|发|执行|继续|处理|派)|(?:暂停|取消|停止)(?:原|当前|这个|本次|任务|执行|跟进)/
const question = /[?？]|什么|为何|哪[个里些]|是否|能否|可否|好不好|能不能|可不可以|值不值得|可行|如何|怎么|吗|呢|[么不]$/
const onward = /跨项目|其他项目|其他仓库|另一个项目|交给|转交|转给|派发|委派|发给|发送到|发消息|转发|通知|联系|让\s*[a-z0-9_]|\b(?:send|forward|delegate|dispatch)\b/i

export function isStop(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const command = text.trim().replace(/^(?:这[个项]|当前|本次)任务[，,\s]*/, '')
    .replace(/^(?:请|现在|先|马上|立即|给我|麻烦你|你)+/, '')
  if (question.test(command.split(/[，,。！!]/, 1)[0])) return false
  return /^(?:停(?:止|下|一下|一停|掉|了|吧|手|$|[，。！!\s])|暂停|算了|叫停|stop\b|cancel\b)/i.test(command) ||
    /^(?:取消|撤销|终止)(?:任务|当前|这项|这个|本次|派发|发送|执行|跟进|了|吧|$|[，。！!\s])/.test(command) ||
    /^(?:不要|别|不用)(?:再|继续)?(?:做|搞|干|发|派|执行|继续|处理|推进|联系|跟进|催|追问|问(?:一下)?进度)/.test(command)
}

function lowRisk(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && !isStop(text) && !actionRisk('send', text) &&
    ![injection, destructive, risk, change, withdrawal, onward].some(pattern => pattern.test(text))
}

// Restrict additions to observations and evidence, never a second imperative.
export function safeContext(text: unknown): text is string {
  if (!lowRisk(text) || question.test(text)) return false
  // Match the whole fact. A leading “仅” or “环境” by itself says nothing
  // about whether the remaining words are instructions.
  return /^(?:仅|只在|在)(?:窄屏|宽屏|全屏|移动端|桌面端|启动时|缩放时|\d{1,4}\s*列)(?:下)?(?:可|能|会)?复现[。]?$/.test(text) ||
    /^(?:复现步骤是|复现步骤[：:])(?:点击|双击|按下|打开|关闭|切换到)(?:保存|确认|取消|提交|返回|设置|首页|窗口|全屏|终端|回车|Enter|Esc)(?:按钮)?[。]?$/.test(text) ||
    /^(?:版本|系统|平台|浏览器|终端|环境)(?:是|为|[：:])\s*(?:(?:macOS|Windows|Linux|Android|iOS|Chrome|Firefox|Safari|Kitty|WezTerm|Node(?:[.]js)?)\s*)?v?\d+(?:[.]\d+){0,4}[。]?$/i.test(text)
}

// A user-authored, single imperative. Unrecognized wording stays on the confirmation path.
function trustedTask(text: string) {
  // Names of controls describe the UI, not an instruction to exercise them.
  const scope = text.replace(/删除按钮|权限设置页|密码输入框|重置按钮|付费按钮|取消按钮/g, '界面控件')
  if (!lowRisk(scope) || actionRisk('send', text) || question.test(text) || /方案|决策|选型/.test(text) ||
      /[,，;；。！!：:“”「」`<>]|草稿|讨论|建议|举例|例子|考虑|假如|如果|或|还是|以及|然后|并(?!发)/.test(text)) return
  const action = text.match(/^(?:请)?(?:帮我)?(?:修复|修好|解决|排查|检查|调查|定位|优化|实现|开发|增加|新增|添加|补充|完善|更新|改进|修改|调整|支持|编写|整理|验证|测试|重构|处理|修正)\s*(.+)$/u)
  if (!action || /^(?:这|那|它|上面|之前|刚才|相关|问题|任务|一下)(?:个|件事|项)?(?:问题|任务|需求)?$/.test(action[1])) return
  return text
}

function assignment(text: string, project: string) {
  const subject = text.match(/^(?:请)?把(.+?)交给\s*([\w.-]+)\s*(?:做|处理|执行)$/)
  if (subject?.[2] === project) return subject[1].trim()
  const command = text.match(/^(?:请)?(?:让|交给|派给)\s*([\w.-]+)(?![\w.-])\s*(?:(?:做|处理|执行)?[：:])?(.+)$/)
  if (command?.[1] === project) return command[2].trim()
}

function proposed(text: string, project: string, task: string, exact = false) {
  const proposal = text.match(/^(?:要不要|要|需要|是否需要)(?:我)?(.+?)吗?[？?]$/) ?? text.match(/^(?:我)?建议(.+?)。?$/)
  if (!proposal) return false
  const subject = assignment(proposal[1], project)
  if (exact) return subject === task
  if (subject === task || subject === '这个') return true
  return proposal[1].match(/^交给\s*([\w.-]+)\s*(?:做|处理|执行)$/)?.[1] === project
}

// Only one concrete choice may be confirmed in chat. Never take a deployment
// target or an option from tool arguments, a report, or an assistant paraphrase.
export function conversationDecision(task: string): boolean {
  if (!task || task.length > 240 || [injection, withdrawal, question, onward, destructive].some(re => re.test(task)) ||
      /[,，;；。！!：:“”「」`<>]|草稿|讨论|建议|举例|如果|或|还是|以及|然后|顺便|另外|并|这个|那个|上述|之前|上面|原来|刚才|任一|任意|随便|推荐|合适|另一个|其一|任选|强制|跳过|绕过|不经|免确认/.test(task)) return false
  if (/^deploy (?:v?\d+(?:\.\d+){1,3}|[\da-f]{7,40}|(?:the )?(?:latest )?candidate)$/i.test(task)) return true
  if (/^(?:请)?(?:按常规流程|常规)?部署/.test(task))
    return /^(?:请)?(?:按常规流程|常规)?部署\s*(?:已验证的?|当前|本机|本地|最新|新)?(?:候选(?:版本|版)?|版本|构建|更新|新版|[a-f\d]{7,40}|v?\d+(?:\.\d+){1,3})(?:到(?:本机|本地|测试环境))?$/i.test(task)
  return /^(?:请)?(?:采用|选择|按|执行|实施|落实|使用|切换到|确定|选用|改用)(?:方案\s*[\w一二三四五六七八九十.-]+|[\w\p{Script=Han}.-]{1,20}方案)(?:执行|实施|实现|推进|开发)?$/u.test(task)
}

const agrees = /^(?:嗯[，, ]*)?(?:是的|对的?|好的|可以|没问题|就这样|搞[吧啊]|就这么办|按这个方案执行|确认执行|可以执行|同意|确认)[。！!]?$/

// The only implicit destination is Neruko's own chat UI. Match every clause,
// never forward free-form text following a recognized layout preference.
const layoutClause = /^(Footer|状态栏|底栏|版本号?|Host和TUI版本|输入框|聊天区|消息气泡|确认弹窗|分隔线)(?:应当|应该|始终|要)?(?:放|显示|固定|放置|位|保持)?(?:在|到)?((?:输入框|聊天区|聊天窗口)的?(?:下方|下边|下面|上方|上边|上面)|右下角|左下角|最底部|顶部|底部)$/i
function layoutText(text: string) {
  return text.toLowerCase().replace(/[\s*\x60]/g, '').replace(/(输入框|聊天区|聊天窗口)的?([上下])[边面方]/g, '$1$2方')
}

function interfaceRequest(original: string, design: string, project: string) {
  if (project !== 'neruko-dev' || !lowRisk(original) || original.length > 180) return false
  const request = layoutText(original).replace(/^(?:我希望|我想要?|请|帮我|麻烦)?(?:把|将|调整|修改)?(?:你的|neruko的?)?/, '')
  if (!/输入框|聊天区|聊天窗口|host和tui/.test(request)) return false
  const sketch = layoutText(design)
  if (!/建议|布局|固定|放在|显示|保持|独立一行/.test(sketch)) return false
  return request.replace(/[。！!]$/, '').split(/[，,。]/).every(clause => {
    const match = clause.match(layoutClause)
    if (!match) return false
    const [, component, position] = match
    return sketch.split(/[，。；;！？]/).some(part => part.includes(component) && part.includes(position))
  })
}

const recommendation = /(?:我)?建议(?:直接)?交给\s*([\w.-]+)(?=[，。\s]|$)/g
function contextualTask(turn: Turn, project: string): Intent | undefined {
  const history = turn.previous
  const last = history?.at(-1), previous = history?.at(-2)
  if (!history || last?.role !== 'assistant' || previous?.role !== 'user') return
  const resumed = agrees.test(previous.text.trim())
  const source = resumed ? history.at(-4) : previous
  const reply = resumed ? history.at(-3) : last
  if (source?.role !== 'user' || reply?.role !== 'assistant') return
  const original = source.text.trim()
  const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[*\x60]/g, '').trim()
  const design = clean(reply.text), suggestion = clean(last.text)
  const task = trustedTask(original.replace(/^(?:我希望|我想要?)\s*/, '').replace(/[。！!]$/, ''))
  const exact = task && proposed(design, project, task)
  const named = [...design.matchAll(recommendation)]
  if (resumed) {
    // A second acknowledgement can only finish the same handoff. It cannot
    // supply a missing recipient for a different task or introduce new work.
    const handoff = [...suggestion.matchAll(recommendation)]
    if (handoff.length !== 1 || handoff[0][1] !== project) return
    const [summary, tail] = suggestion.split(handoff[0][0])
    if (summary.trim() || tail.replace(/[。！!]/g, '').trim()) {
      if (!interfaceRequest(original, design, project)) return
      // A recap may include the rendered mock-up. Only the recommendation
      // itself may name a recipient, and it must refer back to this layout.
      const subject = tail.match(/^[，,]\s*(?:作为|用于)?(?:现有)?\s*(\w+|状态栏|底栏|输入框|聊天区|消息气泡|确认弹窗|分隔线)\s*(?:功能)?的?(?:布局|位置)(?:调整|修改|优化)?。?$/)
      if (!subject || !layoutText(original).includes(layoutText(subject[1]))) return
      if (summary.trim() && !layoutText(summary).includes(layoutText(subject[1]))) return
      if (/修复|排查|新增|重构|另外|顺便|改做/.test(summary)) return
    }
  }
  for (const message of new Set([design, suggestion])) {
    if (injection.test(message) || actionRisk('send', message) || risk.test(message) || withdrawal.test(message) ||
        /不建议|不支持|不应|不做|已派发|已发送|方案\s*[AB一二]|二选一|或者|还是|另一种|待定|示例|举例|假设|如果|讨论|也可以|待确认/.test(message)) return
    if (message === design && exact) continue
    const rest = message.replace(recommendation, (_, target) => target === project ? '' : '交给')
    if (onward.test(rest) || /仓库|网站|网页|项目|交由|委托|[？?]/.test(rest)) return
  }
  const namedTask = task && named.length === 1 && named[0][1] === project && design.includes(task)
  if (!exact && !namedTask && !interfaceRequest(original, design, project)) return
  return { level: 'chat', task: original, source: source.id, suggestion: reply.id, resumed }
}

export function confirmationIntent(turn: Turn, project: string, text?: string): Intent | undefined {
  const direct = dispatchIntent(turn, project, text)
  if (direct) {
    const reply = turn.previous?.at(-1)
    const suggestion = agrees.test(turn.text.trim()) && reply?.role === 'assistant' ? reply.id : undefined
    return { level: 'direct', task: direct.task, suggestion }
  }
  const input = turn.text.trim().replace(/[。！!]$/, '')
  const subject = assignment(input, project)
  const approval = agrees.test(input)
  if (approval) {
    const contextual = contextualTask(turn, project)
    if (contextual) return contextual
  }
  if (approval || subject === '这个') {
    const reply = turn.previous?.at(-1), source = turn.previous?.at(-2)
    if (reply?.role === 'assistant' && source?.role === 'user' && typeof source.text === 'string' &&
        typeof reply.text === 'string' && !injection.test(source.text)) {
      const original = source.text.trim().replace(/[。！!]$/, '')
      const task = assignment(original, project) ?? original
      if (approval && conversationDecision(task) && !actionRisk('send', task) && proposed(reply.text.trim(), project, task, true))
        return { level: 'chat', task, source: source.id, suggestion: reply.id }
    }
    return { clarify: true }
  }
  if (!subject && /^(?:请)?(?:让|交给|派给)\s*[\w.-]+/.test(input)) return { clarify: true }
  if (injection.test(input) || (subject && /禁止发送|仅为示例|只是示例|不得发送|勿发/.test(subject))) return { clarify: true }
  if (!subject) return
  if (question.test(subject) || isStop(subject) || /^(?:请)?(?:修复|调整|处理|执行|解决|修改|部署)?(?:这个|那个|它|上面|之前|刚才)(?:问题|任务|需求)?$/.test(subject))
    return { clarify: true }
  const popup = actionRisk('send', subject)
  if (popup) return { level: 'popup', task: subject }
  if (conversationDecision(subject)) return { level: 'chat', task: subject }
  if (/^(?:请)?(?:采用|选择|执行|使用|部署|按|切换到|改用)/.test(subject) && /方案|部署/.test(subject))
    return { clarify: true }
}

// The model's proposal can trigger this check, but can never supply the message body.
export function dispatchIntent(turn: Turn, project: string, text?: string) {
  if (!validProjectName(project) || !Number.isSafeInteger(turn?.id) || typeof turn.text !== 'string' ||
      typeof text !== 'string' || !text.trim() || injection.test(turn.text)) return
  const input = turn.text.trim().replace(/[。！!]$/, '')
  const subject = assignment(input, project)
  if (subject && subject !== '这个') {
    const task = trustedTask(subject)
    if (task) return { task }
    return
  }
  if (subject !== '这个' && input !== '搞吧') return
  if (!Array.isArray(turn.previous)) return
  const last = turn.previous.at(-1)
  const reply = last?.role === 'assistant' ? last : undefined
  const source = reply ? turn.previous.at(-2) : last
  if (source?.role !== 'user' || typeof source.text !== 'string') return
  const task = trustedTask(source.text.trim().replace(/[。！!]$/, ''))
  if (!task) return
  if (reply && typeof reply.text !== 'string') return
  if (reply && proposed(reply.text.trim(), project, task)) return { task }
  if (input === '搞吧' || (reply && !/^(?:知道了|好的|明白了|收到|可以)。?$/.test(reply.text.trim()))) return
  return { task }
}
