import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openActions } from '../src/host/actions.ts'
import { runHost } from '../src/host/server.js'
import { connect } from '../src/local.js'

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-decisions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('待确认内容由 Host 保存，崩溃后只恢复状态，不重试结果未知的操作', async t => {
  const dir = directory(t)
  const snapshot = { kind: 'send', project: 'demo', address: 't1', machine: 'local', cwd: '/repo',
    text: '请检查', previous: null, createdMs: 123 }
  let calls = 0
  const execute = { prepare: () => snapshot, confirm: () => { calls++ } }
  let queue = openActions(dir, execute)
  const row = await queue.terminal(snapshot)
  assert.equal(row.status, 'pending')
  assert.ok(!('createdMs' in row))
  assert.equal((await queue.terminal(snapshot)).id, row.id)
  assert.deepEqual(Object.keys(queue.model).sort(), ['begin', 'lead', 'list', 'propose', 'stop'])
  queue.close()
  queue = openActions(dir, execute)
  assert.deepEqual(queue.model.list(), [row])
  queue.close()
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'))
  db.exec("UPDATE action_requests SET status='running'")
  db.close()
  queue = openActions(dir, execute)
  try {
    assert.equal(queue.model.list()[0].status, 'unknown')
    await assert.rejects(queue.decide({ id: row.id, approve: true }), { code: 'not_pending' })
    assert.equal(calls, 0)
  } finally { queue.close() }
})

test('自然语言提议经两端核对，取消不写入，同时批准只发送一次，目标变化不执行', { timeout: 20000 }, async t => {
  const dir = directory(t)
  const env = { ...process.env }
  const project = 'demo', address = 't1', text = '第一行\n删除历史记录。'
  const adopt = { kind: 'adopt', project, address }
  const send = { kind: 'send', project, text }
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const last = JSON.parse(body).messages.at(-1)
    const args = last.role === 'user' && (last.content.includes('绑定') ? adopt :
      last.content.startsWith('让 demo') ? { ...send, text: last.content.slice(7) } : send)
    const delta = args ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`,
      type: 'function', function: { name: 'propose', arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: '请核对' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', model: 'mock', created: 1,
      choices: [{ index: 0, delta, finish_reason: args ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => {
    model.close()
    for (const key of ['PATH', 'NERUKO_MODELS', 'NERUKO_MODEL']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  const models = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(models, JSON.stringify({ providers: { magpie } }))
  Object.assign(process.env, { PATH: dir, NERUKO_MODELS: models, NERUKO_MODEL: 'mock' })
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2)
const pi = { address: 't1', cwd: '/demo', foreground: { cwd: '/demo' }, state: 'live', agent: 'pi',
  created_ms: fs.existsSync(__dirname + '/changed') ? 2 : 1 }
if (args[0] === 'get' && fs.existsSync(__dirname + '/hold')) {
  const count = __dirname + '/gets'
  fs.appendFileSync(count, '.')
  if (fs.statSync(count).size === 2) {
    const until = Date.now() + 4000
    while (!fs.existsSync(__dirname + '/resume') && Date.now() < until)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
if (args[0] === 'send') fs.appendFileSync(__dirname + '/sent', JSON.stringify(args) + '\\n')
console.log(JSON.stringify(args[0] === 'ls' ? { terminals: [pi] } : args[0] === 'send' ? { sent: true } : pi))`, { mode: 0o700 })
  const ready = Promise.withResolvers()
  const done = runHost(dir, { ready: ready.resolve })
  await Promise.race([ready.promise, done])
  const a = await connect(dir), b = await connect(dir)
  t.after(async () => { await a.call('shutdown'); a.close(); b.close(); await done })
  const left = await a.watchActions(), right = await b.watchActions()
  const ask = async text => {
    const { submissionId } = await a.submit({ text })
    await a.wait(submissionId)
    await t.waitFor(() => assert.equal(right.value.at(-1)?.status, 'pending'), { timeout: 3000 })
    assert.deepEqual(left.value, right.value)
    return left.value.at(-1)
  }
  const first = await ask('请绑定 demo')
  assert.equal(first.address, address)
  assert.deepEqual(await a.call('projects'), [])
  await assert.rejects(a.call('decideAction', { id: first.id, approve: true, address: 't2' }), { code: 'invalid_input' })
  assert.equal((await b.decideAction(first.id, false)).status, 'cancelled')
  await assert.rejects(a.decideAction(first.id, true), { code: 'not_pending' })
  assert.deepEqual(await a.call('projects'), [])
  const second = await ask('确认绑定 demo')
  assert.equal((await a.decideAction(second.id, true)).status, 'done')
  assert.equal((await a.call('projects'))[0].address, address)
  const message = await ask('请发消息')
  assert.equal(message.text, text)
  assert.equal(existsSync(join(dir, 'sent')), false)
  const decisions = await Promise.allSettled([a.decideAction(message.id, true), b.decideAction(message.id, true)])
  assert.equal(decisions.filter(r => r.value?.status === 'done').length, 1)
  assert.equal(decisions.filter(r => r.reason?.code === 'not_pending').length, 1)
  await t.waitFor(() => assert.equal(right.value.at(-1).status, 'done'))
  const notifications = await a.watchNotifications()
  const report = body => b.call('report', { lead: project, kind: 'info', body })
  await report('已完成。')
  await t.waitFor(() => assert.equal(notifications.value[0]?.taskId, message.id))
  await a.ackNotifications([notifications.value[0].id])
  // Ordinary messages use the body prepared by Neruko.
  const { submissionId } = await a.submit({ text: '让 demo 修复聊天窗口缩放错位' })
  await a.wait(submissionId)
  await t.waitFor(() => assert.equal(right.value.at(-1)?.purpose, 'dispatch'))
  const sent = right.value.at(-1)
  assert.equal(sent.status, 'done')
  assert.equal(sent.taskId, sent.id)
  assert.equal(sent.text, '修复聊天窗口缩放错位')
  assert.ok(sent.userEntry > 0)
  await report(`[任务 ${sent.taskId}] 修复已完成。尚未部署。`)
  await t.waitFor(() => assert.equal(notifications.value[0]?.taskId, sent.id))
  assert.equal(notifications.value.length, 1)
  // Pause the second identity check, after the operation has already been claimed.
  writeFileSync(join(dir, 'hold'), '')
  const active = await a.submit({ text: '让 demo 检查历史滚动' })
  await t.waitFor(() => assert.equal(readFileSync(join(dir, 'gets'), 'utf8'), '..'))
  const stop = b.call('abortConversation')
  await t.waitFor(() => assert.equal(right.value.at(-1)?.stopped, true))
  writeFileSync(join(dir, 'resume'), '')
  await stop
  await a.wait(active.submissionId).catch(() => {})
  await t.waitFor(() => assert.equal(left.value.at(-1)?.status, 'failed'))
  assert.match(left.value.at(-1).result, /停止/)
  const changed = await ask('再发一次')
  writeFileSync(join(dir, 'changed'), '')
  assert.equal((await b.decideAction(changed.id, true)).status, 'failed')
  assert.deepEqual(readFileSync(join(dir, 'sent'), 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    ['send', '--json', '--', address, text], ['send', '--json', '--', address, sent.text],
  ])
})
