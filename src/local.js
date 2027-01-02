import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import { createClient } from './client.ts'
import { observeClient } from './reconnect.js'

// Keep the socket inside a directory that only this OS user can traverse.
export function endpoint(dir, { pinned, name = 'rpc', create = true } = {}) {
  if (name !== 'rpc' && name !== 'agents') throw Error('未知的 Host 通信端点')
  if (!process.getuid) throw Error('本机 Host 需要 Unix 域套接字和用户权限检查')
  const home = realpathSync(dir)
  if (pinned) {
    const { dev, ino } = lstatSync(home, { bigint: true })
    if (home !== dir || dev !== pinned.dev || ino !== pinned.ino) throw Error('Host 数据目录已改变')
  }
  let base = join(home, '.host')
  // Darwin's sockaddr_un has room for 103 bytes plus the terminator.
  if (Buffer.byteLength(join(base, name)) > 103) {
    const key = createHash('sha256').update(home).digest('hex').slice(0, 32)
    base = `/tmp/neruko-${process.getuid()}-${key}`
  }
  if (create) {
    try { mkdirSync(base, { mode: 0o700 }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const stat = lstatSync(base)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error('Host 通信目录必须由当前用户独占')
  return join(base, name)
}

// Agent frames have the same byte limit in both directions, including LF.
export function agentChannel(socket, receive) {
  const limit = 64 * 1024
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let parts = [], size = 0
  socket.on('error', () => socket.destroy())
  socket.on('data', chunk => {
    let start = 0
    while (start < chunk.length && !socket.destroyed) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? chunk.length : end)
      size += part.length
      if (size >= limit) return socket.destroy()
      parts.push(part)
      if (end < 0) return
      try {
        receive(JSON.parse(decoder.decode(Buffer.concat(parts, size))))
      } catch { return socket.destroy() }
      parts = []
      size = 0
      start = end + 1
    }
  })
  return frame => {
    const data = JSON.stringify(frame) + '\n'
    if (Buffer.byteLength(data) > limit) throw Error('单帧不能超过 64 KiB')
    if (!socket.writable || socket.writableLength > 16 * limit) throw Error('直连暂时不可写')
    socket.write(data)
  }
}

// Only request size is capped. A response may contain an entire inbox, so let
// the socket split it into chunks and limit outstanding writes per peer instead.
export function channel(socket, { server = false } = {}) {
  const limit = 16 * 1024 * 1024
  socket.setEncoding('utf8')
  socket.on('error', () => socket.destroy())
  return {
    listen(receive, end) {
      let parts = [], size = 0
      socket.once('close', () => end(Error('与 Host 的连接已断开，请重新连接并核对操作结果')))
      socket.on('data', chunk => {
        const lines = chunk.split('\n')
        for (const [index, line] of lines.entries()) {
          if (socket.destroyed) return
          size += Buffer.byteLength(line)
          if (server && size > limit) return socket.destroy()
          parts.push(line)
          if (index === lines.length - 1) break
          try {
            const frame = JSON.parse(parts.join(''))
            parts = []
            size = 0
            if (!Number.isSafeInteger(frame?.id) || frame.id < 1) return socket.destroy()
            receive(frame)
          } catch { return socket.destroy() }
        }
      })
    },
    send(frame) {
      if (socket.destroyed || socket.writableEnded) return
      if (socket.writableLength > limit) return socket.destroy()
      const data = JSON.stringify(frame) + '\n'
      if (!server && Buffer.byteLength(data) > limit) throw Error('单个请求不能超过 16 MiB')
      socket.write(data)
    },
    close() { socket.destroy() },
  }
}

export async function connect(dir, { signal, pinned, create } = {}) {
  signal?.throwIfAborted()
  const socket = createConnection(endpoint(dir, { pinned, create }))
  try {
    await once(socket, 'connect', { signal })
    signal?.throwIfAborted()
    return createClient(channel(socket))
  } catch (error) {
    socket.destroy()
    throw error
  }
}

// Pin before the first attach so recovery cannot follow a retargeted symlink.
export function localHost(dir, { create = true } = {}) {
  const home = realpathSync(dir)
  const pinned = lstatSync(home, { bigint: true })
  const dial = signal => connect(home, { signal, pinned, create })
  return {
    connect: dial,
    observe(onState, initial) {
      return observeClient(signal => {
        if (!initial) return dial(signal)
        const client = initial
        initial = undefined
        return client
      }, onState)
    },
  }
}

export function observe(dir, onState) {
  return localHost(dir).observe(onState)
}
