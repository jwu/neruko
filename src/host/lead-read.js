import { constants, closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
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

function directoryIdentity(dir) {
  try {
    const stat = statSync(dir, { bigint: true })
    if (stat.isDirectory() && stat.uid === BigInt(process.getuid())) return [stat.dev, stat.ino]
  } catch { /* An unverifiable directory cannot authorize history. */ }
}

// Only absence within the original data directory opts into the default.
function checkHistory(dir, identity, { project, taskId, piSession }) {
  if (!identity || !isDeepStrictEqual(identity, directoryIdentity(dir))) refuse('forbidden')
  if (taskId && !piSession) refuse('forbidden')
  if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW) refuse('forbidden')
  let fd
  try {
    fd = openSync(join(dir, 'lead-read.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 65536)
      refuse('forbidden')
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== bytes.length) refuse('forbidden')
    const raw = bytes.toString('utf8')
    const policy = JSON.parse(raw)
    // Legacy positive grants cannot extend the current session's scope.
    if (Array.isArray(policy) && policy.every(g => g?.sharedHistory === true && g.hashes &&
        !Object.hasOwn(g, 'deny') && validProjectName(g.project))) return
    // A deny list has one key and project names cannot contain colons. Count
    // separators before accepting JSON.parse's last-write-wins representation.
    if (!Array.isArray(policy?.deny) || Object.keys(policy).length !== 1 || raw.split(':').length !== 2 ||
        !policy.deny.every(validProjectName) || policy.deny.includes(project)) refuse('forbidden')
  } catch (error) {
    if (fd !== undefined || error.code !== 'ENOENT') refuse('forbidden')
  } finally { if (fd !== undefined) closeSync(fd) }
}

// Mirror Pi's default session directory encoding. A terminal label is not a file capability.
function sessionRoot({ file, session, cwd }) {
  if (!file) refuse('history_unsupported')
  const directory = '--' + resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--'
  const root = join(homedir(), '.pi', 'agent', 'sessions', directory)
  if (dirname(file) !== root || !/^[\w.-]{1,128}$/.test(session) ||
      !basename(file).endsWith('_' + session + '.jsonl')) refuse('session_mismatch')
  return root
}

export function leadReader(dir, db, active, inspect = inspectLead, history = readLeadHistory) {
  const identity = directoryIdentity(dir)
  const calls = new WeakMap()
  return async (input, turn, callId, cancellation) => {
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
      const transcript = source === 'transcript'
      if (transcript) checkHistory(dir, identity, binding)
      function recheck() {
        signal.throwIfAborted()
        if (active(turn) !== bindings || !isDeepStrictEqual(binding, target(db, bindings, input))) refuse('binding_changed')
        if (transcript) checkHistory(dir, identity, binding)
      }
      async function sample() {
        const peer = await inspect(address, signal)
        recheck()
        if (peer.address !== address || peer.machine !== 'local' || peer.cwd !== cwd) refuse('binding_changed')
        if (peer.createdMs !== createdMs || !peer.session || (piSession && peer.session !== piSession))
          refuse('session_mismatch')
        return peer
      }
      const first = await sample()
      let last, content
      async function beforeVerify() {
        last = await sample()
        if (last.session !== first.session || last.file !== first.file) refuse('session_mismatch')
      }
      if (transcript) {
        content = await history({ file: first.file, root: sessionRoot(first), session: first.session,
          cwd, limit: input.limit ?? 4, signal, beforeVerify })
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
