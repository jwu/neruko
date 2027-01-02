import { taskBlock } from './terminal-brief.ts'

const labels = { completed: '已完成', failed: '失败', blocked: '阻塞', decision: '待决', notice: '提醒' }

function attention(row) {
  if (row.pending?.length || row.summary.startsWith('请你决定。')) return '待决'
  return row.status === 'completed' ? '' : labels[row.status]
}

function brief(row) {
  const { reportId, project, taskId, status, summary, reviewed, deployment } = row
  const release = deployment === 'not_deployed' ? ' · 未部署' : deployment === 'deployed' ? ' · 回报已部署' : ''
  const label = (reviewed ? 'Neruko 验收 · ' : '') + labels[status] + release
  const pending = row.pending?.filter(id => id !== reportId) ?? []
  const extra = pending.length ? ' · 待决 ' + pending.map(id => '#' + id).join('、') : ''
  return `${attention(row) ? '⚠ ' : ''}#${reportId} ${project} ${taskId} · ${label}${extra}  ${summary}`.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ')
}

// Reconcile only the task notices. Keep unrelated command output and the
// original chat position of unchanged entries, including across lost receipts.
export function reconcileBriefs(notices, rows, after) {
  const next = new Map(rows.map(row => [row.key, row]))
  for (let i = notices.length - 1; i >= 0; i--) {
    const item = notices[i]
    if (!item.taskKey) continue
    const row = next.get(item.taskKey)
    if (!row || (row.id !== item.revision && !row.shown)) {
      notices.splice(i, 1)
      continue
    }
    item.revision = row.id
    item.text = taskBlock(row)
    item.notification = row.shown ? undefined : row.id
    next.delete(row.key)
  }
  for (const row of next.values()) notices.push({ after: row.shown ? null : after, taskKey: row.key, revision: row.id,
    notification: row.shown ? undefined : row.id, text: taskBlock(row) })
}

// On restart place read history before the latest exchange. Reanchor items
// whose original message has fallen out of the Host's current history page.
export function anchorBriefs(notices, entries) {
  const ids = new Set(entries.map(entry => entry.id))
  const user = entries.findLastIndex(entry => entry.role === 'user')
  const before = entries[(user < 0 ? entries.length - 1 : user) - 1]?.id
  for (const item of notices) {
    if (!item.taskKey || ids.has(item.after)) continue
    item.after = item.notification ? entries.at(-1)?.id : before
  }
}

export function briefAlert(rows) {
  const alerts = new Map(rows.map(row => [row.id, attention(row)]))
  return ids => [...new Set([...ids].map(id => alerts.get(id)).filter(Boolean))].join('、')
}

export async function subscribeBriefs(client) {
  if (client.watchTaskBriefs) {
    try { return await client.watchTaskBriefs() } catch { /* older Host */ }
  }
  return client.watchNotifications()
}

// The Host replaces the unread batch on every update. Keep display and receipt
// separate so a hidden screen can wait, and a lost receipt can be retried.
export function watchTaskBlocks(client, rl, show) {
  return watchBriefs(client, rl, show, taskBlock)
}

export async function watchBriefs(client, rl, show, format = brief) {
  if (!(client?.watchNotifications || client?.watchTaskBriefs) || !client.ackNotifications) return
  let feed
  try { feed = await subscribeBriefs(client) } catch { return }
  // Session subscriptions share the connection closed by chat's finally block.
  if (!('current' in client)) {
    if (rl.closed) return feed.stop()
    rl.once('close', () => feed.stop())
  }
  if (rl.closed) return
  const displayed = new Set()
  function update(rows) {
    if (rl.closed) return
    const batch = rows?.filter(row => !row.shown).slice(0, 20) ?? []
    const fresh = batch.filter(row => !displayed.has(row.id))
    async function acknowledge(ids = batch.map(row => row.id)) {
      ids = batch.filter(row => ids.includes(row.id) || displayed.has(row.id)).map(row => row.id)
      for (const id of ids) displayed.add(id)
      try { await client.ackNotifications(ids) } catch {
        // Reconnection delivers any unacknowledged ids again.
      }
    }
    show(fresh.map(format), fresh, acknowledge, rows?.filter(row => row.key) ?? [])
    if (batch.length && !fresh.length) acknowledge()
  }
  update(feed.value)
  feed.start(update)
}
