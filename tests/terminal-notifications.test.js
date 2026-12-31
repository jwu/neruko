import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { terminalSession } from '../src/terminal-session.js'
import { runTerminal } from '../src/terminal.js'

function feed(value = []) {
  return { value, start(fn) { this.push = fn }, stop() {} }
}
function report(id, status = 'completed') {
  return { id, reportId: id + 4, project: 'neruko-dev', taskId: 'UI-04、UI-05', status,
    summary: `候选${id}通过，尚未部署。` }
}

async function terminal(t, rows, entries = [], initial = []) {
  const term = process.env.TERM
  process.env.TERM = 'xterm'
  t.after(() => {
    if (term === undefined) delete process.env.TERM
    else process.env.TERM = term
  })
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows })
  let text = '', update
  const lines = [], acks = [], calls = []
  output.on('data', chunk => {
    text += chunk
    for (const [, row, line] of String(chunk).replace(/\x1b\[[\d;]*m/g, '').matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)) {
      // A modal can cover an occupied row. Keep its text and ignore the scrollbar.
      lines[row - 1] = line.replace(/\x1b\[\d+G┃/g, '').split(/\x1b\[\d+G/).at(-1)
    }
  })
  t.mock.getter(process, 'stdin', () => input)
  t.mock.getter(process, 'stdout', () => output)
  t.mock.method(console, 'log', line => { text += line + '\n' })
  const actions = feed(), notices = feed(initial), conversation = { entries, before: null }
  const client = {
    watchActions: () => actions, watchNotifications: () => notices,
    async ackNotifications(ids) { acks.push({ ids, text }) },
    async submit({ text }) { calls.push(text); return {} },
    async decideAction() { calls.push('decide') },
    async call(method) { if (method === 'version') return { commit: null }; calls.push(method) },
  }
  const connect = (source = client, inbox = []) => update({ status: 'connected', client: source, conversation, inbox })
  const session = await terminalSession(fn => {
    update = fn
    connect()
    const { promise, resolve } = Promise.withResolvers()
    return { closed: promise, stop: resolve }
  })
  const done = runTerminal(session, 'chat', [], () => ({ avatarDepth: 24 }))
  t.after(async () => { input.end(); await done })
  await tick()
  await tick()
  return { input, client, notices, actions, lines, acks, calls, connect, done, text: () => text,
    disconnect: () => update({ status: 'disconnected' }) }
}

test('EVT-04 慢验收与待决只展示一次，明确开发未部署，保留多行草稿', async t => {
  const term = await terminal(t, 24)
  term.input.write('前后\x1b[13;2u草稿\x1b[D')
  await tick()
  const item = { ...report(1), reviewed: true, deployment: 'not_deployed', summary: '候选通过' }
  term.notices.push([item])
  await tick()
  term.notices.push([item])
  await tick()
  assert.match(term.text(), /Neruko 验收 · 已完成 · 未部署/)
  assert.equal(term.text().split('候选通过').length, 2)
  term.input.write('原')
  await tick()
  assert.equal(term.lines.at(-4), '> 前后')
  assert.equal(term.lines.at(-3), '  草原稿')
  assert.deepEqual(term.calls, [])
})

test('EVT-04 逐行模式等候验收期间不重复提示待决', async t => {
  const term = await terminal(t)
  term.connect(term.client, [{ id: 5, taskEvent: true }])
  await tick()
  term.notices.push([{ ...report(1, 'decision'), reviewed: true, summary: '确定验收设备' }])
  await tick()
  assert.doesNotMatch(term.text(), /新增 1 件待决/)
  assert.match(term.text(), /待决.*确定验收设备/)
})

test('逐行显示同类 #5 #6、阻塞、失败和决策，保留草稿插入点，待决不重复提醒', async t => {
  const term = await terminal(t, undefined, [], [report(1), report(2)])
  assert.match(term.text(), /#5.*候选1.*\n.*#6.*候选2/)
  assert.match(term.text(), /neruko-dev.*UI-04、UI-05.*已完成/)
  term.input.write('前后\x1b[D')
  term.connect(term.client, [{ id: 9 }])
  term.notices.push([report(3, 'blocked'), report(4, 'failed'), { ...report(5, 'decision'), summary: '需要决定\x1b[2J' }])
  await tick()
  assert.match(term.text(), /阻塞.*\n.*失败.*\n.*待决.*需要决定/)
  assert.doesNotMatch(term.text(), /新增 1 件待决|\x1b\[2J/)
  assert.deepEqual(term.acks.map(a => a.ids), [[1, 2], [3, 4, 5]])
  assert.deepEqual(term.calls, [])
  term.input.write('中\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['前中后'])
})

test('满批只确认当前通知编号，重复帧不重印，没有简报的待决仍提示', async t => {
  const term = await terminal(t)
  const batch = Array.from({ length: 20 }, (_, i) => report(i + 1))
  term.notices.push(batch)
  term.notices.push(batch)
  term.notices.push([report(21, 'decision')])
  term.connect(term.client, [{ id: 25 }, { id: 26 }])
  await tick()
  assert.equal(term.text().match(/尚未部署/g)?.length, 21)
  assert.deepEqual(term.acks[0].ids, batch.map(row => row.id))
  assert.deepEqual(term.acks.at(-1).ids, [21])
  assert.match(term.text(), /新增 1 件待决/)
  assert.deepEqual(term.calls, [])
})

test('矮窗口只确认已出现的简报，上翻补回执', async t => {
  const batch = Array.from({ length: 20 }, (_, i) => report(i + 1))
  const term = await terminal(t, 10, [], batch)
  assert.ok(term.acks[0].ids.includes(20))
  assert.ok(!term.acks[0].ids.includes(1))
  term.input.write('\x1b[1;5H')
  await tick()
  assert.match(term.lines.join('\n'), /#5.*候选1/)
  assert.ok(term.acks.at(-1).ids.includes(1))
})

test('旧连接回执失败，重连只补回执，忽略旧帧，旧 Host 仍可聊天', async t => {
  const term = await terminal(t)
  const original = term.client.ackNotifications
  term.client.ackNotifications = async () => { throw Error('断开') }
  term.notices.push([report(1)])
  await tick()
  term.disconnect()
  term.connect({ ...term.client, watchNotifications: () => feed([report(1), report(2)]), ackNotifications: original })
  await tick()
  term.notices.push([report(3)])
  assert.equal(term.text().match(/候选1/g)?.length, 1)
  assert.match(term.text(), /候选2/)
  assert.doesNotMatch(term.text(), /候选3/)
  assert.deepEqual(term.acks.map(a => a.ids), [[1, 2]])
  term.disconnect()
  term.connect({ ...term.client, watchNotifications: async () => { throw Error('旧 Host') } })
  await tick()
  term.input.write('继续\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['继续'])
})

test('全屏上翻和弹窗期间保留阅读位置、角色和草稿，显示后才回执', async t => {
  const entries = Array.from({ length: 60 }, (_, id) => ({ id, role: 'assistant', text: `记录${id}` }))
  const term = await terminal(t, 24, entries)
  term.input.write('前后\x1b[D\x1b[5~')
  await tick()
  const top = term.lines.slice(0, 3), portrait = term.lines.slice(-7, -4)
  assert.match(top.join(''), /记录/)
  term.notices.push([report(1)])
  await tick()
  assert.deepEqual(term.lines.slice(0, 3), top)
  assert.match(term.lines.join('\n'), /有新消息/)
  assert.deepEqual(term.acks, [])
  term.input.write('\x1b[1;5F')
  await tick()
  assert.match(term.lines.join('\n'), /#5.*候选1/)
  assert.match(term.acks[0].text, /候选1/)
  assert.deepEqual(term.lines.slice(-7, -4), portrait)
  term.actions.push([{ id: 'a', kind: 'send', project: 'demo', address: 'test', text: '模拟', status: 'pending' }])
  await tick()
  term.notices.push([report(2)])
  await tick()
  assert.match(term.lines.join('\n'), /操作确认/)
  assert.equal(term.acks.length, 1)
  term.input.write('\x03')
  await tick()
  assert.match(term.lines.join('\n'), /#6.*候选2/)
  assert.equal(term.lines.at(-3), '> 前后')
  assert.match(term.text(), /\x1b\[22;5H$/)
  assert.deepEqual(term.acks.map(a => a.ids), [[1], [2]])
  assert.deepEqual(term.calls, [])
})
