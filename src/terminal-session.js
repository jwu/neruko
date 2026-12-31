// Keep readline and the screen subscribed while the SDK replaces both views.
export async function terminalSession(observe) {
  const ready = Promise.withResolvers()
  let current = null, lastView, epoch = -1, stopped = false
  function stop() {
    if (stopped) return
    stopped = true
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
      const next = await client[method]()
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
      actions.publish([])
      notifications.publish([])
      conversation.publish({ ...conversation.value, offline: true })
      return
    }
    if (state.client !== current || state.conversation !== lastView) {
      if (state.client !== current) {
        epoch++
        if (current) notifications.publish([])
        current = state.client
        followOptional(current, 'watchActions', actions)
        followOptional(current, 'watchNotifications', notifications)
      }
      lastView = state.conversation
      conversation.publish({ ...lastView, offline: false, epoch })
    }
    if (state.inbox !== inbox.value) inbox.publish(state.inbox)
  })
  watch.closed.then(error => ready.reject(error ?? Error('订阅已关闭')))
  await ready.promise
  return {
    get current() { return current },
    watchConversation: () => conversation,
    watchInbox: () => inbox,
    watchActions: () => actions,
    watchNotifications: () => notifications,
    ackNotifications: ids => current?.ackNotifications(ids),
    async decideAction(id, approve) {
      if (!current) throw Error('连接已断开，请等待重连后再确认')
      return current.decideAction(id, approve)
    },
    async history(params) {
      if (!current) throw Error('连接已断开')
      return current.history(params)
    },
  }
}
