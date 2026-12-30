import { dispatchIntent, isStop, safeContext } from './dispatch-intent.js'

const invalid = message => { throw Object.assign(Error(message), { code: 'invalid_input' }) }
const followUps = {
  progress: '请回报当前进度和阻塞项。',
  verify: '请核对原验收条件，回报测试证据和余项。',
}

// Only a live chat submission can initiate delivery. Losing this in-memory
// evidence (including on restart) leaves the ordinary confirmation path intact.
export function dispatchPolicy(db) {
  const turns = new Map()
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_log (
    action TEXT PRIMARY KEY, task TEXT NOT NULL, request TEXT NOT NULL, entry INTEGER NOT NULL,
    purpose TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, stopped TEXT,
    UNIQUE(request, purpose)
  ); CREATE INDEX IF NOT EXISTS dispatch_task ON dispatch_log(task)`)
  const receipt = db.prepare(`SELECT a.*, d.task, d.purpose, d.entry, d.stopped FROM dispatch_log d
    JOIN action_requests a ON a.id=d.action WHERE request=? AND purpose=?`)
  const origin = db.prepare(`SELECT a.*, d.stopped FROM dispatch_log d JOIN action_requests a ON a.id=d.action
    WHERE d.action=? AND d.purpose='dispatch'`)

  function begin(requestId, text, visibleThrough) {
    if (isStop(text)) {
      turns.clear()
      return db.prepare('UPDATE dispatch_log SET stopped=CURRENT_TIMESTAMP WHERE stopped IS NULL').run().changes > 0
    }
    if (!requestId || turns.has(requestId)) return
    const bindings = db.prepare(`SELECT p.name, p.address, COALESCE(b.version,1) AS version FROM projects p
      LEFT JOIN binding_versions b ON b.name=p.name WHERE p.address IS NOT NULL`).all()
    turns.set(requestId, { text, bindings, visibleThrough })
    if (turns.size > 128) turns.delete(turns.keys().next().value)
  }

  function plan(input, turn) {
    const { project, followUp, taskId, text } = input
    const current = turns.get(turn?.requestId)
    const trusted = current && current.text === turn.text && Number.isSafeInteger(turn.id)
    if (followUp !== undefined || taskId !== undefined) {
      if (!trusted || input.kind !== 'send' || typeof taskId !== 'string' ||
          !['progress', 'verify', 'context'].includes(followUp)) invalid('无法核对跟进授权')
      const row = origin.get(taskId)
      if (!row || row.status !== 'done' || row.stopped) invalid('任务未发送或已停止跟进')
      const initial = JSON.parse(row.snapshot)
      if (initial.project !== project) invalid('跟进不能更换项目')
      const sameTurn = receipt.get(turn.requestId, 'dispatch')?.id === taskId
      const prompt = turn.text.trim()
      let body = followUps[followUp]
      if (followUp === 'context') {
        // Never copy tool results, assistant suggestions, or an arbitrary substring.
        const fact = prompt.match(/^(?:补充|补充信息|补充上下文)[：:]\s*(.+)$/)?.[1]
        if (!(sameTurn && text === initial.text) && !(safeContext(text) && fact === text))
          invalid('只能补充本任务中用户明确提供的原文')
        body = `补充已知信息：${text}`
      } else {
        const request = followUp === 'progress' ? /^(?:请)?(?:查|问|看看|追问|跟进)?(?:一下)?(?:当前|任务)?进度(?:如何|怎么样|到哪了)?[？?。]?$/
          : /^(?:请)?(?:核实|核对|检查|查看|确认)(?:一下)?(?:验收|测试)结果[？?。]?$/
        if (text !== undefined || (!sameTurn && !request.test(prompt) && !/^(?:请)?继续跟进[。！!]?$/.test(prompt))) invalid('当前对话没有要求跟进此任务')
      }
      if (!sameTurn) {
        const previous = turn.previous?.findLast(message => message.role === 'user')
        const linked = previous && db.prepare(`SELECT 1 FROM dispatch_log d JOIN action_requests a ON a.id=d.action
          WHERE d.entry=? AND d.task=? AND d.stopped IS NULL AND a.status='done'`).get(previous.id, taskId)
        if (!linked || current.visibleThrough !== turn.previous.at(-1).id)
          invalid('当前对话与原任务不连续，请明确要跟进的任务')
      }
      return { current, initial, purpose: followUp, taskId, text: `[任务 ${taskId}] ${body}` }
    }
    if (!trusted || input.kind !== 'send') return
    // A queued approval cannot refer to a suggestion written after submission.
    const visible = current.visibleThrough != null && turn.previous?.at(-1)?.id === current.visibleThrough
    const intent = dispatchIntent(visible ? turn : { ...turn, previous: [] }, project, text)
    if (intent) return { current, purpose: 'dispatch', text: intent.task }
  }

  function verify(plan, turn, snapshot) {
    const { project, address, bindingVersion, createdMs, machine, cwd } = snapshot
    const bound = plan.current.bindings.find(row => row.name === project)
    if (turns.get(turn.requestId) !== plan.current || !bound || bound.address !== address || bound.version !== bindingVersion)
      invalid('已停止或项目绑定已变化，请重新核对')
    const old = plan.initial
    if (old && (old.address !== address || old.bindingVersion !== bindingVersion || old.createdMs !== createdMs ||
        old.machine !== machine || old.cwd !== cwd || origin.get(plan.taskId)?.stopped)) invalid('原任务绑定已失效')
  }
  return { begin, plan, verify, prior: (turn, plan) => receipt.get(turn.requestId, plan.purpose) }
}
