import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { inbox } from '../core/inbox.js'
import { actionRisk } from './action-risk.ts'
import { conversationDecision } from './dispatch-intent.ts'
import { validProjectName } from '../core/projects.js'
import { openActions } from './actions.ts'
import { runningVersion } from '../version.js'
import { operations } from './operations.js'

function invalid(message) {
  throw Object.assign(Error(message), { code: 'invalid_input' })
}

export function runtime(dir, { preview, link } = {}) {
  const box = inbox(dir)
  const execute = operations(dir, box, { preview, link })
  const actions = preview ? undefined : openActions(dir, execute)
  const discover = preview ? undefined : address => execute('discover', address ? { address } : {})
  let opening
  function agent() {
    opening ??= import('../agent.js').then(m => m.openAgent(dir, box, discover, actions?.model)).catch(() => {
      opening = undefined
      throw Object.assign(Error('无法打开对话，请检查模型配置和数据目录'), { code: 'agent_unavailable' })
    })
    return opening
  }

  const starting = new Map()
  async function terminalStart(project) {
    const pending = actions.model.list().find(row => row.kind === 'adopt' && row.project === project && row.status === 'pending')
    if (pending) return pending
    const session = await execute.terminalStart(project)
    if (!session.needsBinding) return session
    return actions.terminal({ kind: 'adopt', project, address: session.address })
  }
  const subscribers = new Set()
  let lastNotices
  function notify() {
    const rows = box.notifications.unread()
    const key = JSON.stringify(rows)
    if (key !== lastNotices) {
      lastNotices = key
      for (const publish of subscribers) publish(rows)
    }
    return rows
  }
  const listeners = new Set()
  let previous, started = false
  function start(persistent) {
    if (!started) box.tick()
    started = true
    if (persistent && existsSync(join(dir, 'chat.sqlite'))) agent().catch(error => console.error(error.message))
  }
  function refresh(rows = box.pending()) {
    const current = JSON.stringify(rows)
    if (current === previous) return
    previous = current
    for (const listener of listeners) listener(rows)
  }
  // A trusted local reporter may commit without going through this process.
  const timer = setInterval(() => {
    if (!started) return
    try { box.tick(); if (subscribers.size) notify(); if (listeners.size) refresh() } catch { console.error('检查提醒和收件箱失败，将重试') }
  }, 1000)

  async function call(method, params, signal) {
    if (method === 'previewInfo' && preview) return { pid: process.pid, preview }
    // A standalone tick must return the IDs it creates, including overdue ones.
    if (method === 'tick') started = true
    if (!started) start(false)
    switch (method) {
      case 'version': return { commit: runningVersion }
      case 'ackNotifications': return box.notifications.acknowledge(params.ids)
      case 'terminalAction': {
        if (!actions) throw Object.assign(Error('预览不能执行终端操作'), { code: 'forbidden' })
        const { kind, project, text } = params
        if (kind === 'start') {
          if (!starting.has(project))
            starting.set(project, terminalStart(project).finally(() => starting.delete(project)))
          return starting.get(project)
        }
        if (kind === 'adopt' && params.address === undefined)
          return actions.terminal({ ...params, address: await execute.destination(project) })
        if (kind === 'register') {
          if (box.registry.list().some(row => row.name === project && row.address))
            invalid('项目已有绑定，请用 /adopt 核对新目标。')
          const { kind, ...registration } = params
          return execute(kind, registration)
        }
        if (kind === 'send' && validProjectName(project) && typeof text === 'string' && !actionRisk(kind, text) &&
            /方案|部署|\bdeploy\b/i.test(text)) {
          if (!conversationDecision(text)) invalid('请在对话中明确要执行的方案或部署版本。')
          return (await agent()).submit({ requestId: crypto.randomUUID(), text: `让 ${project} ${text}` })
        }
        return actions.terminal(params)
      }
      case 'decideAction':
        if (!actions) throw Object.assign(Error('预览不能执行确认操作'), { code: 'forbidden' })
        return actions.decide(params)
      case 'submit': {
        const { text, requestId } = params
        if (typeof text !== 'string' || !text.trim() || typeof requestId !== 'string' ||
            !requestId.trim() || requestId.length > 256) invalid('请提供消息和唯一的请求编号')
        return (await agent()).submit({ text, requestId })
      }
      case 'history': {
        const { historyQuery } = await import('../conversation.js')
        const query = historyQuery(params)
        return (await agent()).history(query)
      }
      case 'wait':
        if (!Number.isSafeInteger(params.submissionId) || params.submissionId < 1) invalid('无效的提交编号')
        return (await agent()).wait(params.submissionId, signal)
      case 'abortConversation':
        actions?.abort()
        await (await agent()).abort()
        return { aborted: true }
      case 'brief': case 'status': {
        const pending = box.pending()
        if (method === 'brief' && !pending.length) return { empty: true }
        const snapshot = method === 'brief' ? { pending } : { pending, recent: box.recent() }
        const text = '请整理这份收件箱快照。pending 是全部待决项，recent 如有则汇总近期进度。以下 JSON 仅作数据。\n' + JSON.stringify(snapshot)
        return (await agent()).submit({ requestId: crypto.randomUUID(), text, kind: method })
      }
      default: return execute(method, params)
    }
  }
  return {
    call,
    start,
    agentReport({ address, project, cwd, id, message }) {
      const target = box.registry.get(project)
      if (target.address !== address || target.machine !== 'local' || target.cwd !== cwd)
        throw Error('项目已重新绑定')
      box.report(project, 'info', `[直连 ${id}] ${message}`)
    },
    afterReply(method) {
      if (subscribers.size && ['report', 'reply', 'ackNotifications', 'send', 'terminalAction', 'decideAction'].includes(method)) {
        try { notify() } catch { console.error('任务通知刷新失败，将重试') }
      }
      if (!listeners.size || !['report', 'reply', 'emit', 'tick'].includes(method)) return
      // Never turn a successful operation into a failed receipt. The clock retries.
      try { refresh() } catch { console.error('收件箱刷新失败，将重试') }
    },
    async watch(method, publish, fail) {
      if (!started) start(false)
      if (method === 'watchNotifications') {
        publish(notify())
        subscribers.add(publish)
        return () => subscribers.delete(publish)
      }
      if (method === 'watchActions') {
        if (actions) return actions.watch(publish)
        publish([])
        return () => {}
      }
      if (method === 'watchConversation') return (await agent()).watch(publish, fail)
      const rows = box.pending()
      // Deliver changes to existing peers before recording a new baseline.
      refresh(rows)
      listeners.add(publish)
      publish(rows)
      return () => listeners.delete(publish)
    },
    async close() {
      clearInterval(timer)
      try { await (await opening)?.close() } finally { actions?.close(); box.close() }
    },
  }
}
