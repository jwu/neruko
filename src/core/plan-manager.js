import { createHash } from 'node:crypto'
import { statSync, realpathSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validProjectName } from './projects.js'
import { inspectDiary, targetDate } from './diary.js'
import { dailyPlans } from './daily-plans.js'

function invalid(message) {
  throw Object.assign(Error(message), { code: 'invalid_input' })
}

function directory(machine, path) {
  if (typeof path !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path)) invalid('请核对项目目录')
  if (machine === 'local' && path.startsWith('~/')) path = join(homedir(), path.slice(2))
  if (!isAbsolute(path)) invalid('请提供绝对路径')
  if (machine !== 'local') return { cwd: path, identity: '' }
  try {
    const cwd = realpathSync(path)
    const stat = statSync(cwd, { bigint: true })
    if (stat.isDirectory() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(cwd))
      return { cwd, identity: `${stat.dev}/${stat.ino}` }
  } catch { /* No raw filesystem errors in model responses. */ }
  invalid('本机目录不存在或无法核实')
}

function workIdentity(cwd) {
  const expected = directory('local', '~/dev/jwu/work')
  if (expected.cwd !== cwd) invalid('仅允许登记路径对应的本机 work 日记计划')
  const file = join(cwd, '.pi', 'prompts', 'daily-note.md')
  try {
    const stat = statSync(file)
    if (realpathSync(file) === file && stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
        stat.size > 0 && stat.size <= 256 * 1024 && !(stat.mode & 0o022)) {
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
      return `${expected.identity}/${digest}`
    }
  } catch { /* Fail closed if the project volume was detached. */ }
  invalid('无法核实 work 项目内的 /daily-note 模板')
}

export function planManager(db, registry, clock = Date.now) {
  const version = project => Number(db.prepare('SELECT version FROM binding_versions WHERE name=?').get(project)?.version ?? 1)
  function verify(saved) {
    const project = registry.get('work')
    if (saved.project !== 'work' || saved.machine !== 'local' || saved.time !== '23:50' || saved.command !== '/daily-note' ||
        project.machine !== 'local' || project.address !== null || project.cwd !== saved.cwd ||
        saved.version !== version('work') || workIdentity(project.cwd) !== saved.identity)
      invalid('计划授权、项目绑定或模板已变化，请重新核对')
  }
  const plans = dailyPlans(db, verify, clock)
  function prepare(input) {
    const { kind, project } = input
    const keys = { runNow: ['command', 'argument'], register: ['machine', 'cwd'], enableDaily: ['time', 'command'], disableDaily: ['id'] }
    if (!validProjectName(project) || !Object.hasOwn(keys, kind) ||
        Object.keys(input).some(key => !['kind', 'project', ...keys[kind]].includes(key))) invalid('登记或计划参数无效')
    const current = registry.list().find(row => row.name === project)
    const previous = current ? { ...current } : null
    const base = { kind, project, address: '', previous, bindingVersion: version(project) }
    if (kind === 'register') {
      if (!validProjectName(input.machine)) invalid('请核对机器名')
      const location = directory(input.machine, input.cwd)
      if (previous && (previous.machine !== input.machine || previous.cwd !== location.cwd))
        invalid('项目已登记，不能在登记时改绑或移动项目')
      return { ...base, machine: input.machine, ...location }
    }
    if (project !== 'work') invalid('只允许 work 的日记计划')
    if (kind === 'runNow') {
      if (input.command !== '/daily-note' || previous?.machine !== 'local' || previous.address !== null)
        invalid('仅支持已独立登记的本机 work 和 /daily-note')
      const { day, checkedOn } = targetDate(input.argument, new Date(clock()))
      const identity = workIdentity(previous.cwd)
      const file = inspectDiary(previous.cwd, day, true)
      if (file.state === 'unsafe') invalid('无法安全核对目标日记，不执行')
      return { ...base, machine: 'local', cwd: previous.cwd, identity, day, checkedOn,
        mode: 'execute-v2', command: input.command, argument: input.argument }
    }
    const generation = plans.generation()
    if (kind === 'disableDaily') {
      const plan = plans.list().find(row => row.id === input.id)
      if (!plan) invalid('日记计划不存在')
      return { ...base, generation, machine: plan.machine, cwd: plan.cwd, identity: '', time: plan.time,
        command: plan.command, planId: plan.id }
    }
    if (input.time !== '23:50' || input.command !== '/daily-note' || previous?.machine !== 'local' || previous.address !== null)
      invalid('请先独立登记本机 work。只可在 23:50 执行 /daily-note，不接管已有绑定')
    return { ...base, generation, machine: previous.machine, cwd: previous.cwd, identity: workIdentity(previous.cwd),
      time: input.time, command: input.command }
  }
  function apply(snapshot, busy = false) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const { kind, project, machine, cwd, bindingVersion, identity, time, command, planId } = snapshot
      const fields = kind === 'register' ? { machine, cwd } : kind === 'enableDaily' ? { time, command } :
        kind === 'runNow' ? { command, argument: snapshot.argument } : { id: planId }
      const { confirmation, ...saved } = snapshot
      if (!isDeepStrictEqual(saved, prepare({ kind, project, ...fields }))) invalid('登记或计划已变化，请重新核对')
      let result
      if (kind === 'register') result = saved.previous ?? { ...registry.register(project, machine, cwd) }
      else if (kind === 'enableDaily') result = plans.enable({ project, machine, cwd, version: bindingVersion, identity, time, command })
      else if (kind === 'runNow') {
        if (busy && !plans.occupied(saved.day))
          invalid('上一轮仍在执行，请稍后核对')
        result = plans.manual({ project, machine, cwd, version: bindingVersion, identity, time: '23:50', command },
          saved.day, saved.argument)
      } else result = plans.disable(planId)
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  function inspectRun(runId) {
    const run = plans.runById(runId)
    if (!run) invalid('找不到该运行编号')
    const snapshot = plans.savedSnapshot(runId)
    try {
      if (!snapshot) return run
      const saved = JSON.parse(snapshot)
      verify(saved)
      return { ...run, observed: inspectDiary(saved.cwd, run.day) }
    } catch {
      return { ...run, observed: { state: 'unavailable' } }
    }
  }
  const runs = () => plans.runs().map(run => run.status === 'unknown' ? inspectRun(run.runId) : run)
  function checkRun(input) {
    const { day, project, command, cwd } = prepare({ ...input, kind: 'runNow' })
    const prior = plans.occupied(day)
    return { project, command, day, cwd, eligible: plans.available(day),
      runId: prior?.key ?? null, requiresConfirmation: true }
  }
  return { ...plans, prepare, apply, inspectRun, runs, checkRun }
}
