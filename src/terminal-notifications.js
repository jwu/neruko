const labels = { completed: '已完成', failed: '失败', blocked: '阻塞', decision: '待决' }

function brief({ reportId, project, taskId, status, summary, reviewed, deployment }) {
  const release = deployment === 'not_deployed' ? ' · 未部署' : deployment === 'deployed' ? ' · 回报已部署' : ''
  const label = reviewed ? 'Neruko 验收 · ' + labels[status] + release : labels[status]
  return `#${reportId} ${project} ${taskId} · ${label}  ${summary}`.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ')
}

// The Host replaces the unread batch on every update. Keep display and receipt
// separate so a hidden screen can wait, and a lost receipt can be retried.
export async function watchBriefs(client, rl, show) {
  if (!client?.watchNotifications || !client.ackNotifications) return
  let feed
  try { feed = await client.watchNotifications() } catch { return }
  // Session subscriptions share the connection closed by chat's finally block.
  if (!('current' in client)) {
    if (rl.closed) return feed.stop()
    rl.once('close', () => feed.stop())
  }
  if (rl.closed) return
  const displayed = new Set()
  function update(rows) {
    if (rl.closed) return
    const batch = rows?.slice(0, 20) ?? []
    const fresh = batch.filter(row => !displayed.has(row.id))
    async function acknowledge(ids = batch.map(row => row.id)) {
      ids = batch.filter(row => ids.includes(row.id) || displayed.has(row.id)).map(row => row.id)
      for (const id of ids) displayed.add(id)
      try { await client.ackNotifications(ids) } catch {
        // Reconnection delivers any unacknowledged ids again.
      }
    }
    show(fresh.map(brief), fresh, acknowledge)
    if (batch.length && !fresh.length) acknowledge()
  }
  update(feed.value)
  feed.start(update)
}
