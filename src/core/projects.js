import { isAbsolute } from 'node:path'

function location({ address, cwd }) {
  return { machine: address.includes('/') ? address.split('/')[0] : 'local', cwd }
}

export function projects(db, run) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, machine TEXT NOT NULL, cwd TEXT NOT NULL, address TEXT UNIQUE
  )`)
  const list = () => db.prepare('SELECT * FROM projects ORDER BY name').all()
  function get(name) {
    const project = db.prepare('SELECT * FROM projects WHERE name=?').get(name)
    if (!project) throw Error('项目未登记')
    return project
  }
  function discover() {
    return run('ls', '--json').terminals.filter(t => t.agent === 'pi' && t.state === 'live')
      .map(t => ({ address: t.address, ...location(t), status: t.status }))
  }
  function register(name, machine, cwd, address = null) {
    if (![name, machine].every(x => typeof x === 'string' && /^[a-z0-9_][a-z0-9_.-]{0,62}$/i.test(x)) || !cwd || !isAbsolute(cwd))
      throw Error('用法 register <项目> <local 或机器名> <绝对路径>')
    db.prepare(`INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET
      machine=excluded.machine,cwd=excluded.cwd,address=excluded.address`).run(name, machine, cwd, address)
    return get(name)
  }
  function adopt(name, address) {
    const target = discover().find(t => t.address === address)
    if (!target) throw Error('未找到在线 Pi 会话')
    return register(name, target.machine, target.cwd, address)
  }
  function lead(name, message) {
    const p = get(name)
    const target = p.address && discover().find(t => t.address === p.address)
    const current = get(name)
    if (current.address !== p.address || current.machine !== p.machine || current.cwd !== p.cwd)
      throw Error('项目绑定已改变，请重新核对')
    if (target && (target.machine !== p.machine || target.cwd !== p.cwd)) throw Error('会话位置变化，请重新绑定')
    if (message !== undefined) {
      if (!target || !message.trim()) throw Error('先用 start 启动 Lead 或用 adopt 绑定，再发送非空消息')
      return run('send', '--json', '--', p.address, message)
    }
    if (target) return target
    const remote = p.machine === 'local' ? [] : ['--on', p.machine]
    // The daemon's PATH may lack both pi and the Node executable used by its launcher.
    const launcher = p.machine === 'local' && process.platform !== 'win32'
      ? ['/usr/bin/env', `PATH=${process.env.PATH}`, 'pi'] : ['pi']
    const started = run('run', '--json', '--bg', '--no-parent', ...remote, '--cwd', p.cwd,
      '--label', `neruko.project=${name}`, '--', ...launcher, '/skill:lead')
    if (!started.address) throw Error('Herdr 未返回地址')
    if (location(started).machine !== p.machine || started.cwd !== p.cwd)
      throw Error(`启动位置与登记不符，未绑定 ${started.address}，请核对实际进程`)
    const updated = db.prepare(`UPDATE projects SET address=?
      WHERE name=? AND machine=? AND cwd=? AND address IS ?`)
      .run(started.address, name, p.machine, p.cwd, p.address)
    if (!updated.changes) throw Error(`项目绑定已改变，未绑定 ${started.address}，请核对实际进程`)
    return { ...p, address: started.address }
  }
  function self(cwd) {
    const name = 'neruko-dev'
    db.prepare("INSERT INTO projects(name,machine,cwd) VALUES (?,'local',?) ON CONFLICT(name) DO NOTHING").run(name, cwd)
    const existing = get(name)
    if (existing.machine !== 'local' || existing.cwd !== cwd)
      throw Error('neruko-dev 已指向其他位置，请先核对 projects')
    return existing
  }
  return { list, get, discover, register, adopt, lead, self }
}
