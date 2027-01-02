import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute } from 'node:path'
import { ProjectError, validProjectName } from '../core/projects.js'
import { agentChannel, endpoint } from '../local.js'

const text = value => typeof value === 'string' && value.trim() && !value.includes('\0')

function remember(map, id, value) {
  map.set(id, value)
  if (map.size > 1024) map.delete(map.keys().next().value)
}

async function commitReport(report, event) {
  try {
    const reportId = await report(event)
    if (Number.isSafeInteger(reportId) && reportId > 0) return { status: 'accepted', reportId }
  } catch (error) {
    if (error?.code === 'inbox_busy') return { status: 'retry' }
    if (error?.code === 'invalid_input' || error?.code === 'forbidden') return { status: 'rejected' }
  }
  return { status: 'unknown' }
}

// The Host holds the writer lock for this directory until close() completes.
export async function openAgentLink(dir, { report, timeoutMs = 5000 }) {
  const path = endpoint(dir, { name: 'agents' })
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path)
  const sockets = new Set(), peers = new Map()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.setTimeout(5000, () => socket.destroy())
    const pending = new Map(), accepted = new Map(), receipts = new Map()
    let identity, reportAck
    socket.once('close', () => {
      sockets.delete(socket)
      if (identity) peers.delete(identity.address)
      for (const request of pending.values()) request.unknown()
    })
    const write = agentChannel(socket, frame => {
      const { type, id, message } = frame
      if (!identity) {
        const { project, sessionId, cwd } = frame
        if (type !== 'hello' || !validProjectName(project) || !text(sessionId) || !text(cwd) || !isAbsolute(cwd))
          return socket.destroy()
        for (const peer of peers.values()) {
          if (peer.identity.sessionId === sessionId) return socket.destroy()
        }
        socket.setTimeout(0)
        const address = `direct:${randomUUID()}`
        identity = { address, machine: 'local', cwd, project, sessionId, status: 'online' }
        reportAck = frame.reportAck === true
        write(reportAck ? { type: 'ready', address, reportAck } : { type: 'ready', address })
        peers.set(address, { identity, send })
        return
      }
      if (type === 'ack') {
        const request = pending.get(id)
        if (!request) return
        remember(accepted, id, {})
        request.ack()
      } else if (type === 'report') {
        const { address, project, cwd } = identity
        const event = { address, project, cwd, id, message }
        if (!reportAck) {
          if (text(message) && accepted.delete(id)) {
            Promise.resolve(report(event)).catch(() => console.error('直连回报未收录，请核对任务编号和项目绑定'))
          }
          return
        }
        receiveReport(event).then(result => write({ type: 'report_ack', id, ...result }))
          .catch(() => socket.destroy())
      } else socket.destroy()
    })

    async function receiveReport(event) {
      const { id, message } = event
      const entry = accepted.get(id) ?? receipts.get(id)
      if (!entry || !text(message)) return { status: 'rejected' }
      // Bind retries to the exact payload without caching private report text.
      const digest = createHash('sha256').update(message, 'utf16le').digest('hex')
      if (entry.digest && entry.digest !== digest) return { status: 'rejected' }
      if (entry.result) return entry.result
      entry.digest = digest
      entry.result = commitReport(report, event)
      const result = await entry.result
      if (result.status === 'retry') delete entry.result
      else {
        accepted.delete(id)
        remember(receipts, id, { digest, result })
      }
      return result
    }

    function send(message) {
      const id = randomUUID(), address = identity.address
      try { write({ type: 'message', id, message }) }
      catch (error) { throw new ProjectError(error.message) }
      return new Promise((resolve, reject) => {
        function finish(error) {
          clearTimeout(timer)
          pending.delete(id)
          if (error) reject(error)
          else resolve({ address, sent: true, id })
        }
        const unknown = () => finish(Object.assign(new ProjectError('直连投递结果未知，请先核对再发送'),
          { code: 'outcome_unknown', address, id }))
        const timer = setTimeout(unknown, timeoutMs)
        pending.set(id, { ack: () => finish(), unknown })
      })
    }
  })
  server.listen(path)
  await once(server, 'listening')
  let closing
  function close() {
    if (!closing) {
      const closed = [once(server, 'close')]
      server.close()
      for (const socket of sockets) {
        closed.push(new Promise(resolve => socket.once('close', resolve)))
        socket.destroy()
      }
      closing = Promise.all(closed).then(() => {})
    }
    return closing
  }
  return {
    list: () => Array.from(peers.values(), peer => ({ ...peer.identity })),
    async send(address, message) {
      if (!text(message)) throw new ProjectError('请输入非空消息')
      const peer = peers.get(address)
      if (!peer) throw new ProjectError('直连会话已离线，请重新绑定')
      return peer.send(message)
    },
    close,
  }
}
