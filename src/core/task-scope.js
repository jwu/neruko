// Older origins store numeric labels only. Supplement them for grouping
// without adding new aliases to the persisted lookup or dispatch authority.
export function scopeLabels(labels, request) {
  const ids = new Set(labels)
  for (const match of request.matchAll(/(?:[【\[]([A-Z][A-Z0-9_]{2,31})[】\]]|(?<![\w-])([A-Z][A-Z0-9_]{2,31})\s*调查)/g)) {
    if (ids.size >= 200) break
    ids.add(match[1] ?? match[2])
  }
  return [...ids]
}

// Only a leading identifier or list can name the deliverable. Later mentions
// may describe dependencies, evidence or the version being deployed.
export function leadingLabels(text) {
  const title = text.trimStart().replace(/^[【\[](?:任务 )?[a-f0-9-]{36}[】\]]\s*/, '')
  const normalized = title.replace(/[ \t]+/g, ' ').replace(/ ?([、,，]) ?/g, '$1')
  const head = normalized.match(/^[【\[]([^】\]\n]{1,180})[】\]]/)?.[1] ?? normalized.split(/[\s:：。；！!?？]/, 1)[0]
  const ids = head.split(/\s*[、,，]\s*/)
  return ids.every(id => /^(?:[A-Z][A-Z0-9]{0,19}-\d{1,8}|[A-Z][A-Z0-9_]{2,31})$/.test(id)) ? ids : []
}

// Empty string is a single dispatch. Null means a multi-item dispatch without
// a reliable child; the caller keeps each such report independent.
export function taskScope(labels, original, result) {
  const ids = leadingLabels(result)
  if (labels.includes(original)) {
    if (ids.length && ids.some(id => id !== original) &&
        (ids.some(id => labels.includes(id) || /-\d+$/.test(id)) || /^[【\[]/.test(result.trimStart()))) return null
    return labels.length < 2 ? '' : original
  }
  if (labels.length < 2) return ''
  if (!ids.length || !ids.every(id => labels.includes(id))) return null
  return labels.filter(id => ids.includes(id)).join('、')
}

// Both pre-upgrade and new events use the same derivation. Keep payloads and
// original reports byte-for-byte intact, including the retry comparison.
export function installTaskScopes(db) {
  db.function('task_scope', { deterministic: true }, (labels, request, original, result) =>
    taskScope(scopeLabels(JSON.parse(labels), request), original, result ?? ''))
  db.exec(`CREATE TEMP VIEW scoped_events AS SELECT e.*,
    CASE WHEN (CASE WHEN json_valid(n.identity) THEN json_type(n.identity,'$[1]')='null' END) THEN NULL
      ELSE task_scope(o.labels, o.request, CASE WHEN json_valid(r.body) THEN r.body->>'$.taskId' END,
        e.payload->>'$.result') END AS scope
    FROM task_events e JOIN reports r ON r.id=e.report JOIN task_origins o ON o.task=e.task AND o.project=e.project
    LEFT JOIN notifications n ON n.reportId=e.report`)
}
