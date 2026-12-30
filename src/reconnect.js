const transient = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EAGAIN', 'ETIMEDOUT'])

// A pair belongs to a single connection. Buffer changes in the subscription
// handles until both initial views exist, including changes during setup.
async function observePair(client, onState) {
  const views = {}
  function publish() {
    const { conversation, inbox } = views
    if (conversation?.active && inbox?.active)
      onState({ status: 'connected', client, conversation: conversation.value, inbox: inbox.value })
  }
  async function track(name, pending) {
    const handle = await pending
    handle.start(publish)
    views[name] = handle
    publish()
    return handle.closed
  }
  return Promise.race([
    track('conversation', client.watchConversation()),
    track('inbox', client.watchInbox()),
  ])
}

export function observeClient(dial, onState) {
  const controller = new AbortController()
  const { signal } = controller
  let current, wake
  function stop() {
    controller.abort()
    current?.close()
    wake?.()
  }
  async function run() {
    let delay = 100
    while (!signal.aborted) {
      let error
      try {
        current = await dial(signal)
      } catch (cause) {
        if (signal.aborted) return
        if (!transient.has(cause.code)) return cause
        error = cause
      }
      if (current) {
        if (signal.aborted) return current.close()
        try {
          error = await observePair(current, state => {
            delay = 100
            onState(state)
          })
        } catch (cause) {
          error = cause
        }
        const { status } = current
        if (status === 'closed') return
        current.close()
        current = undefined
        if (status !== 'disconnected') return error
      }
      onState({ status: 'disconnected', error })
      if (signal.aborted) return
      await new Promise(resolve => {
        const timer = setTimeout(resolve, delay)
        wake = () => { clearTimeout(timer); resolve() }
      })
      wake = undefined
      delay = Math.min(5000, delay * 2)
    }
  }
  return { stop, closed: run().catch(error => error) }
}
