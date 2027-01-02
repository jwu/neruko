import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { targetDate } from './diary.js'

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

function nextAt(plan, now, occupied) {
  let day = nextDay(plan)
  const earliest = shift(dayOf(now), minute(now) > due ? 1 : 0)
  if (day < earliest) day = earliest
  // A timezone transition can skip a whole date, or the target minute.
  while (true) {
    const date = new Date(`${day}T23:50:00`)
    if (dayOf(date) === day && minute(date) === due && !occupied(day)) {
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

  // Old rows were all scheduled. Keep their original key, state and delivery flag.
  atomic(() => {
    const columns = db.prepare('PRAGMA table_info(daily_runs)').all()
    if (!columns.some(column => column.name === 'source')) db.exec(`
      ALTER TABLE daily_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'scheduled';
      ALTER TABLE daily_runs ADD COLUMN argument TEXT NOT NULL DEFAULT '';
      ALTER TABLE daily_runs ADD COLUMN snapshot TEXT;
      ALTER TABLE daily_runs ADD COLUMN artifact TEXT`)
    if (!columns.some(column => column.name === 'invoked')) db.exec(`
      ALTER TABLE daily_runs ADD COLUMN before TEXT;
      ALTER TABLE daily_runs ADD COLUMN invoked INTEGER;
      UPDATE daily_runs SET invoked=0 WHERE status IN ('starting','existing','blocked','missed')`)
    db.exec(`CREATE TABLE IF NOT EXISTS daily_run_archive AS SELECT rowid AS seq,* FROM daily_runs WHERE 0;
      CREATE UNIQUE INDEX IF NOT EXISTS daily_archive_key ON daily_run_archive(key);
      CREATE UNIQUE INDEX IF NOT EXISTS daily_archive_seq ON daily_run_archive(seq)`)
  }, true)

  const load = () => db.prepare('SELECT * FROM daily_plan').get()
  const history = '(SELECT rowid AS seq,* FROM daily_runs UNION ALL SELECT * FROM daily_run_archive)'
  // Legacy existing rows can also come from an older writer after migration.
  const reusable = `(status='existing' OR (status IN ('blocked','missed','failed') AND invoked IS 0))`
  const occupied = day => db.prepare(`SELECT key FROM daily_runs WHERE day=? AND NOT ${reusable}`).get(day)
  const available = day => !occupied(day) && !active() && !unresolved(false)
  const savedSnapshot = key => db.prepare(`SELECT snapshot FROM ${history} WHERE key=?`).get(key)?.snapshot ?? null
  const fields = `key AS runId,day,'work' AS project,'/daily-note' AS command,argument,source,status,reason,before,artifact,invoked`
  function view({ before, artifact, invoked, ...row }) {
    if (before) row.before = JSON.parse(before)
    if (artifact) row.artifact = JSON.parse(artifact)
    row.invoked = row.status === 'existing' ? false : invoked === null ? null : Boolean(invoked)
    return row
  }
  const runs = () => db.prepare(`SELECT ${fields} FROM ${history} ORDER BY seq DESC LIMIT 20`).all().map(view)
  function runById(runId) {
    const row = db.prepare(`SELECT ${fields} FROM ${history} WHERE key=?`).get(runId)
    return row && view(row)
  }
  const generation = () => String(load()?.generation ?? 0)
  const active = () => db.prepare("SELECT * FROM daily_runs WHERE status IN ('starting','sending')").get()

  function list() {
    const plan = load()
    if (!plan) return []
    const { project, machine, cwd, time, command } = JSON.parse(plan.snapshot)
    const last = db.prepare(`SELECT day,status,reason FROM ${history} WHERE day=? AND source='scheduled'
      ORDER BY seq DESC LIMIT 1`).get(plan.last_day)
    const run = active(), enabled = plan.enabled_at !== null
    return [{ id: plan.id, project, machine, cwd, time, command, enabled,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nextAt: enabled ? nextAt(plan, new Date(clock()), occupied) : null,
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
      if (run?.status === 'starting' && run.source === 'scheduled') close(run, 'blocked', '计划已停用')
      return list()[0]
    }, true)
  }

  // Preserve the original claim order even when replacing the latest row for a date.
  function reserve(day) {
    const { seq } = db.prepare(`SELECT max(coalesce((SELECT max(rowid) FROM daily_runs),0),
      coalesce((SELECT max(seq) FROM daily_run_archive),0))+1 AS seq`).get()
    const archived = db.prepare(`INSERT INTO daily_run_archive SELECT rowid,* FROM daily_runs
      WHERE day=? AND ${reusable}`).run(day)
    if (archived.changes) db.prepare('DELETE FROM daily_runs WHERE day=?').run(day)
    return seq
  }

  function record(day, status, reason, started = null) {
    const key = randomUUID(), seq = reserve(day)
    db.prepare('INSERT INTO daily_runs(rowid,day,key,status,reason,started,invoked) VALUES(?,?,?,?,?,?,0)')
      .run(seq, day, key, status, reason, started)
    db.prepare('UPDATE daily_plan SET through=?,last_day=?').run(day, day)
    return key
  }

  function manual(snapshot, day, argument) {
    return atomic(() => {
      const previous = typeof day === 'string' && occupied(day)
      if (previous) return { run: runById(previous.key) }
      const started = Number(clock())
      if (targetDate(argument, new Date(started)).day !== day)
        throw Object.assign(Error('日记日期无效'), { code: 'invalid_input' })
      if (active() || unresolved())
        throw Object.assign(Error('上一轮仍在执行或未确认退出'), { code: 'invalid_input' })
      const saved = checked(snapshot, verify), key = randomUUID()
      const seq = reserve(day)
      db.prepare(`INSERT INTO daily_runs(rowid,day,key,status,reason,started,source,argument,snapshot,invoked)
        VALUES(?,?,?,'starting','',?,'manual',?,?,0)`).run(seq, day, key, started, argument, JSON.stringify(saved))
      const job = { id: 1, key, day, cwd: saved.cwd, command: saved.command, snapshot: saved, manual: true, argument: day }
      return { job, run: runById(key) }
    }, true)
  }

  function close(run, status, reason, artifact, invoked = ['blocked', 'existing'].includes(status) ? false : null) {
    db.prepare('UPDATE daily_runs SET status=?,reason=?,artifact=?,invoked=? WHERE key=?')
      .run(status, reason, artifact ? JSON.stringify(artifact) : null, invoked === null ? null : Number(invoked), run.key)
    if (run.source === 'scheduled') db.prepare('UPDATE daily_plan SET last_day=?').run(run.day)
    if (status === 'unknown') {
      if (run.pid) db.prepare('INSERT OR IGNORE INTO daily_unresolved VALUES(?)').run(run.pid)
      if (run.source === 'scheduled') stop()
    }
  }

  // Signal 0 only probes existence. A reused PID or permission error must block, never authorize.
  function unresolved(cleanup = true) {
    for (const { pid } of db.prepare('SELECT pid FROM daily_unresolved').all()) {
      try { process.kill(pid, 0); return true } catch (error) {
        if (error.code !== 'ESRCH') return true
        if (cleanup) db.prepare('DELETE FROM daily_unresolved WHERE pid=?').run(pid)
      }
    }
    return false
  }

  // Only scheduling advances the calendar. Split missed ranges around occupied dates.
  function advance(first, end) {
    const dates = db.prepare(`SELECT day FROM daily_runs WHERE day BETWEEN ? AND ?
      AND NOT ${reusable} ORDER BY day`).all(first, end)
    function miss(last) {
      if (first <= last) record(last, 'missed', `已错过 ${first} 至 ${last} 的计划，未补跑`)
    }
    for (const { day } of dates) {
      miss(shift(day, -1))
      first = shift(day, 1)
    }
    miss(end)
    db.prepare('UPDATE daily_plan SET through=?').run(end)
  }

  function claim() {
    return atomic(() => {
      const plan = load()
      if (!plan || plan.enabled_at === null) return
      const now = new Date(clock()), day = dayOf(now), first = nextDay(plan)
      if (first > day) return
      const dueNow = minute(now) === due && !occupied(day)
      const end = minute(now) < due || dueNow ? shift(day, -1) : day
      if (first <= end) advance(first, end)
      if (!dueNow) return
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
      db.prepare('UPDATE daily_runs SET snapshot=? WHERE key=?').run(plan.snapshot, key)
      return { id: plan.id, key, day, cwd: snapshot.cwd, command: snapshot.command, snapshot }
    })
  }

  function matches(job, run) {
    return run && job.id === 1 && job.key === run.key && job.day === run.day
  }

  function beforeSend(job, { pid, session, before }) {
    let started, manualRun
    function timely() {
      const now = new Date(clock())
      return (manualRun || (dayOf(now) === job.day && minute(now) >= due && minute(now) <= due + 1)) &&
        now >= started && now - started < 120000
    }
    const reserved = atomic(() => {
      const run = active()
      if (!matches(job, run) || run.status !== 'starting') return false
      manualRun = run.source === 'manual'
      const plan = manualRun ? null : load()
      const saved = manualRun ? run.snapshot : plan?.snapshot
      const authorized = manualRun ? job.manual === true && job.argument === run.day
        : plan?.enabled_at != null && !job.manual && !job.argument
      let reason
      if (!authorized || !job.snapshot || job.cwd !== job.snapshot.cwd || job.command !== job.snapshot.command ||
        JSON.stringify(job.snapshot) !== saved) reason = '计划或执行参数已更改'
      else if (!Number.isSafeInteger(pid) || pid <= 0 || typeof session !== 'string' || !session.trim()) reason = '执行会话无效'
      else {
        try { checked(JSON.parse(saved), verify) } catch { reason = '项目或授权核验未通过' }
      }
      started = run.started
      if (!timely()) reason = '已超出发送时间'
      if (reason) {
        close(run, 'blocked', reason)
        return false
      }
      db.prepare("UPDATE daily_runs SET status='sending',pid=?,session=?,before=?,invoked=NULL WHERE key=?")
        .run(pid, session, before ? JSON.stringify(before) : null, run.key)
      return true
    })
    if (!reserved || timely()) return reserved
    finish(job, { status: 'blocked', reason: '提交发送记录后已超出发送时间' })
    return false
  }

  function finish(job, { status, reason = '', artifact, invoked }) {
    return atomic(() => {
      const run = active()
      if (!matches(job, run) || !['completed', 'existing', 'unverified', 'blocked', 'failed', 'unknown'].includes(status) ||
        ![undefined, null, true, false].includes(invoked) ||
        (['completed', 'unverified'].includes(status) && run.status !== 'sending')) return false
      close(run, status, reason, artifact, invoked)
      return true
    })
  }

  function recover() {
    atomic(() => {
      const run = active()
      if (run?.status === 'starting') close(run, 'blocked', '启动中断，未发送')
      if (run?.status === 'sending') close(run, 'unknown', run.source === 'manual'
        ? '发送结果未知，请核对日记' : '发送结果未知，已停用，请核对后再启用')
    })
  }

  const outbox = () => db.prepare(`SELECT key,key AS runId,source,'work' AS project,day,status,reason,before,artifact,invoked
    FROM ${history} WHERE reported=0 AND status NOT IN ('starting','sending') ORDER BY day,seq LIMIT 8`).all().map(view)
  function ack(key) {
    return atomic(() => {
      for (const table of ['daily_runs', 'daily_run_archive']) {
        if (db.prepare(`UPDATE ${table} SET reported=1 WHERE key=? AND reported=0
          AND status NOT IN ('starting','sending')`).run(key).changes) return true
      }
      return false
    }, true)
  }
  return { enable, disable, generation, list, claim, manual, runs, runById, beforeSend, finish, recover, outbox, ack,
    occupied, available, savedSnapshot }
}
