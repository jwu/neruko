import { isAbsolute } from 'node:path'
import { Worker } from 'node:worker_threads'
import { agentAddress, agentRoutes } from './agent-routes.js'
import { ProjectError, validProjectName, validAddress } from '../core/projects.js'
import { root } from '../paths.js'

class OperationError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
const invalid = message => new OperationError('invalid_input', message)
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0')
const fields = {
  project: validProjectName, machine: validProjectName, address: agentAddress,
  cwd: value => text(value) && isAbsolute(value),
  time: value => value === '23:50', command: value => value === '/daily-note',
  argument: value => typeof value === 'string',
  runId: value => text(value) && value.length <= 64,
  confirmDate: value => text(value) && /^\d{4}-\d{2}-\d{2}$/.test(value),
  confirmUpdate: value => value === true,
  confirmPath: value => text(value) && isAbsolute(value),
  event: value => text(value) && value.length <= 256,
  lead: text, body: text, terminal: validAddress, text,
  kind: value => ['info', 'ask'].includes(value),
  id: value => Number.isSafeInteger(value) && value > 0,
  topic: value => text(value) && /^[a-z][a-z0-9._-]{0,79}$/.test(value),
  iso: value => text(value) && Number.isFinite(Date.parse(value)),
  periodMs: value => Number.isSafeInteger(value) && value >= 1000,
}

const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
function checkMessage(value) {
  if (!text(value) || Buffer.byteLength(value) > 8192 || unsafe.test(value.replaceAll('\n', '')))
    throw invalid('消息必须非空且不超过 8192 字节，除换行外不能包含控制字符')
}
function checkSnapshot(snapshot) {
  const { kind, project, address, previous, createdMs } = snapshot ?? {}
  const location = row => validProjectName(row.machine) && fields.cwd(row.cwd) && !unsafe.test(row.cwd)
  if (!['adopt', 'send'].includes(kind) || !validProjectName(project) || !agentAddress(address) ||
      !location(snapshot) || (previous !== null && (previous?.name !== project || !location(previous) ||
        (previous.address !== null && !agentAddress(previous.address)))) ||
      (address.startsWith('direct:') ? createdMs !== undefined : !Number.isSafeInteger(createdMs) || createdMs <= 0))
    throw invalid('待确认操作或会话位置无效，请重新核对')
  if (kind === 'send') checkMessage(snapshot.text)
  return snapshot
}

// Keep blocking hc calls and their binding checks on the same worker connection.
function external(dir, method, params) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./project-worker.js', import.meta.url), {
      workerData: { dir, method, ...params },
    })
    const failed = () => reject(new OperationError('operation_failed', 'Herdr 操作失败，请核对会话状态'))
    const lost = () => method === 'confirm' && params.snapshot.kind === 'send'
      ? reject(new OperationError('outcome_unknown', 'Herdr 投递结果未知，请先核对再发送')) : failed()
    let response
    worker.once('message', value => { response = value })
    worker.once('error', lost)
    worker.once('exit', code => {
      if (code || !response) return lost()
      if ('result' in response) resolve(response.result)
      else if (response.code === 'outcome_unknown') reject(new OperationError(response.code, response.problem))
      else if (response.problem) reject(invalid(response.problem))
      else failed()
    })
  })
}

// The socket layer authenticates the local user. No caller-supplied permissions.
export function operations(dir, box, { preview = false, link, daily } = {}) {
  const routes = agentRoutes(box.registry, link, (method, params) => external(dir, method, params))
  const starts = new Map()
  async function start(params) {
    const { project } = params
    const previous = starts.get(project) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => routes.contact('start', params))
    starts.set(project, current)
    try { return await current } finally {
      if (starts.get(project) === current) starts.delete(project)
    }
  }
  async function send(input, deliver) {
    const cursor = box.notifications.watermark()
    const bindingVersion = input.bindingVersion ?? box.events.binding(input.project)
    const result = await deliver()
    if (result?.sent) {
      try { box.notifications.track({ ...input, bindingVersion }, result, cursor) }
      catch { console.error('消息已发出，任务跟踪保存失败') }
    }
    return result
  }
  const handlers = new Map(Object.entries({
    self: [[], () => {
      const cwd = process.env.NERUKO_DEV_ROOT || root
      if (!isAbsolute(cwd)) throw invalid('NERUKO_DEV_ROOT 必须是绝对路径')
      return box.registry.self(cwd)
    }],
    projects: [[], box.registry.list],
    discover: [['address'], routes.discover],
    register: [['project', 'machine', 'cwd'], p => box.registry.register(p.project, p.machine, p.cwd)],
    adopt: [['project', 'address'], routes.adopt],
    start: [['project'], start],
    send: [['project', 'text'], p => send(p, () => routes.contact('send', p))],
    recordProject: [['project', 'machine', 'cwd'], p => box.plans.apply(box.plans.prepare({ kind: 'register', ...p }))],
    runs: [[], () => box.plans.runs()],
    runResult: [['runId'], ({ runId }) => box.plans.inspectRun(runId)],
    runCheck: [['project', 'command', 'argument'], params => {
      const check = box.plans.checkRun(params)
      return { ...check, eligible: check.eligible && !!daily && !daily.busy() }
    }],
    runNow: [['project', 'command', 'argument', 'confirmPath', 'confirmDate', 'confirmUpdate'],
      ({ confirmPath, confirmDate, confirmUpdate, ...params }) => {
        const saved = box.plans.prepare({ kind: 'runNow', ...params })
        if (saved.cwd !== confirmPath || saved.day !== confirmDate) throw invalid('请核对真实路径和完整目标日期')
        if (!daily) throw invalid('调度器未加载')
        return daily.submit(saved)
      }],
    enableDaily: [['project', 'time', 'command', 'confirmPath'], ({ confirmPath, ...params }) => {
      const saved = box.plans.prepare({ kind: 'enableDaily', ...params })
      if (saved.cwd !== confirmPath) throw invalid('请明确确认登记的本机绝对路径')
      return box.plans.apply(saved)
    }],
    disableDaily: [['id'], p => box.plans.apply(box.plans.prepare({ kind: 'disableDaily', project: 'work', ...p }))],
    subscriptions: [[], box.subscriptions],
    subscribe: [['project', 'topic', 'kind'], p => box.subscribe(p.project, p.topic, p.kind)],
    unsubscribe: [['project', 'topic'], p => box.unsubscribe(p.project, p.topic)],
    emit: [['project', 'topic', 'id', 'body'], p => box.emit(p)],
    timers: [[], box.timers],
    cancel: [['id'], p => box.cancel(p.id)],
    tick: [[], () => box.tick()],
    at: [['project', 'iso', 'body'], p => box.schedule(p.project, Date.parse(p.iso), 0, p.body)],
    every: [['project', 'periodMs', 'body'], p => {
      const due = Date.now() + p.periodMs
      if (!Number.isFinite(new Date(due).getTime())) throw invalid('提醒时间超出范围')
      return box.schedule(p.project, due, p.periodMs, p.body)
    }],
    queue: [[], box.metrics],
    delivery: [['id'], p => box.ledger.details(p.id)],
    retry: [['id'], p => ({ retried: box.queue.retry(p.id) })],
    readReport: [['id'], p => ({ read: box.ledger.read(p.id) })],
    pending: [[], box.pending],
    recent: [[], box.recent],
    reply: [['id', 'body'], p => {
      box.reply(p.id, p.body)
      return { id: p.id }
    }],
    report: [['lead', 'kind', 'body', 'terminal', 'event'], p => box.report(p.lead, p.kind, p.body, undefined, p.terminal, { event: p.event })],
    replies: [['lead'], p => box.replies(p.lead)],
  }))
  function checkPreview(method) {
    if (preview && ['runCheck', 'runNow', 'runResult', 'runs', 'enableDaily', 'disableDaily', 'recordProject', 'retry', 'readReport', 'self', 'register', 'adopt', 'discover', 'start', 'send', 'prepare', 'confirm'].includes(method))
      throw new OperationError('forbidden', '预览模式下不能登记项目或调用 Herdr')
  }
  function validate(method, params, keys) {
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(k => !keys.includes(k)))
      throw invalid('操作参数无效')
    const input = {}
    for (const key of keys) {
      if ((key === 'address' || key === 'terminal' || key === 'event') && !Object.hasOwn(params, key)) continue
      if (method === 'subscribe' && key === 'kind' && !Object.hasOwn(params, key)) continue
      const value = params[key]
      const valid = method === 'emit' && key === 'id' ? text(value) && value.length <= 256 :
        method === 'recordProject' && key === 'cwd' ? text(value) : fields[key](value)
      if (!Object.hasOwn(params, key) || !valid) throw invalid(`参数 ${key} 无效`)
      input[key] = value
    }
    return input
  }
  async function invoke(method, run, input) {
    try { return await run(input) } catch (error) {
      if (method === 'retry' && error.code === 'inbox_busy')
        throw new OperationError('inbox_busy', '队列已满，原件仍在失败列表，请稍后恢复')
      if (error.code === 'inbox_busy' || [5, 13].includes(error.errcode))
        throw new OperationError('inbox_busy', '收件箱繁忙或容量不足，未确认接收，请稍后按原事件号重试')
      if (method === 'reply' && error.code === 'not_pending') throw new OperationError('not_pending', '该编号已不在待决列表')
      if (error instanceof OperationError || (['report', 'runCheck', 'runNow', 'runResult', 'recordProject', 'enableDaily', 'disableDaily'].includes(method) && error.code === 'invalid_input')) throw error
      if (error instanceof ProjectError && error.code === 'outcome_unknown')
        throw new OperationError(error.code, `${error.message}（${error.id}）`)
      if (error instanceof ProjectError) throw invalid(error.message)
      throw new OperationError('operation_failed', '操作失败，请检查本地服务')
    }
  }
  async function execute(method, params = {}) {
    checkPreview(method)
    if (!handlers.has(method)) throw new OperationError('forbidden', '不允许该操作')
    const [keys, run] = handlers.get(method)
    return invoke(method, run, validate(method, params, keys))
  }
  // Host-only entry points. RPC methods never accept a saved snapshot.
  execute.terminalStart = project => {
    checkPreview('start')
    const params = validate('start', { project }, ['project'])
    return invoke('start', start, { ...params, reviewBinding: true })
  }
  execute.destination = project => invoke('adopt', routes.destination, { project })
  execute.prepare = async request => {
    checkPreview('prepare')
    if (['register', 'runNow', 'enableDaily', 'disableDaily'].includes(request?.kind)) return box.plans.prepare(request)
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw invalid('操作参数无效')
    const { kind, ...params } = request
    if (!['adopt', 'send'].includes(kind) || (kind === 'adopt' && !agentAddress(params.address)))
      throw invalid('请指定绑定地址或发送消息')
    const input = validate(kind, params, handlers.get(kind)[0])
    if (kind === 'send') checkMessage(input.text)
    return checkSnapshot(await invoke('prepare', routes.prepare, { kind, ...input }))
  }
  execute.confirm = async (snapshot, actionId) => {
    checkPreview('confirm')
    if (snapshot?.kind === 'runNow') {
      if (!daily) throw invalid('调度器未加载')
      const run = daily.submit(snapshot)
      return { message: `运行 ${run.runId} · ${run.day} · ${run.status}。${run.reason || '请用 /runs 查看结果。'}` }
    }
    if (['register', 'enableDaily', 'disableDaily'].includes(snapshot?.kind)) {
      const saved = box.plans.apply(snapshot)
      return { message: snapshot.kind === 'register' ? '项目已登记，未启动或更换 Lead。' :
        saved.enabled ? `计划 #${saved.id} 已启用，下次 ${saved.nextAt}。` : `计划 #${saved.id} 已停用。` }
    }
    checkSnapshot(snapshot)
    const deliver = () => invoke('confirm', routes.confirm, snapshot)
    return snapshot.kind === 'send' ? send({ ...snapshot, actionId }, deliver) : deliver()
  }
  return execute
}
