import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '../src/client.ts'
import type { RequestFrame, ResponseFrame } from '../src/protocol.ts'

// Type-check invalid calls without sending them to the Host.
async function checkContract(client: ReturnType<typeof createClient>) {
  const { submissionId } = await client.submit({ text: '问题' })
  const { text } = await client.wait(submissionId)
  const id = await client.call('report', { lead: 'demo', kind: 'ask', body: text })
  await client.call('reply', { id, body: text })
  const conversation = await client.watchConversation()
  if (conversation.value.before) await client.history({ before: conversation.value.before })
  const actions = await client.watchActions()
  actions.start(rows => client.decideAction(rows[0].id, false))
  // @ts-expect-error The Host requires the message body.
  client.call('send', { project: 'demo' })
  // @ts-expect-error Missing required parameters.
  client.call('reply')
  // @ts-expect-error Watch methods return handles through dedicated methods only.
  client.call('watchNotifications')
  // @ts-expect-error The result is a numeric report ID.
  client.decideAction(id, true)
  // @ts-expect-error Only the Host can confirm saved snapshots.
  client.call('confirm', {})
  // @ts-expect-error A conversation snapshot is not an inbox.
  conversation.start(view => view.map(row => row.reply))
}

test('通知订阅与确认请求按帧编号分发，停止时沿用订阅编号', async () => {
  const frames: RequestFrame[] = []
  let receive!: (frame: ResponseFrame) => void
  const client = createClient({
    listen(fn) { receive = fn },
    send(frame) { frames.push(frame) },
    close() {},
  })
  const watching = client.watchNotifications()
  receive({ id: 1, value: [{ id: 7, reportId: 8, project: 'demo', taskId: 'P0', status: 'completed', summary: '完成' }] })
  const watch = await watching
  const ack = client.ackNotifications(watch.value.map(row => row.id))
  receive({ id: 1, value: [] })
  receive({ id: 2, value: 1 })
  assert.equal(await ack, 1)
  assert.deepEqual(watch.value, [])
  watch.stop()
  assert.equal(await watch.closed, undefined)
  assert.deepEqual(frames, [
    { id: 1, method: 'watchNotifications', params: {} },
    { id: 2, method: 'ackNotifications', params: { ids: [7] } },
    { id: 1, method: 'unwatch' },
  ])
  client.close()
})
