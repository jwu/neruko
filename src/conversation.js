import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context'
import { AssistantEntry, UserEntry } from '@earendil-works/pi-durable'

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

function snapshot({ entries, docs }) {
  const live = docs['pi.live']
  const visible = []
  for (const entry of entries) {
    const { id, kind } = entry
    if (kind === 'neruko.brief' || kind === 'neruko.status') {
      visible.push({ id, role: 'user', text: kind === 'neruko.brief' ? '/brief' : '/status' })
    } else if (UserEntry.is(entry)) {
      visible.push({ id, role: 'user', text: userText(messageText(entry.model[0])) })
    } else if (AssistantEntry.is(entry)) {
      const message = entry.model[0]
      if (message.stopReason !== 'stop' && message.stopReason !== 'length') continue
      const text = messageText(message)
      if (text) visible.push({ id, role: 'assistant', text })
    }
  }
  return { entries: visible, running: Boolean(live.run), failed: Boolean(live.runFailure),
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

export function conversation(harness, root) {
  return {
    async submit({ requestId, text, kind = 'chat' }) {
      if (!['chat', 'brief', 'status'].includes(kind)) throw Error('未知对话类型')
      const draft = { type: 'input', requestId, content: text, whenBusy: 'followUp' }
      if (kind !== 'chat') draft.entry = { kind: `neruko.${kind}` }
      const submission = await root.submit(draft, ctx)
      return { submissionId: submission.id }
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
