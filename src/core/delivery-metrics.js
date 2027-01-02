const minute = 60_000
const active = "('Pending','Processing','Retry')"

// Keep admission proportional to the number of sources, even during a burst.
// The queue is append-only and a report never changes source.
export function installMetrics(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_load (
      source TEXT PRIMARY KEY, active INTEGER DEFAULT 0, rejected INTEGER DEFAULT 0,
      gaps INTEGER DEFAULT 0, lastRejected INTEGER, lastGap INTEGER);
    CREATE TRIGGER IF NOT EXISTS inbox_load_insert AFTER INSERT ON inbox_queue BEGIN
      INSERT INTO inbox_load(source,active) VALUES (NEW.source, NEW.state IN ${active})
      ON CONFLICT(source) DO UPDATE SET active=active+excluded.active;
    END;
    CREATE TRIGGER IF NOT EXISTS inbox_load_update AFTER UPDATE OF state ON inbox_queue
    WHEN (OLD.state IN ${active}) <> (NEW.state IN ${active}) BEGIN
      UPDATE inbox_load SET active=active+CASE WHEN NEW.state IN ${active} THEN 1 ELSE -1 END
      WHERE source=NEW.source;
    END`)
}

export function admit(db, source, now, kind) {
  const { total, local } = db.prepare(`SELECT sum(active) AS total,
    sum(active) FILTER (WHERE source=?) AS local FROM inbox_load`).get(source)
  const reserve = kind === 'ask' ? 100 : 0
  if (local >= 10000 + reserve || total >= 20000 + 2 * reserve)
    throw Object.assign(Error('收件箱已满，请重试'), { code: 'inbox_busy', retryable: true })
}

export function rejected(db, source, now = Date.now()) {
  db.prepare(`INSERT INTO inbox_load(source,rejected,lastRejected) VALUES (?,1,?)
    ON CONFLICT(source) DO UPDATE SET rejected=rejected+1,lastRejected=excluded.lastRejected`).run(source, now)
}

export function gap(db, source, now = Date.now()) {
  db.prepare(`INSERT INTO inbox_load(source,gaps,lastGap) VALUES (?,1,?)
    ON CONFLICT(source) DO UPDATE SET gaps=gaps+1,lastGap=excluded.lastGap`).run(source, now)
}

// Existing action records have no completion timestamp. Leave their time unknown.
export function installActionMetrics(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_sent(action TEXT PRIMARY KEY, source TEXT, sent INTEGER);
    CREATE INDEX IF NOT EXISTS inbox_sent_time ON inbox_sent(sent);
    CREATE TRIGGER IF NOT EXISTS inbox_send_done AFTER UPDATE OF status ON action_requests
    WHEN NEW.status='done' AND OLD.status<>'done' AND json_extract(NEW.snapshot,'$.kind')='send' BEGIN
      INSERT OR IGNORE INTO inbox_sent VALUES(NEW.id,json_extract(NEW.snapshot,'$.project'),
        CAST(unixepoch('subsec')*1000 AS INTEGER));
    END`)
}

function empty() {
  return { states: { Pending: 0, Processing: 0, Processed: 0, Retry: 0, Failed: 0 },
    backlog: 0, oldestWaitMs: 0, lastProcessed: null,
    receivedPerMinute: 0, processedPerMinute: 0, sentPerMinute: 0,
    rejected: 0, lastRejected: null, gaps: 0, lastGap: null, conflicts: 0, unknownReceipts: 0,
    growth: [0, 0, 0] }
}

function finish(row) {
  const { growth, ...stats } = row
  const alert = row.oldestWaitMs >= 5 * minute ? 'overdue' :
    row.backlog && growth.every(delta => delta > 0) ? 'growing' : null
  return { ...stats, alert }
}

export function metrics(db, now = Date.now()) {
  db.exec('SAVEPOINT delivery_metrics')
  try { return snapshot(db, now) }
  finally { db.exec('RELEASE delivery_metrics') }
}

function snapshot(db, now) {
  const global = empty()
  const sources = new Map()
  function record(source, update) {
    if (!sources.has(source)) sources.set(source, { source, ...empty() })
    update(sources.get(source))
    update(global)
  }
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name))
  for (const load of db.prepare('SELECT * FROM inbox_load ORDER BY source').all()) {
    record(load.source, row => {
      row.rejected += load.rejected
      row.gaps += load.gaps
      for (const key of ['lastRejected', 'lastGap'])
        if (load[key] != null && (row[key] == null || load[key] > row[key])) row[key] = load[key]
    })
  }
  const counts = db.prepare(`SELECT source,state,count(*) AS n,min(received) AS oldest,max(processed) AS latest
    FROM inbox_queue GROUP BY source,state`).all()
  for (const { source, state, n, oldest, latest } of counts) {
    record(source, row => {
      row.states[state] += n
      if (state === 'Processed') {
        if (latest != null && (row.lastProcessed == null || latest > row.lastProcessed)) row.lastProcessed = latest
      } else if (state !== 'Failed') {
        row.backlog += n
        row.oldestWaitMs = Math.max(row.oldestWaitMs, now - oldest)
      }
    })
  }
  // Three adjacent windows (start, end], independent of diagnostic polling frequency.
  for (const [time, field, sign] of [['received', 'receivedPerMinute', 1], ['processed', 'processedPerMinute', -1]]) {
    const rates = db.prepare(`SELECT source, CAST((?-${time})/${minute} AS INTEGER) AS bucket, count(*) AS n
      FROM inbox_queue WHERE ${time}>? AND ${time}<=? GROUP BY source,bucket`).all(now, now - 3 * minute, now)
    for (const { source, bucket, n } of rates) record(source, row => {
      if (bucket === 0) row[field] += n
      row.growth[bucket] += sign * n
    })
  }
  if (tables.has('inbox_sent')) {
    const sends = db.prepare(`SELECT source,count(*) AS n FROM inbox_sent
      WHERE sent>? AND sent<=? GROUP BY source`).all(now - minute, now)
    for (const { source, n } of sends) record(source, row => { row.sentPerMinute += n })
  }
  if (tables.has('action_requests')) {
    const unknown = db.prepare(`SELECT json_extract(snapshot,'$.project') AS source,count(*) AS n
      FROM action_requests WHERE status='unknown' GROUP BY source`).all()
    for (const { source, n } of unknown) record(source, row => { row.unknownReceipts += n })
  }
  if (tables.has('delivery_receipts')) {
    const conflicts = db.prepare('SELECT project,sum(conflicts) AS n FROM delivery_receipts GROUP BY project').all()
    for (const { project, n } of conflicts) record(project, row => { row.conflicts += n })
  }
  return { now, windowMs: minute, global: finish(global), sources: Array.from(sources.values(), finish) }
}
