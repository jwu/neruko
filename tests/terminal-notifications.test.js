import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import width from 'string-width'
import { taskBlock } from '../src/terminal-brief.ts'
import { terminalSession } from '../src/terminal-session.js'
import { runTerminal } from '../src/terminal.js'

function feed(value = []) {
  return { value, start(fn) { this.push = fn }, stop() {} }
}
function report(id, status = 'completed') {
  return { id, reportId: id + 4, project: 'neruko-dev', taskId: 'UI-04、UI-05', status,
    summary: `候选${id}通过，尚未部署。` }
}

async function terminal(t, rows, entries = [], initial = [], columns = 100) {
  const term = process.env.TERM
  process.env.TERM = 'xterm'
  t.after(() => {
    if (term === undefined) delete process.env.TERM
    else process.env.TERM = term
  })
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows })
  let text = '', update
  const lines = [], acks = [], calls = []
  output.on('data', chunk => {
    text += chunk
    for (const [, row, line] of String(chunk).replace(/\x1b\[[\d;]*m/g, '').matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)) {
      // A modal can cover an occupied row. Keep its text and ignore the scrollbar.
      lines[row - 1] = line.replace(/\x1b\[\d+G[┃│█]$/, '').split(/\x1b\[\d+G/).at(-1)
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
    replace(entries) { update({ status: 'connected', client, conversation: { entries, before: null }, inbox: [] }) },
    disconnect: () => update({ status: 'disconnected' }) }
}

// Synthetic identifiers and shortened historical reviews. The same frame checks
// also run against private copies outside the checkout during acceptance.
function snapshots() {
  const uuid = '00000000-0000-4000-8000-000000000007'
  const sample = (n, key, taskId, summary) => ({ ...report(n), key, taskId, reportId: n, shown: true,
    reviewed: true, deployment: 'not_deployed', summary })
  const design = sample(33, 'design', 'HERDR-01、HERDR-02、HERDR-03',
    'neruko-dev ' + uuid + '：HERDR-01～03 设计验收通过，尚未实现或部署，当前仍无法直接查看 Lead 历史或画面。核对了依据。')
  const before = sample(34, 'copy', 'TUI-13、TUI-14、TUI-15',
    '已向原任务索取验收证据。neruko-dev TUI-13～15（' + uuid + '）候选已去掉提示。')
  const after = sample(35, 'copy', before.taskId,
    'neruko-dev ' + uuid + '：TUI-13～15 开发候选验收通过，尚未部署，实跑仍为 abcdef0。已移除旧提示，选区隔离复测 17/17 通过。物理 Cmd+C 可达性未确认，快捷键不可用时可点 Copy。')
  return [[design, before], [design, after]]
}

for (const columns of [40, 80]) test('EVT-08 ' + columns + ' 列回报号在首位，单编号和连续编号标题完整', async t => {
  const single = { ...report(37), key: 'single', shown: true, taskId: 'TUI-17', deployment: 'not_deployed', summary: '分隔线保持原样。' }
  const deploy = { ...report(38), key: 'deploy', shown: true, taskId: 'DEP-14、DEP-15', deployment: 'deployed', summary: '当前窗口已切换。' }
  const term = await terminal(t, 24, [], [single, deploy], columns)
  const start = term.lines.findIndex(line => line.startsWith('#41 '))
  assert.deepEqual(term.lines.slice(start, start + 5), [
    '#41 neruko-dev TUI-17 未部署', '分隔线保持原样。', '',
    '#42 neruko-dev DEP-14~15 回报已部署', '当前窗口已切换。',
  ])
})

for (const columns of [40, 80]) test('EVT-07 EVT-08 ' + columns + ' 列分块、更新、重连和跨区复制', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'fake' })
  const [initial, latest] = snapshots(t)
  const term = await terminal(t, 24, [], initial, columns)
  const frame = () => term.lines.join('\n')
  assert.match(frame(), /^#34 neruko-dev TUI-13~15 未部署$/m)
  term.input.write('草稿')
  term.notices.push(latest)
  await tick()
  const start = term.lines.findIndex(line => line.includes('#33'))
  const second = term.lines.findIndex(line => line.includes('#35'))
  assert.ok(start >= 0 && second > start, frame())
  assert.match(term.lines[start], /^#33 neruko-dev HERDR-01~03 设计完成$/)
  assert.match(term.lines[second], /^#35 neruko-dev TUI-13~15 已验未部署$/)
  assert.equal(term.lines[second - 1], '')
  assert.match(term.lines.slice(start + 1, second - 1).join(''), /无法直接查看 Lead/)
  const body = term.lines.slice(second + 1).join('')
  assert.match(body, /Cmd\+C.*未(?:实测|确认).*Copy/)
  assert.doesNotMatch(frame(), /#34|Neruko 验收|17\/17|[\da-f]{8}-(?:[\da-f]{4}-){3}|索取验收证据/)
  assert.equal(frame().split('neruko-dev').length, 3)
  assert.ok(term.lines.every(line => width(line) <= columns))
  const expected = latest.map(taskBlock).join('\n\n')
  const original = frame()
  term.disconnect()
  term.connect({ ...term.client, watchTaskBriefs: () => feed(latest) })
  await tick()
  await tick()
  assert.equal(frame(), original)
  term.input.write('\x1b[<0;1;' + (start + 1) + 'M\x1b[<32;6;22M\x1b[<0;6;22m')
  await tick()
  const copies = [...term.text().matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]+)\x07/g)].map(m => Buffer.from(m[1], 'base64').toString())
  assert.deepEqual(copies, [expected + '\n草稿'])
  assert.deepEqual(term.calls, [])
  assert.deepEqual(term.acks, [])
})

test('EVT-07 失败、阻塞和待决保留原因、选项和追溯编号，不合并不连续任务', () => {
  for (const status of ['blocked', 'failed', 'decision']) {
    const summary = '签名无效。发布暂停。请选择重签或撤回。'
    const block = taskBlock({ ...report(3, status), taskId: 'QA-03、QA-05、DOC-06', summary, pending: [2, 6, 7] })
    assert.match(block, /^#7 neruko-dev QA-03、QA-05、DOC-06 ⚠ (阻塞|失败|待决).*#2、#6\n/)
    assert.ok(block.endsWith(summary))
  }
  const id = '00000000-0000-4000-8000-000000000007'
  const raw = taskBlock({ ...report(4), taskId: id, summary: id + '：同步完成。临时检查。客户端仍未连接。' })
  assert.equal(raw, '#8 neruko-dev 已完成\n同步完成。客户端仍未连接。')
})

test('EVT-07 保留验收缺口、受限结果和授权要求，不替已验候选添加主语', () => {
  for (const summary of ['隔离复测 9/10 通过，剩余一项超时。', '回归测试 10/10 通过，但线上仍有数据丢失风险。',
    '已提交，线上仍崩溃但隔离复测 5/5 通过。', '已支持导出，仅 Linux 通过隔离测试，专项 5/5。',
    '已修复。文档已补齐。回归测试 9/10 通过。', '已实现，隔离复测 9/10 通过。', '已支持导出。完成文档。仍需管理员授权。']) {
    const block = taskBlock({ ...report(1), summary })
    assert.ok(block.endsWith(summary.split('。').at(-2) + '。'), block)
  }
  const block = taskBlock({ ...report(2), deployment: 'not_deployed', summary: '开发候选验收通过，已提醒管理员。' })
  assert.ok(block.endsWith('\n已提醒管理员。'))
})

test('EVT-07 原文回退去掉标题和重复部署状态，保留末尾限制及不连续编号', () => {
  const row = { ...report(1), taskId: 'APP-01、APP-02、APP-03', deployment: 'not_deployed',
    summary: 'APP-01、APP-02、APP-03 导出已实现，尚未部署。回归测试 12/12 通过。旧客户端无法导出。' }
  assert.equal(taskBlock(row), '#5 neruko-dev APP-01~03 未部署\n导出已实现。旧客户端无法导出。')
  assert.match(taskBlock({ ...row, taskId: 'APP-04～APP-06' }), /APP-04~06/)
  const fallback = taskBlock({ ...row, summary: '本轮隔离复测 17/17 通过，含 10 项 40/80 列 PTY 和 7 项内存测试，零跳过。开发候选已验证。物理 Cmd+C 仍未确认，采用 Copy 回退。' })
  assert.match(fallback, /#5 neruko-dev APP-01~03 未部署\n开发候选已验证。物理 Cmd\+C 仍未确认，采用 Copy 回退。/)
  const long = taskBlock({ ...row, summary: '文'.repeat(300) + '仍需用户授权。' })
  assert.ok(long.length < 160 && long.endsWith('仍需用户授权。'))
})

test('EVT-07 同锚点的新阻塞移到末尾，长正文滚出标题时上翻才确认', async t => {
  const a = { ...report(1), key: 'a', shown: true }
  const b = { ...report(2), key: 'b', shown: true, summary: '旧'.repeat(300) }
  const term = await terminal(t, 12, [], [a, b], 40)
  const failure = { ...report(3, 'blocked'), key: 'a', summary: '缺少签名' }
  term.notices.push([b, failure])
  await tick()
  assert.match(term.lines.join('\n'), /#7 neruko-dev UI-04~05 ⚠ 阻塞\n缺少签名/)
  assert.deepEqual(term.acks.map(a => a.ids), [[3]])
  term.notices.push([{ ...failure, shown: true }, { ...report(4, 'decision'), key: 'b', summary: '请选择设备。'.repeat(60) }])
  await tick()
  assert.deepEqual(term.acks.map(a => a.ids), [[3]])
  term.input.write('\x1b[1;5H')
  await tick()
  assert.deepEqual(term.acks.map(a => a.ids), [[3], [4]])
})

test('EVT-06 已读播报重连不重印，屏幕更新同一条，滚动时突出紧急变化', async t => {
  const entries = Array.from({ length: 50 }, (_, id) => ({ id, role: 'assistant', text: '旧记录' + id }))
  const dep = { ...report(1), key: 'a', taskId: 'DEP-09', shown: true, deployment: 'not_deployed', summary: '验收通过' }
  const trace = { ...report(2), key: 'b', taskId: 'TRACE', shown: true, summary: '调查通过' }
  const term = await terminal(t, 24, entries, [dep, trace])
  const screen = () => term.lines.join('\n')
  assert.match(screen(), /DEP-09.*未部署/)
  assert.match(screen(), /TRACE.*\n调查通过/)
  assert.deepEqual(term.acks, [])
  term.input.write('保留草稿\x1b[D\x1b[5~')
  await tick()
  const old = term.lines.slice(0, 3)
  const blocked = { ...report(3, 'blocked'), key: 'b', taskId: 'TRACE', shown: false, summary: '证据缺失' }
  term.notices.push([dep, blocked])
  await tick()
  assert.deepEqual(term.lines.slice(0, 3), old)
  assert.match(screen(), /⚠ 阻塞/)
  assert.deepEqual(term.acks, [])
  term.input.write('\x1b[1;5F')
  await tick()
  assert.match(screen(), /TRACE.*阻塞.*\n证据缺失/)
  assert.doesNotMatch(screen(), /调查通过/)
  assert.deepEqual(term.acks.map(a => a.ids), [[3]])
  const ask = { ...blocked, id: 4, reportId: 8, status: 'decision', summary: '需要选择设备', pending: [8] }
  term.notices.push([dep, ask])
  await tick()
  term.notices.push([dep, { ...ask, reviewed: true, shown: true, summary: '选哪台设备' }])
  await tick()
  assert.match(screen(), /待决.*\n选哪台设备/)
  assert.equal(screen().match(/TRACE/g).length, 1)
  term.disconnect()
  term.connect({ ...term.client, watchTaskBriefs: () => feed([dep, { ...ask, shown: true }]) })
  await tick()
  await tick()
  assert.equal(screen().match(/TRACE/g).length, 1)
  assert.match(screen(), /保留草稿/)
  assert.deepEqual(term.acks.map(a => a.ids), [[3], [4]])
  assert.deepEqual(term.calls, [])
})

test('EVT-06 恢复已读历史保留最新对话，待决锚点滑出窗口后仍可见，新播报在末尾', async t => {
  const history = Array.from({ length: 40 }, (_, i) => ({ ...report(i + 1), key: 'task' + i, shown: true }))
  const pending = { ...report(41, 'decision'), key: 'q', shown: true, summary: '决定设备', pending: [45] }
  const entries = id => [{ id, role: 'assistant', text: '前一轮' }, { id: id + 1, role: 'user', text: '最新提问' },
    { id: id + 2, role: 'assistant', text: '最新答复' }]
  const term = await terminal(t, 24, entries(1), [...history, pending])
  assert.match(term.lines.join('\n'), /决定设备[\s\S]*最新提问[\s\S]*最新答复/)
  term.replace(entries(5))
  await tick()
  assert.match(term.lines.join('\n'), /决定设备[\s\S]*最新提问[\s\S]*最新答复/)
  term.notices.push([...history, pending, { ...report(42, 'failed'), key: 'new', shown: false, summary: '连接失败' }])
  await tick()
  assert.match(term.lines.join('\n'), /最新答复[\s\S]*连接失败/)
  assert.deepEqual(term.acks.map(a => a.ids), [[42]])
})

test('EVT-06 逐行模式跳过已读快照，后续只输出变化', async t => {
  const original = { ...report(1), key: 'a', shown: true }
  const term = await terminal(t, undefined, [], [original])
  const failed = { ...report(2, 'failed'), key: 'a', shown: false, summary: '设备掉线' }
  term.notices.push([failed])
  term.notices.push([{ ...failed, shown: true }])
  await tick()
  assert.doesNotMatch(term.text(), /候选1通过/)
  assert.equal(term.text().match(/设备掉线/g).length, 1)
  assert.match(term.text(), /⚠ .*失败/)
  assert.deepEqual(term.acks.map(a => a.ids), [[2]])
})

test('EVT-04 慢验收与待决只展示一次，明确开发未部署，保留多行草稿', async t => {
  const term = await terminal(t, 24)
  term.input.write('前后\x1b[13;2u草稿\x1b[D')
  await tick()
  const item = { ...report(1), reviewed: true, deployment: 'not_deployed', summary: '候选通过' }
  term.notices.push([item])
  await tick()
  term.notices.push([item])
  await tick()
  assert.match(term.text(), /#5 neruko-dev UI-04~05 未部署/)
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
  assert.match(term.lines.join('\n'), /#5 neruko-dev UI-04~05 已完成\n候选1/)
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
  assert.match(term.lines.join('\n'), /#5 neruko-dev UI-04~05 已完成\n候选1/)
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
  assert.match(term.lines.join('\n'), /#6 neruko-dev UI-04~05 已完成\n候选2/)
  assert.equal(term.lines.at(-3), '> 前后')
  assert.match(term.text(), /\x1b\[22;5H$/)
  assert.deepEqual(term.acks.map(a => a.ids), [[1], [2]])
  assert.deepEqual(term.calls, [])
})
