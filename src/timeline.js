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
    // Committed entries are immutable and ordered. Only the tail can grow.
    const last = value.entries.at(-1)?.id
    const fresh = last === undefined ? next.entries : next.entries.filter(entry => entry.id > last)
    publish({ ...next, before: value.before, entries: fresh.length ? value.entries.concat(fresh) : value.entries })
  })

  async function earlier() {
    let before = value.before
    while (before && !stopped) {
      const page = await history({ before })
      if (page.before === before) throw Error('历史游标未前进')
      before = page.before
      // A whole page of hidden records can lie between two visible messages.
      if (!page.entries.length && before) continue
      publish({ ...value, before, entries: page.entries.concat(value.entries) })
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
      loading ??= earlier().finally(() => { loading = undefined })
      return loading
    },
  }
}
