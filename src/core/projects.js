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

function createdTime(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

export function projects(db, run) {
  // Keep the four-column projects table usable by older hosts. Existing rows start at 1.
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, machine TEXT NOT NULL, cwd TEXT NOT NULL, address TEXT UNIQUE
  );
  CREATE TABLE IF NOT EXISTS binding_versions(name TEXT PRIMARY KEY, version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS binding_sessions(name TEXT PRIMARY KEY, created_ms INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS project_session_reset AFTER UPDATE OF machine,cwd,address ON projects BEGIN
    DELETE FROM binding_sessions WHERE name=NEW.name;
  END;
  CREATE TRIGGER IF NOT EXISTS project_session_insert AFTER INSERT ON projects BEGIN
    DELETE FROM binding_sessions WHERE name=NEW.name;
  END;
  CREATE TRIGGER IF NOT EXISTS project_rebound AFTER UPDATE OF machine,cwd,address ON projects BEGIN
    INSERT INTO binding_versions VALUES (NEW.name,2)
    ON CONFLICT(name) DO UPDATE SET version=version+1;
  END`)
  const version = 'COALESCE((SELECT version FROM binding_versions WHERE name=projects.name),1)'
  const binding = name => db.prepare(`SELECT *, ${version} AS bindingVersion,
    (SELECT created_ms FROM binding_sessions WHERE name=projects.name) AS boundCreatedMs
    FROM projects WHERE name=?`).get(name)
  const list = () => db.prepare('SELECT * FROM projects ORDER BY name').all()
  const find = name => db.prepare('SELECT * FROM projects WHERE name=?').get(name)
  function get(name) {
    const project = find(name)
    if (!project) throw new ProjectError('项目未登记')
    return project
  }
  function discover(address, verifySession = false) {
    const rows = lookup(address)
    if (address === undefined || !rows.length) return rows
    const [{ createdMs, ...summary }] = rows
    if (!verifySession) return [summary]
    if (!createdMs) throw new ProjectError('无法核对 Herdr 会话创建时间')
    return rows
  }
  function lookup(address, captureSession = false) {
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
    const session = detail.labels?.['pi-herdr-agents.session']
    return [{ ...summary(target, detail.foreground?.cwd), createdMs: createdTime(detail.created_ms),
      ...(captureSession && typeof session === 'string' && /^[\w.-]{1,128}$/.test(session) ? { piSession: session } : {}) }]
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
    const previous = binding(name)
    if (!validAddress(address)) throw new ProjectError('Herdr 会话地址无效')
    const [target] = lookup(address)
    if (!target) throw new ProjectError('未找到在线 Pi 会话')
    return bind(name, target, previous)
  }
  function bind(name, target, previous, changed = '项目绑定已改变，请重新核对') {
    const { address, machine, cwd, createdMs } = target
    validate(name, machine, cwd)
    db.exec('SAVEPOINT bind_project')
    try {
      const saved = previous
        ? db.prepare(`UPDATE projects SET machine=?,cwd=?,address=?
            WHERE name=? AND ${version}=? RETURNING *`)
          .get(machine, cwd, address, name, previous.bindingVersion)
        : db.prepare('INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(name) DO NOTHING RETURNING *')
          .get(name, machine, cwd, address)
      if (!saved) throw new ProjectError(changed)
      if (createdMs) db.prepare('INSERT INTO binding_sessions VALUES (?,?)').run(name, createdMs)
      db.exec('RELEASE bind_project')
      return saved
    } catch (cause) {
      db.exec('ROLLBACK TO bind_project; RELEASE bind_project')
      throw cause
    }
  }
  function checkSession(binding, createdMs) {
    if (binding.boundCreatedMs !== null && binding.boundCreatedMs !== createdMs)
      throw new ProjectError('Herdr 会话已改变，请重新绑定')
  }
  function review(snapshot, peer, confirm = false) {
    const { kind, project, address, previous } = snapshot
    const target = peer ?? lookup(address, true)[0]
    if (!target) throw new ProjectError('未找到在线 Pi 会话')
    const { machine, cwd, createdMs } = target
    validate(project, machine, cwd)
    if (!peer && !createdMs) throw new ProjectError('无法核对 Herdr 会话创建时间')
    const current = binding(project)
    const bindingVersion = current?.bindingVersion ?? 0
    if ((confirm && Object.hasOwn(snapshot, 'bindingVersion') && snapshot.bindingVersion !== bindingVersion) ||
        current?.name !== previous?.name || current?.address !== previous?.address ||
        current?.machine !== previous?.machine || current?.cwd !== previous?.cwd)
      throw new ProjectError('项目绑定已改变，请重新核对')
    if (kind === 'send' && previous?.address !== address)
      throw new ProjectError('请先绑定在线 Lead')
    if ((kind === 'send' || peer) && previous && (previous.machine !== machine || previous.cwd !== cwd))
      throw new ProjectError('会话位置与登记不符，请重新核对')
    if (kind === 'adopt' && db.prepare('SELECT 1 FROM projects WHERE address=? AND name<>?').get(address, project))
      throw new ProjectError('该地址已绑定其他项目')
    const herdrSend = kind === 'send' && !peer
    if (herdrSend) checkSession(current, createdMs)
    if (!confirm) return { ...snapshot, bindingVersion, machine, cwd, ...(peer ? {} : { createdMs }),
      ...(herdrSend ? { boundCreatedMs: current.boundCreatedMs } : {}),
      ...(herdrSend && target.piSession ? { piSession: target.piSession } : {}) }
    if (machine !== snapshot.machine || cwd !== snapshot.cwd || createdMs !== snapshot.createdMs)
      throw new ProjectError('会话或位置已改变，请重新核对')
    if (kind === 'adopt') return bind(project, target, current)
    if (snapshot.piSession && snapshot.piSession !== target.piSession)
      throw new ProjectError('Pi 会话已改变，请重新核对')
    if (peer) return peer
    return send(address, snapshot.text)
  }
  function send(address, message) {
    let receipt
    try { receipt = run('send', '--json', '--', address, message) } catch (cause) {
      if (cause instanceof ProjectError) throw cause
      // An interrupted command may already have delivered the message.
    }
    if (receipt?.sent === false || receipt?.ok === false || receipt?.success === false || receipt?.error)
      throw new ProjectError('Herdr 投递失败，请核对会话状态')
    // SendResult.turn records input delivery. started only describes subsequent activity.
    if (receipt?.sent === true || (Number.isSafeInteger(receipt?.turn) && receipt.turn >= 0))
      return { address, sent: true }
    throw Object.assign(new ProjectError('Herdr 投递结果未知，请先核对再发送'), { code: 'outcome_unknown' })
  }
  function lead(name, message, reviewBinding = false) {
    const p = binding(name)
    if (!p) throw new ProjectError('项目未登记')
    if (p.address && !validAddress(p.address)) throw new ProjectError('项目绑定已改变，请重新核对')
    const target = p.address && lookup(p.address)[0]
    if (binding(name)?.bindingVersion !== p.bindingVersion)
      throw new ProjectError('项目绑定已改变，请重新核对')
    if (target && (target.machine !== p.machine || target.cwd !== p.cwd)) throw new ProjectError('会话位置变化，请重新绑定')
    if (target) checkSession(p, target.createdMs)
    if (message !== undefined) {
      if (!target || !message.trim()) throw new ProjectError('先用 start 启动 Lead 或用 adopt 绑定，再发送非空消息')
      return send(p.address, message)
    }
    if (target) {
      const { createdMs, ...summary } = target
      return summary
    }
    const remote = p.machine === 'local' ? [] : ['--on', p.machine]
    // The daemon's PATH may lack both pi and the Node executable used by its launcher.
    const launcher = p.machine === 'local' && process.platform !== 'win32'
      ? ['/usr/bin/env', `PATH=${process.env.PATH}`, 'pi'] : ['pi']
    const started = run('run', '--json', '--bg', '--no-parent', ...remote, '--cwd', p.cwd,
      '--label', `neruko.project=${name}`, '--', ...launcher, '/skill:lead')
    if (!started.address) throw new ProjectError('Herdr 未返回地址')
    const position = location(started)
    if (position.machine !== p.machine || position.cwd !== p.cwd)
      throw new ProjectError(`启动位置与登记不符，未绑定 ${started.address}，请核对实际进程`)
    const session = { ...position, address: started.address, createdMs: createdTime(started.created_ms) }
    if (reviewBinding) {
      if (binding(name)?.bindingVersion !== p.bindingVersion)
        throw new ProjectError(`项目绑定已改变，未绑定 ${started.address}，请核对实际进程`)
      return { ...session, needsBinding: true }
    }
    return { ...bind(name, session, p, `项目绑定已改变，未绑定 ${started.address}，请核对实际进程`) }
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
