import type { CallArgs, Operations, RequestFrame, ResponseFrame, ResponseValue, Views } from './protocol.ts'

export type Transport = {
  listen(receive: (frame: ResponseFrame) => void, end: (error: Error) => void): void
  send(frame: RequestFrame): void
  close(): void
}
export type Subscription<T> = {
  value: T
  start(listener: (value: T) => void): void
  readonly active: boolean
  stop(): void
  // A listener can throw any JS value, which is passed through unchanged.
  readonly closed: Promise<unknown>
}
type Pending = {
  watch: boolean
  fail(error: Error, disconnected?: boolean): void
  receive(value: ResponseValue): void
}

// Transport-independent client. Each subscription delivers complete, replaceable views.
export function createClient(transport: Transport) {
  let next = 0
  const pending = new Map<number, Pending>()
  let failure: Error | undefined, closed = false
  function end(error: Error) {
    if (failure) return
    failure = error
    for (const request of pending.values()) request.fail(error, true)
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

  // The Host echoes only the frame ID. The pending request determines the reply type.
  function request<M extends keyof Views>(method: M, params: Record<string, never>, watch: true): Promise<Subscription<Views[M]>>
  function request(method: keyof Operations, params?: Operations[keyof Operations][0]): Promise<Operations[keyof Operations][1]>
  function request(method: keyof Operations | keyof Views, params: Operations[keyof Operations][0] = {}, watch = false) {
    if (failure) return Promise.reject(failure)
    const id = ++next
    return new Promise<ResponseValue | Subscription<ResponseValue>>((resolve, reject) => {
      let handle: Subscription<ResponseValue> | undefined
      let listener: ((value: ResponseValue) => void) | undefined
      let finish: (error?: unknown) => void
      const stop = (error?: unknown) => {
        if (!pending.delete(id)) return
        finish(error)
        if (!failure) transport.send({ id, method: 'unwatch' })
      }
      const frame = { id, method, params } as RequestFrame
      const requestId = frame.method === 'submit' ? frame.params?.requestId : undefined
      pending.set(id, {
        watch,
        fail(error, disconnected) {
          if (handle) return finish(error)
          if (disconnected && ['submit', 'start', 'send', 'terminalAction', 'decideAction', 'runNow',
              'decideManagement', 'recordProject', 'enableDaily', 'disableDaily'].includes(method)) {
            const check = method === 'runNow' ? '请先查看 runs，勿重复执行' : ['decideManagement', 'recordProject', 'enableDaily', 'disableDaily'].includes(method)
              ? '请先查看 projects、plans 和 runs' : '请核对后再试'
            const unknown = Error(`${method} 结果未知，${check}`, { cause: error })
            if (method === 'submit') Object.assign(unknown, { requestId })
            reject(Object.assign(unknown, { code: 'outcome_unknown', method, frameId: id }))
          } else reject(error)
        },
        receive(value) {
          if (!watch) return resolve(value)
          if (!handle) {
            handle = {
              value,
              start(fn) {
                listener = fn
                if (handle && handle.value !== value) listener(handle.value)
              },
              get active() { return pending.has(id) },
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
      try { transport.send(frame) }
      catch (error) { pending.delete(id); reject(error) }
    })
  }
  function call<M extends keyof Operations>(method: M, ...args: CallArgs<M>): Promise<Operations[M][1]>
  function call(method: keyof Operations, params?: Operations[keyof Operations][0]) {
    if (['unwatch', 'watchInbox', 'watchConversation', 'watchActions', 'watchNotifications', 'watchTaskBriefs'].includes(method))
      return Promise.reject(Error('请使用客户端的订阅方法与订阅句柄'))
    return request(method, params)
  }
  function history(query: Operations['history'][0]) {
    // JS callers may omit the query. Leave invalid cursors for the Host to reject.
    const { limit = 50 } = query === undefined ? {} : query
    return call('history', { before: query?.before, limit })
  }
  return {
    call,
    submit: ({ text, requestId = globalThis.crypto.randomUUID() }: { text: string, requestId?: string }) => call('submit', { text, requestId }),
    wait: (submissionId: number) => call('wait', { submissionId }),
    history,
    watchConversation: () => request('watchConversation', {}, true),
    watchInbox: () => request('watchInbox', {}, true),
    watchTaskBriefs: () => request('watchTaskBriefs', {}, true),
    watchNotifications: () => request('watchNotifications', {}, true),
    ackNotifications: (ids: number[]) => call('ackNotifications', { ids }),
    watchActions: () => request('watchActions', {}, true),
    decideAction: (id: string, approve: boolean) => call('decideAction', { id, approve }),
    abortConversation: () => call('abortConversation'),
    get status(): 'closed' | 'disconnected' | 'connected' { return closed ? 'closed' : failure ? 'disconnected' : 'connected' },
    close() {
      if (closed) return
      closed = true
      end(Error('客户端已关闭'))
      transport.close()
    },
  }
}
