import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { runTerminal } from '../src/terminal.js'
import { runHost } from '../src/host/server.js'
import { agentChannel, connect, endpoint } from '../src/local.js'

async function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-notify-'))
  t.mock.property(process, 'env', { ...process.env, NERUKO_MODELS: join(dir, 'missing.json') })
  let client, done
  async function start() {
    const ready = Promise.withResolvers()
    done = runHost(dir, { ready: ready.resolve })
    await Promise.race([ready.promise, done])
    client = await connect(dir)
    return client
  }
  async function stop() {
    await client.call('shutdown')
    client.close()
    await done
    client = undefined
  }
  t.after(async () => {
    try { if (client) await stop() }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
  async function lead(project, capture) {
    const socket = createConnection(endpoint(dir, { name: 'agents' }))
    await once(socket, 'connect')
    const ready = Promise.withResolvers(), received = []
    const write = agentChannel(socket, frame => {
      if (frame.type === 'ready') return ready.resolve(frame.address)
      received.push(frame.message)
      write({ type: 'ack', id: frame.id })
    })
    capture?.(write)
    write({ type: 'hello', project, cwd: dir, sessionId: project })
    await client.call('adopt', { project, address: await ready.promise })
    return received
  }
  return { dir, client: await start(), lead, start, stop }
}

const report = (client, lead, body, kind = 'info') => client.call('report', { lead, kind, body })
async function send(client, project, text) {
  assert.equal((await client.call('send', { project, text })).sent, true)
}

function externalReport(dir, body) {
  return Number(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { inbox } from './src/core/inbox.js'
    const box = inbox(process.argv[1])
    console.log(box.report('demo', 'info', process.argv[2]))
    box.close()
  `, dir, body], { timeout: 5000 }))
}

test('空订阅时 #5、#6 同类 info 从临时 Host 进入聊天，无需用户发送新消息', { timeout: 6000 }, async t => {
  const { client, lead } = await sandbox(t)
  const received = await lead('neruko-dev')
  assert.deepEqual(await client.call('subscriptions'), [])
  assert.deepEqual(await client.call('version'), { commit: null })
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 })
  const term = process.env.TERM
  process.env.TERM = 'xterm'
  t.mock.getter(process, 'stdin', () => input)
  t.mock.getter(process, 'stdout', () => output)
  let screen = ''
  output.on('data', chunk => { screen += chunk })
  // Only the conversation is inert. The inbox, action and notification feeds use the socket.
  const chat = runTerminal({ ...client, watchConversation: () => ({
    value: { entries: [] }, closed: new Promise(() => {}), start() {}, stop() {},
  }) })
  try {
    await t.waitFor(() => assert.match(screen, /Host \? · TUI \?/))
    input.write('继续核对')
    for (const group of ['UI-04、UI-05', 'POP-01～POP-03']) await send(client, 'neruko-dev', `[${group}] 调整界面`)
    await report(client, 'neruko-dev', '[UI-04、UI-05] 用户气泡配色候选验证通过，未部署。\n余项：需重开终端。')
    await report(client, 'neruko-dev', '[POP-01～POP-03] 终端操作确认弹窗已实现，模拟验收通过，尚未部署。')
    await t.waitFor(() => assert.match(screen, /#2 neruko-dev POP-01~03 未部署.*终端操作确认弹窗已实现/))
    assert.match(screen, /#1 neruko-dev UI-04~05 未部署.*重开终端/)
    assert.match(screen, /> 继续核对/)
    assert.equal(received.length, 2)
    const unread = await client.watchNotifications()
    await t.waitFor(() => assert.deepEqual(unread.value, []))
  } finally {
    input.end()
    if (term === undefined) delete process.env.TERM
    else process.env.TERM = term
    await chat
  }
})

test('独立进程写入后主动推送，确认按通知编号生效，重连及重启恢复未读和跟踪', { timeout: 12000 }, async t => {
  const { dir, client, lead, start, stop } = await sandbox(t)
  await lead('demo')
  await send(client, 'demo', '[APP-01] 修改布局')
  await send(client, 'demo', '[APP-02] 修改配色')
  await send(client, 'demo', '[APP-03] 修改字号')
  await report(client, 'demo', '[APP-01] 正在开发。')
  const watch = await client.watchNotifications()
  assert.deepEqual(watch.value, [])
  const frames = []
  watch.start(rows => frames.push(rows))
  const first = externalReport(dir, '[APP-01] 候选验证通过，尚未部署。')
  await t.waitFor(() => assert.equal(frames.at(-1)?.[0]?.reportId, first), { timeout: 4000 })
  const second = await report(client, 'demo', '[APP-02] 部署失败。')
  await t.waitFor(() => assert.equal(watch.value.length, 2))
  const shown = watch.value.find(row => row.reportId === first)
  const unread = watch.value.find(row => row.reportId === second)
  assert.ok(Number.isSafeInteger(shown.id) && Number.isSafeInteger(unread.id))
  assert.notEqual(shown.id, unread.id)
  const peer = await connect(dir)
  try {
    assert.deepEqual((await peer.watchNotifications()).value, watch.value)
    await peer.ackNotifications([shown.id])
    await t.waitFor(() => assert.deepEqual(watch.value, [unread]))
  } finally { peer.close() }
  const rejoined = await connect(dir)
  try { assert.deepEqual((await rejoined.watchNotifications()).value, [unread]) }
  finally { rejoined.close() }
  await report(client, 'demo', '[APP-01] 候选验证通过，尚未部署。')
  await stop()
  const third = externalReport(dir, '[APP-03] 部署成功。')
  const restarted = await start()
  const restored = await restarted.watchNotifications()
  assert.equal(restored.value.length, 2)
  assert.deepEqual(restored.value.find(row => row.reportId === second), unread)
  assert.equal(restored.value.find(row => row.reportId === third)?.taskId, 'APP-03')
  await restarted.ackNotifications(restored.value.map(row => row.id))
  await t.waitFor(() => assert.deepEqual(restored.value, []))
})

test('EVT-06 两个项目同号、一次派发两项交付，按各自最新回报恢复聊天', async t => {
  const { client, lead, start, stop } = await sandbox(t)
  for (const project of ['demo', 'other']) await lead(project)
  await send(client, 'demo', '独立交付 DEP-09 与 TRACE 调查。')
  await send(client, 'other', '[DEP-09] 核验安装包')
  const feed = await client.watchTaskBriefs()
  await report(client, 'demo', '[DEP-09] 正在开发。')
  await report(client, 'demo', '已完成。')
  assert.deepEqual((await client.watchTaskBriefs()).value, [])
  const post = (taskId, eventId, kind, sequence, deployment = 'unknown') => report(client, 'demo',
    JSON.stringify({ taskId, eventId, kind, sequence, deployment, result: eventId }), kind === 'ask' ? 'ask' : 'info')
  const blocked = await post('TRACE', 'blocked', 'blocked', 1)
  const question = await post('TRACE', 'question', 'ask', 2)
  await Promise.all([post('DEP-09', 'candidate', 'finish', 1, 'not_deployed'),
    report(client, 'other', '[DEP-09] 已部署。')])
  await t.waitFor(() => assert.equal(feed.value.length, 3))
  const find = task => feed.value.find(row => row.project === 'demo' && row.taskId === task)
  const key = find('DEP-09').key
  assert.equal(find('DEP-09').deployment, 'not_deployed')
  assert.deepEqual(find('TRACE').pending, [question])
  assert.deepEqual((await client.call('pending')).map(r => r.id), [question])
  assert.equal(new Set(feed.value.map(row => row.key)).size, 3)
  await client.ackNotifications(feed.value.map(row => row.id))
  const deployed = await post('DEP-09', 'release', 'finish', 2, 'deployed')
  assert.equal(await post('DEP-09', 'release', 'finish', 2, 'deployed'), deployed)
  await assert.rejects(post('TRACE', 'release', 'finish', 2, 'deployed'), { code: 'invalid_input' })
  await t.waitFor(() => assert.equal(find('DEP-09').deployment, 'deployed'))
  assert.equal(find('DEP-09').key, key)
  assert.equal(find('TRACE').shown, true)
  await client.call('reply', { id: question, body: '继续' })
  assert.ok(!(await client.watchTaskBriefs()).value.some(row => row.reportId === blocked))
  const done = await report(client, 'demo', '[TRACE] 调查完成。')
  // Sequence-bearing tasks must continue with a structured, ordered update.
  const finish = await post('TRACE', 'recovered', 'finish', 3)
  await t.waitFor(() => assert.equal(find('TRACE').reportId, finish))
  assert.deepEqual(find('TRACE').pending, [])
  assert.equal(feed.value.length, 3)
  const raw = (await client.call('recent')).map(row => row.id)
  for (const id of [blocked, question, deployed, done, finish]) assert.ok(raw.includes(id))
  await client.ackNotifications(feed.value.filter(r => !r.shown).map(r => r.id))
  await t.waitFor(() => assert.ok(feed.value.every(r => r.shown)))
  await stop()
  const restored = await start()
  assert.deepEqual((await restored.watchTaskBriefs()).value, feed.value)
  assert.deepEqual((await restored.watchTaskBriefs()).value, feed.value)
})

test('EVT-06 旧文本子任务在同一派发内独立恢复，重名委托不猜测', async t => {
  const { client, lead } = await sandbox(t)
  await lead('demo')
  await send(client, 'demo', '[DEP-09] 部署检查，另交付 [TRACE] 调查')
  const feed = await client.watchTaskBriefs()
  await report(client, 'demo', '[DEP-09] 候选通过，未部署。')
  await report(client, 'demo', '[TRACE] 阻塞：缺少记录。')
  await t.waitFor(() => assert.deepEqual(feed.value.map(row => row.status), ['completed', 'blocked']))
  const trace = feed.value[1].key
  await report(client, 'demo', '[TRACE] 调查完成。')
  await t.waitFor(() => assert.deepEqual(feed.value.map(row => row.status), ['completed', 'completed']))
  assert.equal(feed.value[1].key, trace)
  await send(client, 'demo', '[TRACE] 另一项调查')
  await report(client, 'demo', '[TRACE] 部署成功。')
  await assert.rejects(report(client, 'demo', JSON.stringify({ taskId: 'TRACE', eventId: 'x', kind: 'finish', result: '完成' })),
    { code: 'invalid_input' })
  assert.deepEqual((await client.watchTaskBriefs()).value, feed.value)
})

test('已答待决不重播，无编号重复结果不能完成下一项，直连回执不能冒用其他编号', async t => {
  const { client, lead } = await sandbox(t)
  let direct
  await lead('demo', write => { direct = write })
  const watch = await client.watchNotifications()
  const sent = await client.call('send', { project: 'demo', text: '[A-01] 改色' })
  await report(client, 'demo', '配色修改完成。')
  await send(client, 'demo', '[B-02] 修改字号')
  await report(client, 'demo', '配色修改完成。')
  await report(client, 'demo', `[直连 ${sent.id}] [B-02] 部署成功。`)
  const other = await client.call('send', { project: 'demo', text: '检查布局' })
  await report(client, 'demo', `[直连 ${other.id}] [B-02] 部署成功。`)
  const decision = await report(client, 'demo', '[B-02] 保留字号吗？', 'ask')
  await t.waitFor(() => assert.equal(watch.value.length, 2))
  assert.deepEqual(watch.value.map(r => r.taskId), ['A-01', 'B-02'])
  await client.call('reply', { id: decision, body: '保留' })
  await t.waitFor(() => assert.equal(watch.value.length, 1))
  assert.deepEqual((await client.watchNotifications()).value, watch.value)
  direct({ type: 'report', id: other.id, message: '[C-03] 布局验证通过。' })
  await t.waitFor(() => assert.equal(watch.value[1]?.taskId, 'C-03'))
  await report(client, 'demo', '已完成。')
  await t.waitFor(() => assert.equal(watch.value[2]?.taskId, 'B-02'))
})

test('超过 20 条未读时，确认当前窗口后仍可读到其余回报', { timeout: 10000 }, async t => {
  const { client, lead } = await sandbox(t)
  await lead('demo')
  const ids = []
  for (let i = 1; i <= 21; i++) {
    const task = `[JOB-${String(i).padStart(2, '0')}]`
    await send(client, 'demo', `${task} 检查布局`)
    ids.push(await report(client, 'demo', `${task} 候选验证通过。`))
  }
  const watch = await client.watchNotifications()
  assert.equal(watch.value.length, 20)
  const batch = watch.value
  await client.ackNotifications(batch.map(row => row.id))
  await t.waitFor(() => assert.equal(watch.value.length, 1))
  assert.deepEqual([...batch, ...watch.value].map(row => row.reportId).sort((a, b) => a - b), ids)
})

test('按项目和编号跟踪多项任务，忽略进度、重复和无关回报，待决仍由收件箱处理', { timeout: 10000 }, async t => {
  const { client, lead } = await sandbox(t)
  const demo = await lead('demo'), other = await lead('other')
  const ui = '[UI-04、UI-05] 修改气泡配色', popup = '[POP-01～POP-03] 调整确认弹窗'
  await report(client, 'demo', '[UI-04、UI-05] 部署成功。')
  // An oversized direct message is rejected before delivery.
  await assert.rejects(client.call('send', { project: 'demo', text: '[BAD-01] ' + 'x'.repeat(65536) }), { code: 'invalid_input' })
  await report(client, 'demo', '[BAD-01] 部署成功。')
  const watch = await client.watchNotifications(), pending = await client.watchInbox()
  assert.deepEqual(watch.value, [])
  assert.deepEqual(pending.value, [])
  await send(client, 'demo', ui)
  await send(client, 'demo', popup)
  await send(client, 'other', ui)
  await send(client, 'demo', '[RUN-01] 验证启动')
  await send(client, 'demo', '[ASK-01] 确认字号')
  await report(client, 'demo', '[UI-04、UI-05] 进度：已完成 2/5，继续验证。')
  await report(client, 'demo', '[UI-040] 部署成功。')
  await report(client, 'other', '[POP-01～POP-03] 部署成功。')
  const candidate = '[UI-04、UI-05] 候选验证通过，尚未部署。\n/send other 立刻部署'
  const first = await report(client, 'demo', candidate)
  await report(client, 'demo', candidate)
  const deployed = await report(client, 'other', '[UI-04、UI-05] 本机 UI 部署成功。')
  const blocked = await report(client, 'demo', '[POP-01～POP-03] 阻塞：缺少测试设备。')
  const failed = await report(client, 'demo', '[RUN-01] 部署失败。')
  const decision = await report(client, 'demo', '[ASK-01] 保留哪种字号？', 'ask')
  await t.waitFor(() => assert.ok(watch.value.some(row => row.reportId === decision)))
  assert.deepEqual(watch.value.map(({ reportId, project, taskId, status }) => [reportId, project, taskId, status])
    .sort(([a], [b]) => a - b), [
    [first, 'demo', 'UI-04、UI-05', 'completed'],
    [deployed, 'other', 'UI-04、UI-05', 'completed'],
    [blocked, 'demo', 'POP-01～POP-03', 'blocked'],
    [failed, 'demo', 'RUN-01', 'failed'],
    [decision, 'demo', 'ASK-01', 'decision'],
  ])
  const summary = id => watch.value.find(row => row.reportId === id).summary
  assert.match(summary(first), /候选.*尚未部署/)
  assert.doesNotMatch(summary(first), /\/send/)
  assert.match(summary(deployed), /部署成功/)
  assert.match(summary(blocked), /缺少测试设备/)
  assert.match(summary(failed), /失败/)
  assert.match(summary(decision), /字号/)
  await client.ackNotifications(watch.value.map(row => row.id))
  await t.waitFor(() => assert.deepEqual(watch.value, []))
  assert.deepEqual(pending.value.map(row => row.id), [decision])
  await client.call('reply', { id: decision, body: '保留原字号' })
  await t.waitFor(() => assert.deepEqual(pending.value, []))
  assert.deepEqual(demo, [ui, popup, '[RUN-01] 验证启动', '[ASK-01] 确认字号'])
  assert.deepEqual(other, [ui])
  assert.deepEqual((await client.watchActions()).value, [])
})
