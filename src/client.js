// Transport-independent client. Each subscription delivers complete, replaceable views.
export function createClient(transport) {
  let next = 0
  const pending = new Map()
  let failure
  function end(error) {
    failure = error
    for (const request of pending.values()) request.fail(error)
    pending.clear()
  }
  transport.listen(frame => {
    const request = pending.get(frame.id)
    if (!request) return
    if (frame.error) {
      pending.delete(frame.id)
      request.fail(Object.assign(Error(frame.error.message), { code: frame.error.code }))
    } else {
      if (!request.watch) pending.delete(frame.id)
      request.receive(frame.value)
    }
  }, end)

  function request(method, params = {}, watch = false) {
    if (failure) return Promise.reject(failure)
    const id = ++next
    return new Promise((resolve, reject) => {
      let handle, listener, finish
      const stop = error => {
        if (!pending.delete(id)) return
        finish(error)
        if (!failure) transport.send({ id, method: 'unwatch' })
      }
      pending.set(id, {
        watch,
        fail(error) { if (handle) finish(error); else reject(error) },
        receive(value) {
          if (!watch) return resolve(value)
          if (!handle) {
            handle = {
              value,
              start(fn) {
                listener = fn
                if (handle.value !== value) listener(handle.value)
              },
              stop: () => stop(),
              closed: new Promise(done => { finish = done }),
            }
            resolve(handle)
          } else {
            handle.value = value
            try { listener?.(value) } catch (error) { stop(error) }
          }
        },
      })
      try { transport.send({ id, method, params }) }
      catch (error) { pending.delete(id); reject(error) }
    })
  }
  const call = (method, params) => {
    if (['unwatch', 'watchInbox', 'watchConversation'].includes(method))
      return Promise.reject(Error('请使用客户端的订阅方法与订阅句柄'))
    return request(method, params)
  }
  return {
    call,
    submit: ({ text, requestId = globalThis.crypto.randomUUID() }) => call('submit', { text, requestId }),
    wait: submissionId => call('wait', { submissionId }),
    history: ({ before, limit = 50 } = {}) => call('history', { before, limit }),
    watchConversation: () => request('watchConversation', {}, true),
    watchInbox: () => request('watchInbox', {}, true),
    abortConversation: () => call('abortConversation'),
    close() { end(Error('客户端已关闭')); transport.close() },
  }
}
