import { subscribeBriefs } from './terminal-notifications.js'

// Keep one discovery in flight per connection, even if the Host stalls.
function pollAgents(client, publish) {
  let stopped = false
  const timerFor = (fn, ms) => setTimeout(fn, ms).unref()
  let timer = timerFor(refresh, 1000)
  async function refresh() {
    timer = timerFor(() => publish(undefined), 30_000)
    let count
    try {
      const rows = await client.call('discover')
      if (Array.isArray(rows) && rows.every(row => typeof row?.address === 'string' && row.address.trim())) count = rows.length
    } catch {
      // Discovery is optional. An unavailable Host cannot report a reliable zero.
    }
    if (stopped) return
    clearTimeout(timer)
    timer = timerFor(refresh, 30_000)
    publish(count)
  }
  return () => { stopped = true; clearTimeout(timer) }
}

// Keep readline and the screen subscribed while the SDK replaces both views.
export async function terminalSession(observe) {
  const ready = Promise.withResolvers()
  let current = null, lastView, epoch = -1, stopped = false
  let countAgents = false, stopAgents, agentCount
  function resetAgents() {
    stopAgents?.()
    agentCount = undefined
    if (!countAgents || !current || stopped) return
    stopAgents = pollAgents(current, count => {
      if (agentCount === count) return
      agentCount = count
      conversation.publish({ ...conversation.value, agentCount })
    })
  }
  function stop() {
    if (stopped) return
    stopped = true
    stopAgents?.()
    watch.stop()
  }
  function subscription(value) {
    let listener
    return {
      get value() { return value },
      get closed() { return watch.closed },
      stop,
      start(fn) { listener = fn },
      publish(next, initial = false) {
        value = next
        listener?.(value, initial)
      },
    }
  }
  const conversation = subscription({ entries: [], before: null, offline: true, epoch })
  const inbox = subscription([])
  const actions = subscription([])
  const notifications = subscription([])
  async function followOptional(client, method, target) {
    if (!client[method]) return
    try {
      const next = method === 'watchNotifications' ? await subscribeBriefs(client) : await client[method]()
      if (client !== current || stopped) return next.stop()
      // The first snapshot can arrive after the user has already started typing.
      target.publish(next.value, true)
      next.start(rows => {
        if (client === current && !stopped) target.publish(rows)
      })
    } catch {
      // Older Hosts do not implement this subscription. Never keep a stale offer.
      if (client === current && !stopped) target.publish([])
    }
  }
  const watch = observe(state => {
    if (stopped) return
    ready.resolve()
    if (state.status === 'disconnected') {
      if (!current) return
      current = null
      resetAgents()
      actions.publish([])
      notifications.publish([])
      conversation.publish({ ...conversation.value, offline: true, agentCount })
      return
    }
    if (state.client !== current || state.conversation !== lastView) {
      if (state.client !== current) {
        epoch++
        if (current) notifications.publish([])
        current = state.client
        resetAgents()
        followOptional(current, 'watchActions', actions)
        followOptional(current, 'watchNotifications', notifications)
      }
      lastView = state.conversation
      conversation.publish({ ...lastView, offline: false, epoch, agentCount })
    }
    if (state.inbox !== inbox.value) inbox.publish(state.inbox)
  })
  watch.closed.then(error => ready.reject(error ?? Error('订阅已关闭')))
  await ready.promise
  return {
    get current() { return current },
    watchAgentCount() {
      if (countAgents) return
      countAgents = true
      resetAgents()
    },
    watchConversation: () => conversation,
    watchInbox: () => inbox,
    watchActions: () => actions,
    watchNotifications: () => notifications,
    ackNotifications: ids => current?.ackNotifications(ids),
    async decideAction(id, approve) {
      if (!current) throw Error('连接已断开，请等待重连后再确认')
      const kind = actions.value.find(row => row.id === id)?.kind
      if (['register', 'enableDaily', 'disableDaily', 'runNow'].includes(kind))
        return current.call('decideManagement', { id, approve })
      return current.decideAction(id, approve)
    },
    async history(params) {
      if (!current) throw Error('连接已断开')
      return current.history(params)
    },
  }
}
