import { stripVTControlCharacters } from 'node:util'

function decision(rows, report, now) {
  if (!Array.isArray(rows)) return
  const matches = rows.filter(row => row?.report === report)
  const row = matches[0]
  if (matches.length !== 1 || Object.keys(row).length !== 3 || typeof row.summary !== 'string' ||
      !['record', 'notify', 'check'].includes(row.next)) return
  const summary = stripVTControlCharacters(row.summary).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
  if (!summary || summary.length > 600) return
  return { next: row.next, summary, ...(row.next === 'check' && { due: now + 30 * 60_000 }) }
}

async function bounded(run, shutdown) {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(15_000)])
  signal.throwIfAborted()
  const stop = Promise.withResolvers()
  const expire = () => stop.reject(signal.reason)
  signal.addEventListener('abort', expire, { once: true })
  try { return await Promise.race([run(signal), stop.promise]) }
  finally { signal.removeEventListener('abort', expire) }
}

// At most eight groups in four waves. Each call sees a single source only.
// Existing pending decisions and task reviews already have durable destinations.
export function inboxWorker(box, assess, { now = Date.now, publish = () => {}, foreground = () => false } = {}) {
  const { queue, ledger } = box
  const shutdown = new AbortController()
  let timer, running, quietUntil = 0, lastBatch = 0
  function save(job, result) {
    if (!result) return queue.fail(job, 'invalid_result', now())
    try { return queue.complete(job, result, ledger.arrange, now()) }
    catch { return queue.fail(job, 'persist_failed', now()) }
  }
  async function batch() {
    const groups = new Map()
    const jobs = queue.claim(now())
    for (const job of jobs) {
      const prior = ledger.disposition(job.report)
      if (prior.task || prior.notification || prior.kind === 'ask') {
        save(job, { next: 'linked', ...prior })
      } else if (Buffer.byteLength(job.body) > 32768) {
        save(job, { next: 'notify', summary: `内容超过自动处理预算，请用 neruko delivery ${job.report} 核对原件。` })
      } else {
        // Retry malformed responses individually so one bad item cannot poison a sibling.
        const key = job.attempts > 1 ? job.report : job.source
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(job)
      }
    }
    const pending = [...groups.values()]
    async function consume() {
      while (pending.length) {
        const group = pending.shift()
        const items = group.map(({ report, source, mechanism, body }) => ({ report, source, mechanism, body }))
        let rows
        try { rows = await bounded(signal => assess(items, signal), shutdown.signal) }
        catch (error) {
          for (const job of group) {
            if (error?.code === 'invalid_result') queue.fail(job, error, now())
            else queue.defer(job, now())
          }
          continue
        }
        for (const job of group) save(job, decision(rows, job.report, now()))
      }
    }
    await Promise.allSettled([consume(), consume()])
    if (jobs.length && !shutdown.signal.aborted) publish()
    return jobs.length
  }
  function drain() {
    if (shutdown.signal.aborted) return Promise.resolve(0)
    running ??= batch().finally(() => { running = undefined })
    return running
  }
  function wake() {
    if (timer || running || shutdown.signal.aborted) return
    timer = setTimeout(async () => {
      timer = undefined
      try {
        if (foreground() && now() - lastBatch < 5000) return
        lastBatch = now()
        quietUntil = lastBatch + 250
        if (await drain()) wake()
      } catch { console.error('收件箱处理暂停，将按租约恢复') }
    }, Math.max(100, quietUntil - now()))
  }
  return { wake, drain, async close() {
    clearTimeout(timer)
    shutdown.abort()
    await running?.catch(() => {})
  } }
}
