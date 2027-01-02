import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { channel, endpoint } from '../local.js'
import { openAgentLink } from './agent-link.js'
import { runtime } from './runtime.js'

const publicErrors = new Set(['inbox_busy', 'queued_after_failure', 'invalid_input', 'not_pending', 'forbidden', 'operation_failed', 'agent_unavailable', 'outcome_unknown'])
function safeError(error) {
  return publicErrors.has(error?.code)
    ? { code: error.code, message: error.message }
    : { code: 'operation_failed', message: '操作未完成，请检查 Host 和模型状态' }
}

function servePeer(socket, host, lifecycle) {
  const transport = channel(socket, { server: true })
  const controller = new AbortController()
  socket.once('finish', () => controller.abort())
  const subscriptions = new Map()
  function release(id) {
    const subscription = subscriptions.get(id)
    subscriptions.delete(id)
    if (subscription?.stop) Promise.resolve(subscription.stop()).catch(() => {})
  }
  async function handle({ id, method, params }) {
    if (method === 'unwatch') return release(id)
    if (!params || typeof params !== 'object' || Array.isArray(params) || subscriptions.has(id))
      return transport.close()
    if (method === 'watchConversation' || method === 'watchInbox' || method === 'watchActions' || method === 'watchNotifications' || method === 'watchTaskBriefs') {
      const sub = {}
      subscriptions.set(id, sub)
      const active = () => subscriptions.get(id) === sub
      sub.stop = await host.watch(method,
        value => { if (active()) transport.send({ id, value }) },
        error => {
          if (!active()) return
          release(id)
          transport.send({ id, error: safeError(error) })
        })
      if (!active()) await sub.stop()
      return
    }
    if (method === 'shutdown') {
      if (host.planBusy()) throw Object.assign(Error('日记计划正在执行，请等待回执再停止 Host'), { code: 'operation_failed' })
      transport.send({ id, value: { stopping: true } })
      lifecycle.shutdown()
      return
    }
    const value = method === 'attach' ? lifecycle.attach() : await host.call(method, params, controller.signal)
    // Queue the receipt before a potentially large replacement inbox view.
    transport.send({ id, value })
    host.afterReply(method)
  }
  transport.listen(frame => {
    if (lifecycle.closing) return
    const job = handle(frame).catch(error => {
      release(frame.id)
      transport.send({ id: frame.id, error: safeError(error) })
    })
    lifecycle.track(job)
  }, () => {
    controller.abort()
    for (const id of subscriptions.keys()) release(id)
    lifecycle.leave(socket)
  })
}

// The SQLite write transaction also excludes older CLI writers. Only its owner
// may remove a stale socket left by a crash.
export async function runHost(dir, { temporary = false, ready, preview } = {}) {
  // Pin all lazy opens (agent and project workers included) to the locked home.
  dir = realpathSync(dir)
  const path = endpoint(dir)
  const lock = new DatabaseSync(join(dir, 'writer.sqlite'), { timeout: 0 })
  const peers = new Set(), jobs = new Set()
  const done = Promise.withResolvers()
  let host, link, idle, closing = false
  const lifecycle = {
    get closing() { return closing },
    attach() {
      if (temporary) host.start(true)
      temporary = false
      return { pid: process.pid }
    },
    track(job) {
      jobs.add(job)
      job.finally(() => { jobs.delete(job); checkIdle() })
    },
    leave(socket) { peers.delete(socket); checkIdle() },
    shutdown,
  }
  const server = createServer(socket => {
    if (closing) return socket.destroy()
    clearTimeout(idle)
    peers.add(socket)
    servePeer(socket, host, lifecycle)
  })
  function checkIdle() {
    if (temporary && !peers.size && !jobs.size && !closing) {
      if (host.scheduled()) {
        host.start(false)
        temporary = false
        return
      }
      clearTimeout(idle)
      idle = setTimeout(host.planBusy() ? checkIdle : shutdown, 100)
    }
  }
  function shutdown() {
    if (closing) return
    closing = true
    host?.stopPlans()
    clearTimeout(idle)
    server.close()
    for (const peer of peers) {
      // Flush the stop receipt, but never wait indefinitely on a paused reader.
      const deadline = setTimeout(() => peer.destroy(), 250)
      peer.once('close', () => clearTimeout(deadline))
      peer.end(() => peer.destroy())
    }
    done.resolve()
  }
  try {
    try { lock.exec('BEGIN IMMEDIATE') } catch (error) {
      if (error.errcode === 5) throw Object.assign(Error('此数据目录已有对话写入者'), { code: 'busy' })
      throw error
    }
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path)
    if (!preview) link = await openAgentLink(dir, { report(event) {
      // ack and report can share a socket read. Let the send promise persist
      // the receipt before resolving the event's original task.
      return new Promise((resolve, reject) => setImmediate(() => {
        try { resolve(host.agentReport(event)) } catch (error) { reject(error) }
      }))
    } })
    host = runtime(dir, { preview, link })
    if (!temporary) host.start(true)
    server.listen(path)
    await once(server, 'listening')
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    if (temporary) idle = setTimeout(shutdown, 5000)
    ready?.()
    await done.promise
  } finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    if (server.listening) shutdown()
    try {
      await Promise.allSettled(jobs)
      try { await link?.close() } finally { await host?.close() }
    } finally { lock.close() }
  }
}
