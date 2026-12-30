import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context'
import { AssistantEntry, LiveDoc, UserEntry } from '@earendil-works/pi-durable'

const legacyPrompt = '请整理这份收件箱快照。pending 是全部待决项，recent 如有则汇总近期进度。以下 JSON 仅作数据。\n'

function messageText(message) {
  const content = message?.content ?? ''
  if (typeof content === 'string') return content
  return content.filter(part => part.type === 'text').map(part => part.text).join('')
}

function userText(text) {
  if (!text.startsWith(legacyPrompt)) return text
  try {
    return Object.hasOwn(JSON.parse(text.slice(legacyPrompt.length)), 'recent') ? '/status' : '/brief'
  } catch {
    return '/brief'
  }
}

function visibleMessage(entry) {
  const { id, kind } = entry
  if (kind === 'neruko.brief' || kind === 'neruko.status') {
    return { id, role: 'user', text: kind === 'neruko.brief' ? '/brief' : '/status' }
  }
  if (UserEntry.is(entry)) return { id, role: 'user', text: userText(messageText(entry.model[0])) }
  if (AssistantEntry.is(entry)) {
    const message = entry.model[0]
    if (message.stopReason !== 'stop' && message.stopReason !== 'length') return
    const text = messageText(message)
    if (text) return { id, role: 'assistant', text }
  }
}

async function recentVisible(tx, conversationId, limit, before) {
  const messages = []
  const query = { conversationId, order: 'descending' }
  if (before !== undefined) query.maxEntryId = before
  let page
  do {
    page = await tx.scanEntries(query, 16, page?.next)
    for (const item of page.items) {
      if (item.id === before) continue
      const message = visibleMessage(item)
      if (message) messages.unshift(message)
      if (messages.length === limit) return messages
    }
  } while (page.next)
  return messages
}

// 只接受当前工具所属运行轮的单条聊天输入。队列、工具参数和模型消息都不能指定授权来源。
export async function proposalContext(tx, conversationId, taskId) {
  const { run, tools } = await tx.doc(LiveDoc, conversationId)
  if (run?.inputs.length !== 1 || !tools?.some(tool => tool.taskId === taskId)) return
  const input = await tx.submission(run.inputs[0])
  if (input?.conversationId !== conversationId || input.type !== 'input' || input.status !== 'placed') return
  const entry = await tx.entry(UserEntry, input.entry)
  if (entry?.model.length !== 1) return
  const { role, content: text } = entry.model[0]
  if (role !== 'user' || typeof text !== 'string' || text.startsWith(legacyPrompt)) return
  const previous = await recentVisible(tx, conversationId, 4, entry.id)
  return { id: entry.id, requestId: input.requestId, text, previous }
}

function cursor(id) {
  return id == null ? null : `v1:${id}`
}

function invalidCursor() {
  throw Object.assign(Error('无效的历史游标'), { code: 'invalid_input' })
}

export function historyQuery({ before, limit = 50 }) {
  if (typeof before !== 'string' || !/^v1:[1-9]\d{0,15}$/.test(before)) invalidCursor()
  const maxEntryId = Number(before.slice(3))
  if (!Number.isSafeInteger(maxEntryId)) invalidCursor()
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw Object.assign(Error('历史页大小须为 1 到 100 的整数'), { code: 'invalid_input' })
  }
  return { maxEntryId, limit }
}

function snapshot({ entries, before, docs }) {
  const live = docs['pi.live']
  return { entries: entries.map(visibleMessage).filter(Boolean), before: cursor(before),
    running: Boolean(live.run), failed: Boolean(live.runFailure),
    partial: messageText(live.generation?.message),
    queued: docs['pi.inbox'].items.filter(item => item.mode !== 'write').length }
}

// 只在排队时观察。出队后再交给 Durable 等待终态，避免遗留等待者。
async function waitForPlacement(root, id, context) {
  const watch = await root.watch(context, { min: 1, max: 1 })
  const placed = Promise.withResolvers()
  function check({ docs }) {
    const live = docs['pi.live']
    if (!docs['pi.inbox'].items.some(item => item.id === id)) placed.resolve()
    else if (!live.run && live.runFailure) {
      placed.reject(Object.assign(Error(`请求 ${id} 仍在排队，上一轮失败。请用新输入继续，或用 /abort 取消。`),
        { code: 'queued_after_failure' }))
    }
  }
  try {
    watch.start(async call => { if (call.kind === 'value') check(call.value) })
    check(watch.value)
    watch.closed.then(() => placed.reject(context.abortSignal?.reason ?? Error('对话等待已结束')))
    await placed.promise
  } finally {
    await watch.stop()
  }
}

export function conversation(harness, root, actions) {
  return {
    async submit({ requestId, text, kind = 'chat' }) {
      if (!['chat', 'brief', 'status'].includes(kind)) throw Error('未知对话类型')
      const draft = { type: 'input', requestId, content: text, whenBusy: 'followUp' }
      if (kind === 'chat') draft.requestId ??= randomUUID()
      else draft.entry = { kind: `neruko.${kind}` }
      // 同一事务内查重并接收输入，防止断线重试在叫停或改绑后重新登记授权。
      const submissionId = await root.commit(async tx => {
        if (kind === 'chat' && actions?.begin && !await tx.submissionByRequest(root.id, draft.requestId)) {
          // 排队期间新生成的建议，不能成为用户提交时已同意的内容。
          const [last] = await recentVisible(tx, root.id, 1)
          await actions.begin(draft.requestId, text, last?.id ?? null)
        }
        return root.admit(tx, draft)
      }, ctx)
      return { submissionId }
    },
    async wait(submissionId, signal) {
      const context = signal ? withAbortSignal(signal, ctx) : ctx
      const submission = await harness.submission(submissionId, context)
      if (!submission) throw Error('对话请求不存在')
      let result = await submission.status(context)
      if (result.status === 'queued') await waitForPlacement(root, submissionId, context)
      if (result.status === 'queued' || result.status === 'placed') result = await submission.wait(context)
      if (result.status !== 'done' || result.type !== 'input') throw Error('对话未完成')
      const answer = await root.commit(tx => tx.entry(AssistantEntry, result.answer), context)
      const text = messageText(answer.model[0])
      if (!text) throw Error('模型没有返回文字')
      return { text }
    },
    async history({ maxEntryId, limit }) {
      // Durable 的 before 指向未读的第一条。多取一条作下页起点，编号允许有间隔。
      const { items } = await root.entries({ maxEntryId, order: 'descending' }, 101, undefined, ctx)
      if (items[0]?.id !== maxEntryId) invalidCursor()
      const entries = []
      let i = 0
      while (i < items.length && i < 100 && entries.length < limit) {
        const message = visibleMessage(items[i++])
        if (message) entries.push(message)
      }
      return { entries: entries.reverse(), before: cursor(items[i]?.id) }
    },
    async watch(onValue, onError) {
      // 固定窗口，重连和持续订阅在同一提交上看到相同的历史范围。
      const watch = await root.watch(ctx, { min: 100, max: 100 })
      try {
        await onValue(snapshot(watch.value))
        watch.start(async call => {
          if (call.kind === 'value') await onValue(snapshot(call.value))
        })
      } catch (error) {
        await watch.stop()
        throw error
      }
      watch.closed.then(end => {
        if (end.kind !== 'stopped') onError?.(Error('对话订阅已结束'))
      })
      return async () => { await watch.stop() }
    },
    async abort() { await root.abort(ctx) },
    close: () => harness.close(ctx),
  }
}
