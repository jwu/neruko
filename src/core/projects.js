import { isAbsolute } from 'node:path'

export class ProjectError extends Error {}

export function validProjectName(value) {
  return typeof value === 'string' && /^[a-z0-9_][a-z0-9_.-]{0,62}$/i.test(value)
}

export function validAddress(value) {
  return typeof value === 'string' && /^(?:[a-z0-9_][a-z0-9_.-]*\/)?[a-z0-9_-]+$/i.test(value)
}

function validCwd(cwd) {
  return typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0')
}

function location({ address, cwd }) {
  if (!validAddress(address) || !validCwd(cwd))
    throw new ProjectError('Herdr 会话位置无效')
  return { machine: address.includes('/') ? address.split('/')[0] : 'local', cwd }
}

export function projects(db, run) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, machine TEXT NOT NULL, cwd TEXT NOT NULL, address TEXT UNIQUE
  )`)
  const list = () => db.prepare('SELECT * FROM projects ORDER BY name').all()
  const find = name => db.prepare('SELECT * FROM projects WHERE name=?').get(name)
  function get(name) {
    const project = find(name)
    if (!project) throw new ProjectError('项目未登记')
    return project
  }
  function discover(address, verifySession = false) {
    const live = run('ls', '--json').terminals.filter(t =>
      t?.agent === 'pi' && t.state === 'live' && validAddress(t.address))
    function summary(t, cwd) {
      return { address: t.address, ...location({ address: t.address, cwd }),
        status: ['idle', 'working', 'done', 'blocked', 'error'].includes(t.status) ? t.status : null }
    }
    if (address === undefined) return live.filter(t => validCwd(t.cwd)).map(t => summary(t, t.cwd))
    const target = live.find(t => t.address === address)
    if (!target) return []
    // ls reports the launch directory, which can differ from the foreground process's cwd.
    const detail = run('get', address, '--json')
    if (detail?.address !== address) throw new ProjectError('Herdr 会话地址不符')
    if ((detail.agent && detail.agent !== 'pi') || (detail.state && detail.state !== 'live'))
      throw new ProjectError('Herdr 会话状态已改变')
    const result = summary(target, detail.foreground?.cwd)
    if (verifySession) {
      if (!Number.isSafeInteger(detail.created_ms) || detail.created_ms <= 0)
        throw new ProjectError('无法核对 Herdr 会话创建时间')
      result.createdMs = detail.created_ms
    }
    return [result]
  }
  function validate(name, machine, cwd) {
    if (![name, machine].every(validProjectName) || !cwd || !isAbsolute(cwd))
      throw new ProjectError('用法 register <项目> <local 或机器名> <绝对路径>')
  }
  function register(name, machine, cwd, address = null) {
    validate(name, machine, cwd)
    db.prepare(`INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET
      machine=excluded.machine,cwd=excluded.cwd,address=excluded.address`).run(name, machine, cwd, address)
    return get(name)
  }
  function adopt(name, address) {
    const previous = find(name)
    if (!validAddress(address)) throw new ProjectError('Herdr 会话地址无效')
    const [target] = discover(address)
    if (!target) throw new ProjectError('未找到在线 Pi 会话')
    return bind(name, target, previous)
  }
  function bind(name, target, previous) {
    const { address } = target
    validate(name, target.machine, target.cwd)
    const saved = previous
      ? db.prepare(`UPDATE projects SET machine=?,cwd=?,address=?
          WHERE name=? AND machine=? AND cwd=? AND address IS ? RETURNING *`)
        .get(target.machine, target.cwd, address, name, previous.machine, previous.cwd, previous.address)
      : db.prepare('INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(name) DO NOTHING RETURNING *')
        .get(name, target.machine, target.cwd, address)
    if (!saved) throw new ProjectError('项目绑定已改变，请重新核对')
    return saved
  }
  function review(snapshot, peer, confirm = false) {
    const { kind, project, address, previous } = snapshot
    const target = peer ?? discover(address, true)[0]
    if (!target) throw new ProjectError('未找到在线 Pi 会话')
    const { machine, cwd, createdMs } = target
    validate(project, machine, cwd)
    const current = find(project)
    if (current?.name !== previous?.name || current?.address !== previous?.address ||
        current?.machine !== previous?.machine || current?.cwd !== previous?.cwd)
      throw new ProjectError('项目绑定已改变，请重新核对')
    if (kind === 'send' && previous?.address !== address)
      throw new ProjectError('请先绑定在线 Lead')
    if ((kind === 'send' || peer) && previous && (previous.machine !== machine || previous.cwd !== cwd))
      throw new ProjectError('会话位置与登记不符，请重新核对')
    if (kind === 'adopt' && db.prepare('SELECT 1 FROM projects WHERE address=? AND name<>?').get(address, project))
      throw new ProjectError('该地址已绑定其他项目')
    if (!confirm) return { ...snapshot, machine, cwd, ...(peer ? {} : { createdMs }) }
    if (machine !== snapshot.machine || cwd !== snapshot.cwd || createdMs !== snapshot.createdMs)
      throw new ProjectError('会话或位置已改变，请重新核对')
    if (kind === 'adopt') return bind(project, target, previous)
    if (peer) return peer
    try { run('send', '--json', '--', address, snapshot.text) } catch {
      throw Object.assign(new ProjectError('Herdr 投递结果未知，请先核对再发送'), { code: 'outcome_unknown' })
    }
    return { address, sent: true }
  }
  function lead(name, message) {
    const p = get(name)
    if (p.address && !validAddress(p.address)) throw new ProjectError('项目绑定已改变，请重新核对')
    const target = p.address && discover(p.address)[0]
    const current = get(name)
    if (current.address !== p.address || current.machine !== p.machine || current.cwd !== p.cwd)
      throw new ProjectError('项目绑定已改变，请重新核对')
    if (target && (target.machine !== p.machine || target.cwd !== p.cwd)) throw new ProjectError('会话位置变化，请重新绑定')
    if (message !== undefined) {
      if (!target || !message.trim()) throw new ProjectError('先用 start 启动 Lead 或用 adopt 绑定，再发送非空消息')
      run('send', '--json', '--', p.address, message)
      return { address: p.address, sent: true }
    }
    if (target) return target
    const remote = p.machine === 'local' ? [] : ['--on', p.machine]
    // The daemon's PATH may lack both pi and the Node executable used by its launcher.
    const launcher = p.machine === 'local' && process.platform !== 'win32'
      ? ['/usr/bin/env', `PATH=${process.env.PATH}`, 'pi'] : ['pi']
    const started = run('run', '--json', '--bg', '--no-parent', ...remote, '--cwd', p.cwd,
      '--label', `neruko.project=${name}`, '--', ...launcher, '/skill:lead')
    if (!started.address) throw new ProjectError('Herdr 未返回地址')
    if (location(started).machine !== p.machine || started.cwd !== p.cwd)
      throw new ProjectError(`启动位置与登记不符，未绑定 ${started.address}，请核对实际进程`)
    const updated = db.prepare(`UPDATE projects SET address=?
      WHERE name=? AND machine=? AND cwd=? AND address IS ?`)
      .run(started.address, name, p.machine, p.cwd, p.address)
    if (!updated.changes) throw new ProjectError(`项目绑定已改变，未绑定 ${started.address}，请核对实际进程`)
    return { ...p, address: started.address }
  }
  function self(cwd) {
    const name = 'neruko-dev'
    db.prepare("INSERT INTO projects(name,machine,cwd) VALUES (?,'local',?) ON CONFLICT(name) DO NOTHING").run(name, cwd)
    const existing = get(name)
    if (existing.machine !== 'local' || existing.cwd !== cwd)
      throw new ProjectError('neruko-dev 已指向其他位置，请先核对 projects')
    return existing
  }
  return { list, get, discover, register, adopt, review, lead, self }
}
