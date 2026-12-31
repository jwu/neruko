import { followExisting, inspectRequest, mentionsReference, missingScope, outsideDevelopment, referenceOnly, requestVerdict, withheldRequest } from './direct-request.ts'
import { checkedScope, guardContext, missingChoice, missingTarget, noAction } from './semantic-scope.ts'
import type { Refusal } from './semantic-scope.ts'
import type { Assessment, ReviewContext, Verdict } from './intent-review.ts'
import type { DatabaseSync } from 'node:sqlite'
import { confirmationIntent, isStop, safeContext } from './dispatch-intent.ts'
import type { ActionInput, FollowUp, Snapshot, Submission } from './action-types.ts'

type Binding = { name: string; address: string; version: number }
type Evidence = {
  text: string
  review?: Promise<Verdict>
  directReview?: Promise<Verdict>
  attempted?: boolean
  visibleThrough: number | null
  previousRequest?: string
  bindings: Binding[]
  offer?: { entry: number; project: string; text: string; snapshot: Snapshot }
}
export type Plan = {
  current: Evidence
  turn: Submission
  text: string
  initial?: Snapshot
} & (
  | { purpose: 'dispatch'; level: 'direct' | 'chat' | 'popup'; suggestion?: number; taskId?: never }
  | { purpose: FollowUp; level: 'direct'; taskId: string; suggestion?: never; initial: Snapshot }
)

function sharesTopic(source: string, text: string) {
  return [...source.matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].some(match => text.includes(match[1]))
}

function invalid(message: string): never { throw Object.assign(Error(message), { code: 'invalid_input' }) }
const followUps = {
  progress: '请回报当前进度和阻塞项。',
  verify: '请核对原验收条件，回报测试证据和余项。',
}

// Only a live chat submission can initiate delivery. Losing this in-memory
// evidence (including on restart) leaves the ordinary confirmation path intact.
export function dispatchPolicy(db: DatabaseSync) {
  const turns = new Map<string, Evidence>()
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_log (
    action TEXT PRIMARY KEY, task TEXT NOT NULL, request TEXT NOT NULL, entry INTEGER NOT NULL,
    purpose TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, stopped TEXT,
    UNIQUE(request, purpose)
  ); CREATE INDEX IF NOT EXISTS dispatch_task ON dispatch_log(task)`)
  const receipt = db.prepare(`SELECT a.*, d.task, d.purpose, d.entry, d.stopped FROM dispatch_log d
    JOIN action_requests a ON a.id=d.action WHERE request=? AND purpose=?`)
  const origin = db.prepare(`SELECT a.*, d.stopped FROM dispatch_log d JOIN action_requests a ON a.id=d.action
    WHERE d.action=? AND d.purpose='dispatch'`)

  function begin(requestId: string, text: string, visibleThrough: number | null) {
    if (isStop(text)) {
      turns.clear()
      return db.prepare('UPDATE dispatch_log SET stopped=CURRENT_TIMESTAMP WHERE stopped IS NULL').run().changes > 0
    }
    if (!requestId || turns.has(requestId)) return
    const bindings = db.prepare(`SELECT p.name, p.address, COALESCE(b.version,1) AS version FROM projects p
      LEFT JOIN binding_versions b ON b.name=p.name WHERE p.address IS NOT NULL`).all() as Binding[]
    const previousRequest = [...turns.keys()].at(-1)
    turns.set(requestId, { text, bindings, visibleThrough, previousRequest })
    if (turns.size > 128) {
      const oldest = turns.keys().next()
      if (!oldest.done) turns.delete(oldest.value)
    }
  }

  function abort() {
    turns.clear()
    return db.prepare(`UPDATE dispatch_log SET stopped=CURRENT_TIMESTAMP WHERE stopped IS NULL AND
      action IN (SELECT id FROM action_requests WHERE status='running')`).run().changes > 0
  }

  function plan(input: ActionInput, turn?: Submission, assessment?: Assessment, signal?: AbortSignal):
      Plan | Refusal | undefined | Promise<Plan | Refusal> {
    const { project, followUp, taskId, text } = input
    const current = turn && turns.get(turn.requestId)
    const trusted = turn && current && current.text === turn.text && Number.isSafeInteger(turn.id)
    if (followUp !== undefined || taskId !== undefined) {
      if (!trusted || input.kind !== 'send' || typeof taskId !== 'string' ||
          !['progress', 'verify', 'context'].includes(followUp)) invalid('无法核对跟进授权')
      const row = origin.get(taskId)
      if (!row || row.status !== 'done' || row.stopped) invalid('任务未发送或已停止跟进')
      const initial = JSON.parse(String(row.snapshot)) as Snapshot
      if (initial.project !== project) invalid('跟进不能更换项目')
      const sameTurn = receipt.get(turn.requestId, 'dispatch')?.id === taskId
      const prompt = turn.text.trim()
      let body: string
      if (followUp === 'context') {
        // Never copy tool results, assistant suggestions, or an arbitrary substring.
        const fact = prompt.match(/^(?:补充|补充信息|补充上下文)[：:]\s*(.+)$/)?.[1]
        const reference = !sameTurn && text === prompt && referenceOnly(prompt)
        const original = sameTurn && !current.directReview && initial.confirmation?.level !== 'chat' && text === initial.text
        if (!reference && !original && !(safeContext(text) && fact === text))
          invalid('只能补充本任务中用户明确提供的原文')
        body = reference ? `补充参考：${prompt}` : `补充已知信息：${text}`
      } else {
        body = followUps[followUp]
        const request = followUp === 'progress' ? /^(?:请)?(?:查|问|看看|追问|跟进)?(?:一下)?(?:当前|任务)?进度(?:如何|怎么样|到哪了)?[？?。]?$/
          : /^(?:请)?(?:核实|核对|检查|查看|确认)(?:一下)?(?:验收|测试)结果[？?。]?$/
        if (text !== undefined || (!sameTurn && !request.test(prompt) && !/^(?:请)?继续跟进[。！!]?$/.test(prompt))) invalid('当前对话没有要求跟进此任务')
      }
      if (!sameTurn) {
        const previous = turn.previous?.findLast(message => message.role === 'user')
        const linked = previous && db.prepare(`SELECT 1 FROM dispatch_log d JOIN action_requests a ON a.id=d.action
          WHERE d.entry=? AND d.task=? AND d.stopped IS NULL AND a.status='done'`).get(previous.id, taskId)
        if (!linked || current.visibleThrough !== turn.previous?.at(-1)?.id)
          invalid('当前对话与原任务不连续，请明确要跟进的任务')
      }
      return { current, turn, level: 'direct', initial, purpose: followUp, taskId, text: `[任务 ${taskId}] ${body}` }
    }
    if (!trusted) return turn ? { clarify: true } : undefined
    current.attempted = true
    if (/^(?:取消|算了|先不|不要|别发|停止|停下)/.test(turn.text.trim())) return noAction
    const visible = current.visibleThrough != null && turn.previous?.at(-1)?.id === current.visibleThrough
    const context = visible ? turn : { ...turn, previous: [] }
    if (input.kind !== 'send') return
    if (withheldRequest(turn.text)) return noAction
    if (assessment && ['answer', 'cancel'].includes(assessment.intent)) return noAction
    if (assessment?.intent === 'choice') return missingChoice
    const choice = confirmationIntent(context, project, text)
    if (choice && !('clarify' in choice)) {
      if (choice.level === 'direct' && outsideDevelopment(choice.task)) return noAction
      if (choice.level === 'direct' && current.bindings.some(row => row.name !== project &&
          turn.text.toLowerCase().split(/[^\w.-]+/).includes(row.name.toLowerCase()))) return missingTarget
      return { current, turn, purpose: 'dispatch', text: choice.task, level: choice.level }
    }
    if (assessment?.intent === 'request' && text)
      return directRequest(current, context, project, assessment, signal)
    if (referenceOnly(turn.text)) return followExisting
    if (choice) return missingScope
    if (assessment) {
      if (mentionsReference.test(turn.text) || assessment.intent !== 'accept' || !visible || !text) return noAction
      return review(current, turn, project, text, assessment, signal)
    }
    // A reply cannot fall back to a model-authored popup when evidence is absent.
    if ('intent' in input || !/(?:发消息|再发一次|让|交给|派给)/.test(turn.text) && turn.text.trim() !== text?.trim())
      return noAction
  }

  async function directRequest(current: Evidence, turn: Submission, project: string,
      assessment: Assessment, signal?: AbortSignal): Promise<Plan | Refusal> {
    let request = turn.text
    let suggestion: number | undefined
    const reference = referenceOnly(request)
    if (reference) {
      const user = turn.previous?.at(-2), assistant = turn.previous?.at(-1)
      const priorId = current.previousRequest
      const prior = priorId && turns.get(priorId)
      if (!prior || user?.role !== 'user' || assistant?.role !== 'assistant' || prior.text !== user.text ||
          prior.visibleThrough !== (turn.previous?.at(-3)?.id ?? null) || !(user.id < assistant.id && assistant.id < turn.id))
        return missingScope
      const priorAction = db.prepare('SELECT 1 FROM proposal_links WHERE request=?').get(priorId)
      if (priorAction) return receipt.get(priorId, 'dispatch')?.status === 'done' ? followExisting : noAction
      const original = prior.bindings.find(row => row.name === project)
      const target = current.bindings.find(row => row.name === project)
      if (!original || original.address !== target?.address || original.version !== target.version) return missingTarget
      if (prior.attempted || withheldRequest(assistant.text) || referenceOnly(user.text)) return noAction
      suggestion = assistant.id
      request = user.text
    }
    const scope = inspectRequest(request, project, current.bindings.map(row => row.name))
    if ('clarify' in scope) return scope
    if (scope.popup) return reference ? noAction : { current, turn, purpose: 'dispatch', level: 'popup', text: request }
    current.directReview ??= assessment.review({ request }, signal)
    const verdict = await current.directReview
    signal?.throwIfAborted()
    if (turns.get(turn.requestId) !== current) return noAction
    const refused = requestVerdict(request, scope.target, verdict)
    if (refused) return refused
    const text = reference ? request + '\n补充参考：' + turn.text : request
    return { current, turn, purpose: 'dispatch', level: 'direct', text, suggestion }
  }

  async function review(current: Evidence, turn: Submission, project: string, body: string,
      assessment: Assessment, signal?: AbortSignal): Promise<Plan | Refusal> {
    const messages = turn.previous ?? []
    const user = messages.at(-2), assistant = messages.at(-1)
    if (user?.role !== 'user' || assistant?.role !== 'assistant' || !(user.id < assistant.id && assistant.id < turn.id))
      return noAction
    const target = current.bindings.find(row => row.name === project)
    if (!target) return missingTarget
    const offer = [...turns.values()].find(item => item.offer?.entry === user.id)
    let sourceId = current.previousRequest
    let source = sourceId && turns.get(sourceId)
    let suggestion = assistant.id
    let context: ReviewContext = { request: user.text, proposal: assistant.text, reply: turn.text }
    if (offer?.offer) {
      if (offer.text !== user.text || offer.offer.project !== project) return noAction
      source = offer
    } else {
      if (!source || source.text !== user.text || source.visibleThrough !== (messages.at(-3)?.id ?? null)) return noAction
      const first = messages.at(-4), proposal = messages.at(-3)
      if (first?.role === 'user' && proposal?.role === 'assistant' &&
          !sharesTopic(user.text, assistant.text) && sharesTopic(first.text, assistant.text)) {
        sourceId = source.previousRequest
        source = sourceId && turns.get(sourceId)
        if (!source || source.text !== first.text || !(first.id < proposal.id && proposal.id < user.id)) return noAction
        suggestion = proposal.id
        context = { request: first.text, proposal: proposal.text, firstReply: user.text, handoff: assistant.text, reply: turn.text }
      }
      const original = source.bindings.find(row => row.name === project)
      if (original?.version !== target.version || original.address !== target.address) return missingTarget
      if (sourceId && db.prepare('SELECT 1 FROM proposal_links WHERE request=?').get(sourceId)) return noAction
    }
    const refused = guardContext(context, project, current.bindings.map(row => row.name))
    if (refused) return refused
    current.review ??= assessment.review(context, signal)
    const verdict = await current.review
    signal?.throwIfAborted()
    if (turns.get(turn.requestId) !== current) return noAction
    const scope = checkedScope(context, project, body, verdict)
    if ('clarify' in scope) return scope
    if (offer?.offer && offer.offer.text !== scope.task) return noAction
    return { current, turn, purpose: 'dispatch', text: scope.task, level: 'chat', suggestion, initial: offer?.offer?.snapshot }
  }

  function verify(plan: Plan, snapshot: Snapshot) {
    const { project, address, bindingVersion, createdMs, machine, cwd } = snapshot
    const bound = plan.current.bindings.find(row => row.name === project)
    if (turns.get(plan.turn.requestId) !== plan.current || !bound || bound.address !== address || bound.version !== bindingVersion)
      invalid('已停止或项目绑定已变化，请重新核对')
    const old = plan.initial
    if (old && (old.address !== address || old.bindingVersion !== bindingVersion || old.createdMs !== createdMs ||
        old.machine !== machine || old.cwd !== cwd || (plan.taskId && origin.get(plan.taskId)?.stopped))) invalid('原任务绑定已失效')
  }
  return { begin, abort, plan, verify, prior: (plan: Plan) => receipt.get(plan.turn.requestId, plan.purpose) }
}
