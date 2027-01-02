import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validAddress, validProjectName } from '../core/projects.js'
import { inspectLead } from '../adapters/lead-terminal.js'
import { readLeadHistory } from '../adapters/lead-history.js'

const reasons = new Map(Object.entries({
  invalid_input: '请指定一个项目或原任务，历史条数限 1 到 10。',
  forbidden: '缺少有效的前台请求、任务回执或对应读取授权。',
  unsupported_target: '只能核对本机已绑定的 Herdr Pi Lead。',
  binding_changed: '项目绑定、目录或代次已变化。',
  session_mismatch: '无法确认同一终端或 Pi 会话。',
  history_unavailable: '无法取得已授权的保存历史。', history_unsupported: '当前会话未提供历史文件。',
  unsafe_content: '无法安全隔离获准的文字。', offline: '未找到在线目标。',
  timeout: '读取超时。', output_limit: '读取超出预算。', invalid_response: '无法核对读取结果。',
}))
function refuse(code) { throw Error(code) }
function failure(code) {
  return { ok: false, code, reason: reasons.get(code), retryable: code === 'offline' || code === 'timeout' }
}

function validate(input) {
  const { project, taskId, source = 'status', limit } = input
  if (Object.keys(input).some(k => !['view', 'project', 'taskId', 'source', 'limit'].includes(k)) ||
      input.view !== 'lead' || (project === undefined) === (taskId === undefined) ||
      (project !== undefined && !validProjectName(project)) ||
      (taskId !== undefined && (typeof taskId !== 'string' || !/^[\w.:-]{1,128}$/.test(taskId))) ||
      !['status', 'transcript', 'auto', 'screen'].includes(source) ||
      (limit !== undefined && (!['auto', 'transcript'].includes(source) || !Number.isInteger(limit) || limit < 1 || limit > 10)))
    refuse('invalid_input')
  if (source === 'screen') refuse('forbidden')
  return source === 'auto' ? 'transcript' : source
}

function target(db, bindings, { project, taskId }) {
  let original
  if (taskId) {
    const row = db.prepare(`SELECT a.snapshot FROM dispatch_log d JOIN action_requests a ON a.id=d.action
      WHERE d.task=? AND d.action=d.task AND d.purpose='dispatch' AND d.stopped IS NULL AND a.status='done'`).get(taskId)
    if (!row) refuse('forbidden')
    original = JSON.parse(row.snapshot)
    if (original.kind !== 'send') refuse('forbidden')
    project = original.project
  }
  const current = db.prepare(`SELECT p.name AS project,p.machine,p.cwd,p.address,COALESCE(v.version,1) AS bindingVersion,
    s.created_ms AS createdMs FROM projects p LEFT JOIN binding_versions v USING(name)
    LEFT JOIN binding_sessions s USING(name) WHERE p.name=?`).get(project)
  if (!current || current.machine !== 'local' || !validAddress(current.address) || current.address.includes('/') ||
      !isAbsolute(current.cwd)) refuse('unsupported_target')
  const prior = bindings.find(b => b.name === project)
  if (prior?.address !== current.address || prior.version !== current.bindingVersion) refuse('binding_changed')
  if (!Number.isSafeInteger(current.createdMs) || current.createdMs <= 0) refuse('session_mismatch')
  if (original && (original.boundCreatedMs !== current.createdMs ||
      Object.keys(current).some(key => original[key] !== current[key]))) refuse('binding_changed')
  return { ...current, taskId: taskId ?? null, piSession: original?.piSession }
}

// This file is supplied by the local owner, never written by lookup, an event or a model.
// A grant covers exact immutable message bytes and disclosure to the shared model context.
function grant(dir, binding, model) {
  let fd
  try {
    const uid = process.getuid()
    fd = openSync(join(dir, 'lead-read.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 65536) return
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== bytes.length) return
    const grants = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(grants)) return
    const { piSession, ...scope } = binding
    if (binding.taskId && !piSession) return
    return grants.find(g => g && g.uid === uid && g.sharedHistory === true && isDeepStrictEqual(g.model, model) &&
      Object.entries(scope).every(([key, value]) => g[key] === value) &&
      typeof g.session === 'string' && /^[\w.-]{1,128}$/.test(g.session) && (!piSession || piSession === g.session) &&
      typeof g.expiresAt === 'string' && Date.parse(g.expiresAt) > Date.now() &&
      isAbsolute(g.root) && isAbsolute(g.file) && g.hashes && !Array.isArray(g.hashes) && typeof g.hashes === 'object' &&
      Object.keys(g.hashes).length > 0 && Object.keys(g.hashes).length <= 10 &&
      Object.entries(g.hashes).every(([k, v]) => /^[\w.-]{1,128}$/.test(k) && typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)))
  } catch { return undefined } finally { if (fd !== undefined) closeSync(fd) }
}

export function leadReader(dir, db, active, inspect = inspectLead, history = readLeadHistory) {
  const calls = new WeakMap()
  return async (input, turn, callId, model, cancellation) => {
    const deadline = AbortSignal.timeout(3000)
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline
    try {
      signal.throwIfAborted()
      let bindings
      try { bindings = active(turn) } catch { refuse('forbidden') }
      const seen = calls.get(bindings) ?? new Set()
      if (!callId || seen.has(callId) || seen.size >= 2) refuse('forbidden')
      seen.add(callId)
      calls.set(bindings, seen)
      const source = validate(input)
      const binding = target(db, bindings, input)
      const { project, address, cwd, createdMs, piSession } = binding
      const permission = source === 'transcript' && grant(dir, binding, model)
      if (source === 'transcript' && !permission) refuse('forbidden')
      function recheck() {
        signal.throwIfAborted()
        if (active(turn) !== bindings || !isDeepStrictEqual(binding, target(db, bindings, input))) refuse('binding_changed')
        if (permission && !isDeepStrictEqual(permission, grant(dir, binding, model))) refuse('forbidden')
      }
      async function sample() {
        const peer = await inspect(address, signal)
        recheck()
        if (peer.address !== address || peer.machine !== 'local' || peer.cwd !== cwd) refuse('binding_changed')
        if (peer.createdMs !== createdMs || !peer.session || (piSession && peer.session !== piSession) ||
            (permission && peer.session !== permission.session)) refuse('session_mismatch')
        if (permission && !peer.file) refuse('history_unsupported')
        if (permission && peer.file !== permission.file) refuse('session_mismatch')
        return peer
      }
      const first = await sample()
      let last, content
      async function beforeVerify() {
        last = await sample()
        if (last.session !== first.session || last.file !== first.file) refuse('session_mismatch')
      }
      if (permission) {
        content = await history({ file: first.file, root: permission.root, session: first.session,
          cwd, hashes: permission.hashes, ids: Object.keys(permission.hashes), limit: input.limit ?? 4, signal, beforeVerify })
      } else await beforeVerify()
      recheck()
      const result = { ok: true, evidenceOnly: true, project, target: address, state: 'live', status: last.status,
        source, observedAt: new Date().toISOString(), truncated: false, ...content }
      if (Buffer.byteLength(JSON.stringify(result)) > 8192) refuse('output_limit')
      return result
    } catch (error) {
      cancellation?.throwIfAborted()
      return failure(deadline.aborted ? 'timeout' : reasons.has(error.message) ? error.message : 'invalid_response')
    }
  }
}
