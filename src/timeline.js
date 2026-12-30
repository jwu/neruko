// A watch is a moving window. Keep the oldest cursor separately so a live
// update cannot move the boundary of a read already in flight.
export function timeline(subscription, history) {
  let value = subscription.value
  let listener, loading, stopped = false

  function publish(next) {
    if (stopped) return
    value = next
    listener?.(value)
  }

  subscription.start(next => {
    if (next.offline || next.epoch !== value.epoch) loading = undefined
    if (next.epoch !== value.epoch) return publish(next)
    // Committed entries are immutable and ordered. Only the tail can grow.
    const last = value.entries.at(-1)?.id
    const fresh = last === undefined ? next.entries : next.entries.filter(entry => entry.id > last)
    publish({ ...next, before: value.before, entries: fresh.length ? value.entries.concat(fresh) : value.entries })
  })

  async function earlier() {
    const { epoch } = value
    let before = value.before
    while (before && !stopped) {
      const page = await history({ before })
      if (stopped || value.offline || value.epoch !== epoch) return value
      if (page.before === before) throw Error('历史游标未前进')
      before = page.before
      // A whole page of hidden records can lie between two visible messages.
      const first = value.entries[0]?.id
      const older = first === undefined ? page.entries : page.entries.filter(entry => entry.id < first)
      if (!older.length && before) continue
      publish({ ...value, before, entries: older.concat(value.entries) })
      break
    }
    return value
  }

  return {
    get value() { return value },
    closed: subscription.closed,
    start(fn) { listener = fn },
    stop() { stopped = true; listener = undefined; return subscription.stop() },
    loadEarlier() {
      if (value.offline || stopped) return Promise.resolve(value)
      if (loading) return loading
      const request = earlier().finally(() => {
        if (loading === request) loading = undefined
      })
      loading = request
      return loading
    },
  }
}
