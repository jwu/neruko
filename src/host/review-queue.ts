import type { taskEvents, Review } from '../core/task-events.ts'

type Store = ReturnType<typeof taskEvents>
type Reviewer = (input: Review, signal: AbortSignal) => Promise<string>

// The socket writer owns this queue. No conversation, action handles or dispatch
// credentials are passed to the reviewer. A crash may repeat a model call only.
export function reviewQueue(store: Store, publish: () => void, review?: Reviewer) {
  const running = new Map<number, { controller: AbortController, task: string }>()
  const completed = new Map<number, string | undefined>()
  let closed = false
  store.recover()
  async function run(report: number, input: Review, controller: AbortController) {
    let summary
    try {
      const deadline = AbortSignal.timeout(45000)
      const signal = AbortSignal.any([controller.signal, deadline])
      // A provider may ignore cancellation. Keep the task slot until it settles
      // or reaches the deadline, and discard any answer after cancellation.
      const timeout = Promise.withResolvers<never>()
      const expire = () => timeout.reject(deadline.reason)
      deadline.addEventListener('abort', expire, { once: true })
      try {
        summary = await Promise.race([review!(input, signal), timeout.promise])
        signal.throwIfAborted()
      } finally { deadline.removeEventListener('abort', expire) }
    } catch {
      summary = undefined
      // Keep a single deterministic fallback instead of posting a second brief.
      if (!controller.signal.aborted) console.error(`任务回报 #${report} 总结失败，使用原回报摘要`)
    }
    running.delete(report)
    if (closed) return
    completed.set(report, summary)
    try { publish() } catch { console.error('任务总结保存或推送失败，将重试') }
  }
  function pump() {
    if (closed) return
    for (const [report, summary] of completed) {
      store.complete(report, summary)
      completed.delete(report)
    }
    for (const [report, { controller }] of running) if (!store.active(report)) controller.abort()
    while (running.size < 2) {
      const job = store.claim([...running.values()].map(row => row.task))
      if (!job) return
      if (!review) {
        completed.set(job.report, undefined)
        store.complete(job.report)
        completed.delete(job.report)
        continue
      }
      const controller = new AbortController()
      running.set(job.report, { controller, task: job.input.taskId })
      void run(job.report, job.input, controller)
    }
  }
  return { pump, close() {
    closed = true
    for (const { controller } of running.values()) controller.abort()
  } }
}
