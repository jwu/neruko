import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'

const pad = n => String(n).padStart(2, '0')
const dayOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const minute = d => d.getHours() * 60 + d.getMinutes()
const due = 23 * 60 + 50

// Advance civil dates independently of the length of a local day.
function shift(day, days) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function nextDay(plan) {
  const start = new Date(plan.enabled_at)
  const first = shift(dayOf(start), minute(start) >= due ? 1 : 0)
  return plan.through >= first ? shift(plan.through, 1) : first
}

function nextAt(plan, now) {
  let day = nextDay(plan)
  const earliest = shift(dayOf(now), minute(now) > due ? 1 : 0)
  if (day < earliest) day = earliest
  // A timezone transition can skip a whole date, or the target minute.
  while (true) {
    const date = new Date(`${day}T23:50:00`)
    if (dayOf(date) === day && minute(date) === due) {
      const offset = -date.getTimezoneOffset(), n = Math.abs(offset)
      return `${day}T23:50:00${offset < 0 ? '-' : '+'}${pad(Math.floor(n / 60))}:${pad(n % 60)}`
    }
    day = shift(day, 1)
  }
}

function checked(snapshot, verify) {
  const { project, machine, cwd, version, identity, time, command } = snapshot
  if (project !== 'work' || machine !== 'local' || time !== '23:50' || command !== '/daily-note' ||
    typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') || !Number.isSafeInteger(version) ||
    version < 1 || typeof identity !== 'string' || !identity.trim()) throw Error('日计划范围无效')
  const saved = { project, machine, cwd, version, identity, time, command }
  verify({ ...saved })
  return saved
}

export function dailyPlans(db, verify, clock = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_plan (
    id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT NOT NULL, enabled_at INTEGER,
    generation INTEGER NOT NULL, through TEXT, last_day TEXT);
    CREATE TABLE IF NOT EXISTS daily_unresolved (pid INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS daily_runs (
    day TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
    started INTEGER, pid INTEGER, session TEXT, reported INTEGER NOT NULL DEFAULT 0)`)

  function atomic(fn, nested = false) {
    // A send permit must commit before the caller can act on it.
    if (db.isTransaction && nested) return fn()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const load = () => db.prepare('SELECT * FROM daily_plan').get()
  const generation = () => String(load()?.generation ?? 0)
  const active = () => db.prepare("SELECT * FROM daily_runs WHERE status IN ('starting','sending')").get()

  function list() {
    const plan = load()
    if (!plan) return []
    const { project, machine, cwd, time, command } = JSON.parse(plan.snapshot)
    const last = db.prepare('SELECT day,status,reason FROM daily_runs WHERE day=?').get(plan.last_day)
    const run = active(), enabled = plan.enabled_at !== null
    return [{ id: plan.id, project, machine, cwd, time, command, enabled,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nextAt: enabled ? nextAt(plan, new Date(clock())) : null,
      last: last ? { ...last } : null, current: run ? { day: run.day, status: run.status } : null }]
  }

  function enable(snapshot) {
    return atomic(() => {
      const saved = JSON.stringify(checked(snapshot, verify))
      const plan = load()
      if (plan && plan.enabled_at !== null) {
        if (plan.snapshot !== saved) throw Object.assign(Error('请先停用旧计划'), { code: 'invalid_input' })
        db.exec('UPDATE daily_plan SET generation=generation+1')
        return list()[0]
      }
      if (active()) throw Object.assign(Error('上一轮仍在执行'), { code: 'invalid_input' })
      db.prepare(`INSERT INTO daily_plan(id,snapshot,enabled_at,generation) VALUES(1,?,?,1)
        ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,enabled_at=excluded.enabled_at,
        generation=generation+1`).run(saved, Number(clock()))
      return list()[0]
    }, true)
  }

  function stop() {
    db.exec('UPDATE daily_plan SET enabled_at=NULL,generation=generation+1')
  }

  function disable(id) {
    return atomic(() => {
      const plan = load()
      if (!plan || id !== plan.id) throw Error('日计划不存在')
      stop()
      const run = active()
      if (run?.status === 'starting') close(run, 'blocked', '计划已停用')
      return list()[0]
    }, true)
  }

  // The terminal row is also the outbox item. Acknowledgement never frees its date.
  function record(day, status, reason, started = null) {
    const key = randomUUID()
    db.prepare('INSERT INTO daily_runs(day,key,status,reason,started) VALUES(?,?,?,?,?)')
      .run(day, key, status, reason, started)
    db.prepare('UPDATE daily_plan SET through=?,last_day=?').run(day, day)
    return key
  }

  function close(run, status, reason) {
    db.prepare('UPDATE daily_runs SET status=?,reason=? WHERE key=?').run(status, reason, run.key)
    db.prepare('UPDATE daily_plan SET last_day=?').run(run.day)
    if (status === 'unknown') {
      if (run.pid) db.prepare('INSERT OR IGNORE INTO daily_unresolved VALUES(?)').run(run.pid)
      stop()
    }
  }

  // Signal 0 only probes existence. A reused PID or permission error must block, never authorize.
  function unresolved() {
    for (const { pid } of db.prepare('SELECT pid FROM daily_unresolved').all()) {
      try { process.kill(pid, 0); return true } catch (error) {
        if (error.code !== 'ESRCH') return true
        db.prepare('DELETE FROM daily_unresolved WHERE pid=?').run(pid)
      }
    }
    return false
  }

  function claim() {
    return atomic(() => {
      const plan = load()
      if (!plan || plan.enabled_at === null) return
      const now = new Date(clock()), day = dayOf(now), first = nextDay(plan)
      const end = minute(now) > due ? day : shift(day, -1)
      if (first <= end) record(end, 'missed', `已错过 ${first} 至 ${end} 的计划，未补跑`)
      if (first > day || minute(now) !== due) return
      if (active() || unresolved()) {
        record(day, 'blocked', '上一轮仍在执行或未确认退出')
        return
      }
      let snapshot
      try { snapshot = checked(JSON.parse(plan.snapshot), verify) } catch {
        record(day, 'blocked', '项目或授权核验未通过')
        return
      }
      const ready = new Date(clock())
      if (dayOf(ready) !== day || minute(ready) !== due || ready < now) {
        record(day, 'missed', '核验结束时已错过启动时间')
        return
      }
      const key = record(day, 'starting', '', ready.getTime())
      return { id: plan.id, key, day, cwd: snapshot.cwd, command: snapshot.command, snapshot }
    })
  }

  function matches(job, run) {
    return run && job.id === 1 && job.key === run.key && job.day === run.day
  }

  function beforeSend(job, { pid, session }) {
    let started
    function timely() {
      const now = new Date(clock())
      return dayOf(now) === job.day && minute(now) >= due && minute(now) <= due + 1 &&
        now >= started && now - started < 120000
    }
    const reserved = atomic(() => {
      const run = active()
      if (!matches(job, run) || run.status !== 'starting') return false
      const plan = load()
      let reason
      if (plan.enabled_at === null || !job.snapshot || job.cwd !== job.snapshot.cwd || job.command !== job.snapshot.command ||
        JSON.stringify(job.snapshot) !== plan.snapshot) reason = '计划已更改'
      else if (!Number.isSafeInteger(pid) || pid <= 0 || typeof session !== 'string' || !session.trim()) reason = '执行会话无效'
      else {
        try { checked(JSON.parse(plan.snapshot), verify) } catch { reason = '项目或授权核验未通过' }
      }
      started = run.started
      if (!timely()) reason = '已超出发送时间'
      if (reason) {
        close(run, 'blocked', reason)
        return false
      }
      db.prepare("UPDATE daily_runs SET status='sending',pid=?,session=? WHERE key=?").run(pid, session, run.key)
      return true
    })
    if (!reserved || timely()) return reserved
    finish(job, { status: 'blocked', reason: '提交发送记录后已超出发送时间' })
    return false
  }

  function finish(job, { status, reason = '' }) {
    return atomic(() => {
      const run = active()
      if (!matches(job, run) || !['completed', 'blocked', 'failed', 'unknown'].includes(status) ||
        (status === 'completed' && run.status !== 'sending')) return false
      close(run, status, reason)
      return true
    })
  }

  function recover() {
    atomic(() => {
      const run = active()
      if (run?.status === 'starting') close(run, 'blocked', '启动中断，未发送')
      if (run?.status === 'sending') close(run, 'unknown', '发送结果未知，已停用，请核对后再启用')
    })
  }

  const outbox = () => db.prepare(`SELECT key,'work' AS project,day,status,reason FROM daily_runs
    WHERE reported=0 AND status NOT IN ('starting','sending') ORDER BY day LIMIT 8`).all().map(row => ({ ...row }))
  const ack = key => db.prepare(`UPDATE daily_runs SET reported=1 WHERE key=? AND reported=0
    AND status NOT IN ('starting','sending')`).run(key).changes === 1
  return { enable, disable, generation, list, claim, beforeSend, finish, recover, outbox, ack }
}
