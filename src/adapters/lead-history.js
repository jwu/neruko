import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { isAbsolute, normalize, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const maxBytes = 256 * 1024
const maxLines = 400
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
class HistoryError extends Error {}

async function inspect(file, root, signal) {
  // Check each directory even when the last component is missing or a dangling link.
  for (let end = root.length; end !== -1; end = file.indexOf(sep, end + 1)) {
    signal?.throwIfAborted()
    if (!(await fs.lstat(file.slice(0, end))).isDirectory()) throw new HistoryError('forbidden')
  }
  const stat = await fs.lstat(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || await fs.realpath(file) !== file) throw new HistoryError('forbidden')
  return stat
}

function verify(before, after) {
  if (['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs', 'nlink'].some(key => before[key] !== after[key])) {
    throw new HistoryError('session_mismatch')
  }
}

async function readAt(handle, position, length, signal) {
  const bytes = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(bytes, offset, length - offset, position + offset)
    if (!bytesRead) throw new HistoryError('session_mismatch')
    offset += bytesRead
  }
  return bytes
}

function parse(line) {
  try { return JSON.parse(line) } catch { return null }
}

// The header counts against the byte budget. Never parse a leading fragment as a record.
async function readWindow(handle, size, { session, cwd, signal }) {
  const head = await readAt(handle, 0, Math.min(size, 8192), signal)
  const end = head.indexOf(10)
  if (end < 0 && head.length < size) throw new HistoryError('output_limit')
  const first = head.subarray(0, end < 0 ? head.length : end)
  const header = isUtf8(first) && parse(first.toString('utf8'))
  if (header?.type !== 'session' || header.id !== session || header.cwd !== cwd) throw new HistoryError('session_mismatch')
  if (end < 0) return { rows: [], truncated: false }
  const offset = Math.max(head.length, size - maxBytes + head.length)
  const rest = await readAt(handle, offset, size - offset, signal)
  const clipped = offset > head.length
  const body = clipped ? rest : Buffer.concat([head.subarray(end + 1), rest])
  const start = clipped ? body.indexOf(10) + 1 : 0
  if (clipped && !start) return { rows: [], truncated: true }
  let cursor = body.length - 1
  if (body[cursor] === 10) cursor--
  const rows = []
  while (cursor >= start && rows.length < maxLines) {
    const prev = body.lastIndexOf(10, cursor)
    const line = body.subarray(prev + 1, body[cursor] === 13 ? cursor : cursor + 1)
    if (!isUtf8(line)) {
      if (!rows.length) return { rows: [], truncated: true }
      throw new HistoryError('unsafe_content')
    }
    rows.push(line)
    cursor = prev - 1
  }
  return { rows, truncated: clipped || cursor >= start }
}

// Withhold the entire message, including wrapped values and neighbouring blocks.
const sensitive = /[/\\]|token|secret|password|passwd|credential|(?:api|access|private|signing)[_-]?key|authorization|bearer|cookie|密码|密钥|秘钥|私钥|凭据|令牌|口令|验证码|动态码|otp[:：=\d]/iu
const credential = /(?:\bsk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+|\b(?:pwd|auth|key)\s*[:=]/iu

function extract(row, result) {
  const msg = row.message
  if (row.type !== 'message' || !['user', 'assistant'].includes(msg?.role) || msg.customType || row.customType ||
      ['error', 'aborted'].includes(msg.stopReason)) return
  const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
    ? msg.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
  const clean = stripVTControlCharacters(content).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, char => char === '\n' ? char : '').trim()
  if (clean !== content) result.redacted = true
  const compact = clean.normalize('NFKC').replace(/\s/gu, '')
  if (!clean || /<hc\b|\[hc-task:|hc-message/iu.test(clean) || /<hcfrom=/iu.test(compact)) return
  let text = clean
  if (sensitive.test(compact) || credential.test(clean) || credential.test(compact)) {
    result.redacted = true
    text = '[已隐藏]'
  }
  const message = { role: msg.role, text }
  if (typeof row.timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(row.timestamp)) message.timestamp = row.timestamp
  const chars = Array.from(text)
  if (chars.length > 1000) {
    message.text = chars.slice(0, 1000).join('')
    message.truncated = result.truncated = true
  }
  return message
}

function branch({ rows, truncated }, { ids, hashes, limit = 4 }) {
  const result = { messages: [], redacted: false, truncated }
  const approved = new Set(ids)
  const entries = new Map()
  for (const line of rows) {
    const row = parse(line.toString('utf8'))
    if (approved.has(row?.id) && createHash('sha256').update(line).digest('hex') !== hashes?.[row.id]) {
      throw new HistoryError('unsafe_content')
    }
    if (row?.type === 'session') throw new HistoryError('session_mismatch')
    if (typeof row?.id !== 'string' || !row.id.trim() || typeof row.type !== 'string' ||
        !(row.parentId === null || typeof row.parentId === 'string' && row.parentId.trim())) {
      result.truncated = true
      if (!entries.size) return result
      continue
    }
    if (entries.has(row.id)) throw new HistoryError('unsafe_content')
    entries.set(row.id, row)
  }
  let id = entries.keys().next().value
  let full = false
  const seen = new Set()
  while (id) {
    if (seen.has(id)) throw new HistoryError('unsafe_content')
    seen.add(id)
    const row = entries.get(id)
    if (!row) {
      result.truncated = true
      break
    }
    if (!full && approved.has(id)) {
      const message = extract(row, result)
      if (message) {
        result.messages.unshift(message)
        if (result.messages.length > limit || Buffer.byteLength(JSON.stringify(result)) > 7168) {
          result.messages.shift()
          full = true
          result.truncated = true
        }
      }
    }
    id = row.parentId
  }
  return result
}

export async function readLeadHistory(options) {
  const { file, root, signal, limit = 4 } = options
  signal?.throwIfAborted()
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new HistoryError('invalid_input')
  if (!O_NOFOLLOW || typeof file !== 'string' || typeof root !== 'string' || !isAbsolute(root) || normalize(file) !== file ||
      !file.startsWith(root + sep) || !file.endsWith('.jsonl')) throw new HistoryError('forbidden')
  let before, callbackError
  try {
    before = await inspect(file, root, signal)
    signal?.throwIfAborted()
    const handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    try {
      verify(before, await handle.stat({ bigint: true }))
      const window = await readWindow(handle, Number(before.size), options)
      signal?.throwIfAborted()
      const result = branch(window, options)
      try { await options.beforeVerify?.() } catch (error) {
        callbackError = error
        throw error
      }
      signal?.throwIfAborted()
      verify(before, await handle.stat({ bigint: true }))
      verify(before, await inspect(file, root, signal))
      return result
    } finally {
      await handle.close()
      signal?.throwIfAborted()
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error === callbackError || error instanceof HistoryError) throw error
    if (before && ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw new HistoryError('session_mismatch')
    if (error.code === 'ENOENT') throw new HistoryError('history_unavailable')
    if (['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw new HistoryError('forbidden')
    throw new HistoryError('invalid_response')
  }
}
