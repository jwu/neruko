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
      publish(next) {
        value = next
        listener?.(value)
      },
    }
  }
  const conversation = subscription({ entries: [], before: null, offline: true, epoch })
  const inbox = subscription([])
  const watch = observe(state => {
    if (stopped) return
    ready.resolve()
    if (state.status === 'disconnected') {
      if (!current) return
      current = null
      conversation.publish({ ...conversation.value, offline: true })
      return
    }
    if (state.client !== current || state.conversation !== lastView) {
      if (state.client !== current) epoch++
      current = state.client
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
    async history(params) {
      if (!current) throw Error('连接已断开')
      return current.history(params)
    },
  }
}
