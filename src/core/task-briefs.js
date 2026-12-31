// Read-only projection. Keep the event log, delivery receipts and model history separate.
export function taskBriefs(db, events) {
  const version = db.prepare('SELECT total_changes() AS local, data_version AS remote FROM pragma_data_version')
  const rows = db.prepare(`SELECT n.id,n.reportId,n.project,n.taskId,n.status,n.summary,n.shown,
      e.task,e.state,e.scope AS child,e.payload->>'$.deployment' AS deployment,
      CASE WHEN json_valid(n.identity) THEN json_type(n.identity,'$[1]')='null' ELSE 0 END AS anonymous,
      r.kind='ask' AS pending,r.reply IS NOT NULL AS answered
    FROM notifications n JOIN reports r ON r.id=n.reportId LEFT JOIN scoped_events e ON e.report=r.id
    WHERE (r.reply IS NOT NULL OR e.state IS NULL OR e.state IN ('ready','fallback')
      OR (e.state IN ('queued','running') AND n.status<>'completed')) ORDER BY n.reportId DESC`)
  let previous, snapshot
  return () => {
    const revision = JSON.stringify(version.get())
    if (previous === revision) return snapshot
    const tasks = new Map(), active = new Map(), resolved = new Set()
    for (const { task, state, child, shown, deployment, anonymous, pending, answered, ...row } of rows.iterate()) {
      // A reply must not reveal an earlier failure again. Earlier unanswered
      // questions remain actionable, even if the newest one has been answered.
      const key = JSON.stringify([row.project, task && !anonymous && child !== null ? task : row.reportId, child])
      if (answered) { resolved.add(key); continue }
      if (resolved.has(key) && !pending) continue
      if (task) {
        if (!active.has(task)) active.set(task, events.active(row.reportId))
        if (!active.get(task)) continue
      }
      if (anonymous) row.taskId = '未关联'
      else if (child) row.taskId = child
      else if (task && child === null && !/～|~|至|–|—/.test(row.taskId)) row.taskId = task
      if (!tasks.has(key)) tasks.set(key, { ...row, key, shown: !!shown, pending: [],
        ...(deployment && { deployment }), ...(state === 'ready' && { reviewed: true }) })
      if (pending) tasks.get(key).pending.push(row.reportId)
    }
    // Urgent updates go to the bottom of the live viewport, even during review.
    const entries = [...tasks.values()]
    const urgent = row => row.status !== 'completed' || row.pending.length > 0 || row.summary.startsWith('请你决定。')
    const unread = entries.filter(row => !row.shown).sort((a, b) => Number(urgent(b)) - Number(urgent(a))).slice(0, 20)
    const history = entries.filter(row => row.shown).filter((row, index) => index < 40 || row.pending.length)
    history.reverse().sort((a, b) => Number(!!a.pending.length) - Number(!!b.pending.length))
    snapshot = [...history, ...unread.reverse()]
    previous = revision
    return snapshot
  }
}
