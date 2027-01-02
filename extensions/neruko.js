// Load explicitly with pi -e /path/to/neruko/extensions/neruko.js.
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'
import { validProjectName } from '../src/core/projects.js'
import { eventProperties, parseTaskEvent } from '../src/core/task-event.ts'
import { agentChannel, endpoint } from '../src/local.js'

const text = value => typeof value === 'string' && value.trim() && !value.includes('\0')

function remember(ids, id) {
  ids.set(id, {})
  if (ids.size > 1024) ids.delete(ids.keys().next().value)
}

function start(pi, ctx, project, directory) {
  const hello = { type: 'hello', project, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), reportAck: true }
  if (!isAbsolute(hello.cwd) || !text(hello.sessionId))
    throw Error('Pi 工作目录或会话编号无效')

  const pending = new Map(), seen = new Map(), waiting = new Map()
  let home, pinned, socket, send, timer, reportAck, stopped = false, delay = 250
  function disconnect() {
    pending.clear()
    for (const finish of waiting.values()) finish({})
  }
  function waitForReceipt(id) {
    return new Promise((resolve, reject) => {
      function finish({ status, reportId }) {
        clearTimeout(timeout)
        waiting.delete(id)
        if (status === 'retry') return reject(Object.assign(Error('收件箱已满，可稍后用同一编号和原文重试'), { code: 'inbox_busy' }))
        pending.delete(id)
        if (status === 'accepted' && Number.isSafeInteger(reportId) && reportId > 0) return resolve(reportId)
        if (status === 'rejected') return reject(Error('回报被拒绝，请核对原请求和项目绑定'))
        reject(Object.assign(Error('回报收录结果未知，请先核对，勿重复发送'), { code: 'outcome_unknown' }))
      }
      const timeout = setTimeout(() => finish({}), 5000)
      waiting.set(id, finish)
    })
  }
  function retry() {
    if (stopped) return
    timer = setTimeout(connect, delay).unref()
    delay = Math.min(5000, delay * 2)
  }
  function connect() {
    try {
      home ??= realpathSync(directory)
      pinned ??= lstatSync(home, { bigint: true })
      socket = createConnection(endpoint(home, { name: 'agents', pinned })).unref()
    } catch (error) {
      if (error.code === 'ENOENT' && !pinned) return retry()
      if (ctx.hasUI) ctx.ui.notify('Neruko 直连已停止，请核对数据目录及通信目录权限', 'error')
      return
    }
    socket.once('close', () => {
      disconnect()
      retry()
    })
    socket.setTimeout(5000, () => socket.destroy())
    socket.once('connect', () => {
      try { send(hello) } catch { socket.destroy() }
    })
    let ready = false
    send = agentChannel(socket, frame => {
      const { type, address, id, message } = frame
      if (!ready) {
        if (type !== 'ready' || typeof address !== 'string' || !address.startsWith('direct:')) return socket.destroy()
        socket.setTimeout(0)
        delay = 250
        reportAck = frame.reportAck === true
        ready = true
        return
      }
      if (reportAck && type === 'report_ack') return waiting.get(id)?.(frame)
      if (type !== 'message' || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) ||
          !text(message) || seen.has(id) || pending.has(id)) return socket.destroy()
      // A custom follow-up never dispatches slash commands or pretends to be human input.
      pi.sendMessage({
        customType: 'neruko', display: true,
        content: `Neruko 转达的项目请求，编号 ${id}。仅在已有授权内处理。完成或受阻时调用 neruko_report，用此编号回报本次结果，不附带无关对话。\n\n${message}`,
      }, { triggerTurn: true, deliverAs: 'followUp' })
      remember(seen, id)
      send({ type: 'ack', id })
      remember(pending, id)
    })
  }
  connect()
  return {
    report(id, message, event) {
      const entry = pending.get(id)
      if (!entry || waiting.has(id)) throw Error('该请求不存在、正在回报、已回报或连接已失效')
      if (event !== undefined) {
        if (message !== undefined || !event || typeof event !== 'object' || Array.isArray(event) || Object.hasOwn(event, 'taskId'))
          throw Error('请只提供 message 或 event，任务编号由连接填入')
        message = JSON.stringify({ taskId: id, ...event })
        if (!parseTaskEvent(message)) throw Error('请核对任务事件字段、长度及待决选项')
      }
      if (!text(message)) throw Error('回报内容不能为空或包含空字符')
      const digest = createHash('sha256').update(message, 'utf16le').digest('hex')
      if (entry.digest && entry.digest !== digest) throw Error('重试须沿用原文')
      send({ type: 'report', id, message })
      if (!reportAck) return void pending.delete(id)
      entry.digest = digest
      return waitForReceipt(id)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      disconnect()
      socket?.destroy()
    },
  }
}

export default function neruko(pi) {
  const { NERUKO_AGENT_PROJECT: project, NERUKO_HOME: home } = process.env
  if (!validProjectName(project) || !home || !isAbsolute(home)) return
  let link
  pi.on('session_start', (_, ctx) => {
    link?.stop()
    link = start(pi, ctx, project, home)
  })
  pi.on('session_shutdown', () => {
    link?.stop()
    link = undefined
  })
  // Pi runs may include unrelated prompts. Never forward assistant messages automatically.
  pi.registerTool({
    name: 'neruko_report', label: '回报 Neruko', exposure: 'model-only',
    description: '用 Neruko 请求中的编号回报该项目请求的最终结果。每个编号限一次，勿发送私人对话。提供文本 message 或结构化 event 之一，只有 ask 可附选项。',
    parameters: {
      type: 'object', properties: {
        id: { type: 'string' }, message: { type: 'string' },
        event: {
          type: 'object', properties: eventProperties,
          required: ['eventId', 'kind', 'result'], additionalProperties: false,
        },
      },
      required: ['id'], additionalProperties: false,
    },
    async execute(_, { id, message, event }, signal) {
      signal?.throwIfAborted()
      if (!link) throw Error('Neruko 未连接')
      const reportId = await link.report(id, message, event)
      if (reportId) return { content: [{ type: 'text', text: `回报已收录，编号 ${reportId}。` }], details: { id, reportId } }
      return { content: [{ type: 'text', text: '回报已写入本机连接，尚未确认收录。' }], details: { id } }
    },
  })
}
