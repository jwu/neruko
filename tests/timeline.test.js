import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { timeline } from '../src/timeline.js'

function entry(id, text = '同一段话') { return { id, role: 'user', text } }
function setup(history) {
  let push
  const subscription = {
    value: { entries: [entry(70), entry(80)], before: 'old', partial: '' },
    start(fn) { push = fn }, stop() {},
  }
  const feed = timeline(subscription, history)
  const ids = () => feed.value.entries.map(item => item.id)
  return { feed, push, ids }
}

test('连续上翻共用请求，跳过隐藏页，晚到的历史不能覆盖实时快照', async () => {
  const calls = []
  const pending = Promise.withResolvers()
  const { feed, push, ids } = setup(({ before }) => {
    calls.push(before)
    if (before === 'old') return { entries: [], before: 'older' }
    return pending.promise
  })
  const loading = feed.loadEarlier()
  assert.equal(feed.loadEarlier(), loading)
  await setImmediate()
  assert.deepEqual(calls, ['old', 'older'])
  push({ entries: [entry(80), entry(101)], before: 'new', partial: '继续', queued: 2 })
  pending.resolve({ entries: [entry(7), entry(10)], before: null })
  const merged = await loading
  assert.deepEqual(ids(), [7, 10, 70, 80, 101])
  assert.equal(merged.partial, '继续')
  assert.equal(merged.queued, 2)
  assert.equal(merged.before, null)
  await feed.loadEarlier()
  assert.equal(calls.length, 2)
})

test('断线保留已读历史，重连独立补页并丢弃旧请求及重叠消息', async () => {
  const old = Promise.withResolvers(), current = Promise.withResolvers()
  const calls = []
  const { feed, push, ids } = setup(({ before }) => {
    calls.push(before)
    if (before === 'old') return old.promise
    if (before === 'first') return { entries: [entry(150)], before: 'second' }
    return current.promise
  })
  const stale = feed.loadEarlier()
  push({ entries: [entry(80)], before: 'ignored', offline: true })
  assert.notEqual(feed.loadEarlier(), stale)
  assert.deepEqual(ids(), [70, 80])
  push({ epoch: 1, entries: [entry(150)], before: 'first' })
  const loading = feed.loadEarlier()
  await setImmediate()
  old.resolve({ entries: [entry(7)], before: null })
  await stale
  assert.equal(feed.loadEarlier(), loading)
  assert.deepEqual(ids(), [150])
  push({ epoch: 1, entries: [entry(150), entry(160)], before: 'new' })
  current.resolve({ entries: [entry(130), entry(150)], before: null })
  await loading
  assert.deepEqual(calls, ['old', 'first', 'second'])
  assert.deepEqual(ids(), [130, 150, 160])
})

test('分页失败可重试，关闭后丢弃迟到的结果', async () => {
  let calls = 0
  const pending = Promise.withResolvers()
  const { feed, ids } = setup(() => {
    if (!calls++) throw Error('暂不可用')
    return pending.promise
  })
  await assert.rejects(feed.loadEarlier(), /暂不可用/)
  assert.equal(feed.value.before, 'old')
  const loading = feed.loadEarlier()
  await setImmediate()
  feed.stop()
  pending.resolve({ entries: [entry(10)], before: null })
  await loading
  assert.deepEqual(ids(), [70, 80])
})
