import test from 'node:test'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setImmediate, setTimeout } from 'node:timers/promises'
import width from 'string-width'
import { terminalDecision } from '../src/terminal-decision.js'
import { terminalSession } from '../src/terminal-session.js'
import { screenInput } from '../src/terminal-input.js'
import { chatScreen } from '../src/terminal-screen.js'

const send = { id: 'a', kind: 'send', project: 'sample', address: 'lead1', machine: 'local', cwd: '/tmp/demo', text: '你好', status: 'pending' }
const adopt = { ...send, id: 'b', kind: 'adopt', address: 'lead2', previous: { name: 'old', address: 'lead0', cwd: '/tmp/old', machine: 'remote' } }
const open = '\x07', right = '\x1b[C', left = '\x1b[D'

function screen(t, rows = [], subscription) {
  const source = new PassThrough()
  const input = screenInput(source)
  const output = Object.assign(new PassThrough(), { columns: 80, rows: 24 })
  let frame = ''
  output.on('data', chunk => { frame += chunk })
  t.mock.getter(process, 'stdout', () => output)
  const rl = createInterface({ input, terminal: true, prompt: '' })
  t.after(() => { rl.close(); input.dispose() })
  const calls = [], chat = []
  rl.on('line', line => chat.push(line))
  const conversation = { value: { entries: [] }, start(fn) { this.update = fn } }
  const actions = subscription ?? {
    value: rows, start(fn) { this.update = next => { this.value = next; fn(next) } },
    async decide(id, approve) {
      calls.push([id, approve])
      return { ...this.value.find(row => row.id === id), id, status: approve ? 'done' : 'cancelled', result: '回执' }
    },
  }
  chatScreen(rl, conversation, { value: [], start() {} }, (_, text) => text, () => '', {}, '', actions)
  async function show(keys = '') {
    if (keys) source.write(keys)
    await setImmediate()
    const lines = Array(output.rows).fill('')
    // Replay row clears and absolute column writes (scrollbar and modal).
    for (const [, row, text] of frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)) {
      if (row > output.rows) continue
      const [base, ...moves] = text.split(/\x1b\[(\d+)G/)
      let line = base
      for (let i = 0; i < moves.length; i += 2) {
        const start = Number(moves[i]) - 1, content = moves[i + 1]
        // This fixture's long background rows use one cell per character.
        line = line.slice(0, start).padEnd(start) + content + line.slice(start + width(content))
      }
      lines[row - 1] = line
    }
    return lines.join('\n')
  }
  return { source, rl, actions, show, calls, chat, output, conversation, frame: () => frame }
}

test('TUI-14 慢速复制按键不漏尾码，弹窗开关前的半个键不能作用于新图层', async t => {
  t.mock.property(process, 'env', { ...process.env, SSH_TTY: 'fake' })
  const s = screen(t)
  await s.show('draft')
  await s.show('\x1b[<0;3;22M\x1b[<32;6;22M\x1b[<0;6;22m')
  const copies = () => s.frame().split('\x1b]52;c;').length - 1
  assert.equal(copies(), 1)
  for (const [start, end, count] of [['99;5', ':1u', 2], ['99;5', ':3u', 2], ['27;5', ';99~', 3]]) {
    s.source.write('\x1b[' + start)
    await setTimeout(80)
    await s.show(end)
    assert.equal(s.rl.line, 'draft')
    assert.equal(copies(), count)
  }
  s.source.write('\x1b[99;')
  s.actions.update([send])
  assert.match(await s.show(), /操作确认/)
  assert.match(await s.show('5u'), /操作确认/)
  const seen = []
  s.rl.input.on('keypress', (_, key) => seen.push(key.sequence))
  s.source.write('\x1b[99;')
  s.actions.update([])
  await s.show()
  await s.show('5u')
  assert.deepEqual(seen, [])
  assert.deepEqual(s.calls, [])
  assert.equal(copies(), 3)
  assert.equal(s.rl.line, 'draft')
})

function decisions(value) {
  const actions = { value, start(fn) { this.update = fn } }
  const decision = terminalDecision(actions, () => {}, text => text.split('\n'), text => text, (_, text) => text)
  return { actions, decision }
}

test('FOOT-04 首次和重连静默发送成功，执行中仅标忙，保留取消和绑定回执', () => {
  const done = { ...send, status: 'done', result: '投递正文' }
  const { actions, decision } = decisions([done])
  assert.equal(decision.receipt, '')
  assert.equal(decision.sending, false)
  actions.update([{ ...send, id: 'c', status: 'running' }])
  assert.equal(decision.sending, true)
  assert.equal(decision.receipt, '')
  actions.update([])
  actions.update([{ ...done, id: 'c' }], true)
  assert.equal(decision.sending, false)
  assert.equal(decision.receipt, '')
  actions.update([{ ...send, id: 'd', status: 'cancelled' }])
  assert.match(decision.receipt, /已取消/)
  actions.update([{ ...adopt, status: 'done', result: '绑定回执' }])
  assert.match(decision.receipt, /绑定回执/)
})

test('FOOT-04 确认提交中标忙，提交失败仍需 Ctrl+G 核对，不提供恢复原文', async () => {
  const { actions, decision } = decisions([send])
  const submission = Promise.withResolvers()
  actions.decide = () => submission.promise
  decision.key(open)
  decision.overlay(Array(24).fill(''), 80, 19)
  decision.key('\r')
  assert.equal(decision.sending, true)
  submission.reject(Error())
  await setImmediate()
  assert.equal(decision.sending, false)
  assert.match(decision.warning, /提交失败.*Ctrl\+G/)
  assert.equal(decision.retry, undefined)
  decision.key(open)
  assert.equal(decision.active, true)
})

test('FOOT-04 仅明确失败的发送可恢复，已恢复或有后续成功的历史失败不再提示', () => {
  const failed = { ...send, status: 'failed', project: '长项目'.repeat(20), result: '失败详情' }
  const { actions, decision } = decisions([failed])
  assert.equal(decision.retry, failed)
  assert.match(decision.warning, /^发送失败.*Ctrl\+R/)
  assert.ok(width(decision.warning.split(' · ')[0]) <= 40)
  decision.retried('other')
  assert.equal(decision.retry, failed)
  decision.retried(failed.id)
  actions.update([])
  actions.update([failed], true)
  assert.equal(decision.retry, undefined)
  assert.ok(!decision.warning && !decision.receipt)
  const again = { ...failed, id: 'c' }, done = { ...send, id: 'd', status: 'done' }
  actions.update([failed, again])
  assert.equal(decision.retry, again)
  actions.update([failed, again, done])
  assert.ok(!decision.warning && !decision.retry && !decision.receipt)
  assert.ok(!decisions([failed, done]).decision.retry)
})

test('FOOT-04 40 列长目标前保留失败入口，重连后成功不显示旧失败和正文', async t => {
  const s = screen(t, [send])
  s.output.columns = 40
  s.output.emit('resize')
  const failed = { ...send, project: '项目'.repeat(40), status: 'failed' }
  s.actions.update([failed])
  assert.match(await s.show(), /发送失败 Ctrl\+R 恢复/)
  s.actions.update([])
  s.actions.update([failed, { ...send, id: 'c', status: 'done', result: '投递正文' }])
  assert.doesNotMatch(await s.show(), /发送失败|Ctrl\+R|已发送|投递正文/)
  assert.deepEqual(s.calls, [])
  assert.deepEqual(s.chat, [])
})

test('FOOT-04 Ctrl+R 仅恢复到空草稿，同批 Enter 不发送，重新核对后手动提交', async t => {
  const failed = { ...send, status: 'failed', text: '原文\n第二行' }
  const s = screen(t, [failed])
  assert.match(await s.show('已有草稿\x12'), /发送失败/)
  assert.equal(s.rl.line, '已有草稿')
  const restored = await s.show('\x15\x12\r\r')
  assert.doesNotMatch(restored, /发送失败/)
  assert.equal(s.rl.line, '/send sample 原文\v第二行')
  assert.deepEqual(s.chat, [])
  assert.deepEqual(s.calls, [])
  await s.show('。\r')
  assert.deepEqual(s.chat, ['/send sample 原文\v第二行。'])
})

test('FOOT-04 其他发送成功不解除未知警示，原请求确认成功才解除', () => {
  const unknown = { ...send, status: 'unknown' }
  const done = { ...send, id: 'c', status: 'done' }
  const { actions, decision } = decisions([unknown])
  actions.update([unknown, done])
  assert.match(decision.warning, /^结果未知/)
  assert.equal(decision.retry, undefined)
  actions.update([])
  actions.update([unknown, done], true)
  assert.match(decision.warning, /^结果未知/)
  actions.update([{ ...unknown, status: 'done' }, done])
  assert.ok(!decision.warning && !decision.receipt)
})

test('FOOT-04 未知和绑定失败均不提供 Ctrl+R', () => {
  for (const row of [{ ...send, status: 'unknown' }, { ...adopt, status: 'failed' }]) {
    const { decision } = decisions([row])
    assert.match(decision.warning, row.kind === 'send' ? /^结果未知.*核对/ : /失败/)
    assert.doesNotMatch(decision.warning, /Ctrl\+R/)
    assert.equal(decision.retry, undefined)
  }
})

test('延迟到达的初始待确认列表不打断打字，后续新增操作才弹出', async t => {
  const ready = Promise.withResolvers()
  const client = { watchActions: () => ready.promise }
  const session = await terminalSession(observe => {
    observe({ client, conversation: { entries: [] }, inbox: [] })
    return { stop() {}, closed: new Promise(() => {}) }
  })
  const actions = session.watchActions()
  t.after(() => actions.stop())
  const s = screen(t, [], actions)
  actions.decide = async (id, approve) => {
    s.calls.push([id, approve])
    return { ...adopt, status: 'done' }
  }
  await s.show('已输入')
  let update
  ready.resolve({ value: [send], start(fn) { update = fn } })
  await ready.promise
  assert.match(await s.show(), /Ctrl\+G 待确认 1/)
  await s.show('\r')
  assert.deepEqual(s.chat, ['已输入'])
  update([send, adopt])
  assert.match(await s.show(), /重新绑定 sample 到 lead2？/)
  await s.show('\r')
  assert.deepEqual(s.calls, [['b', true]])
})

test('新请求自动弹出，Enter 只确认一次，关闭后恢复多行草稿和光标', async t => {
  const s = screen(t)
  await s.show('聊天\r')
  assert.deepEqual(s.chat, ['聊天'])
  await s.show('草\x1b\r稿' + left)
  const cursor = () => s.frame().match(/\x1b\[\d+;\d+H$/)?.[0]
  const before = cursor()
  s.actions.update([send])
  const view = await s.show('\r') // Incoming frame has not been drawn yet.
  assert.deepEqual(s.calls, [])
  for (const text of ['sample', 'lead1', '/tmp/demo', 'local', '你好', '[ 取消 Esc ]', '[ 确认 Enter ]']) assert.ok(view.includes(text), text)
  await s.show(right + left + '\t')
  await s.show('\r\r')
  assert.deepEqual(s.calls, [['a', true]])
  const chat = await s.show()
  assert.doesNotMatch(chat, /已发送|回执|确认 Enter/)
  assert.equal(cursor(), before)
  assert.deepEqual(s.chat, ['聊天'])
  assert.equal(s.rl.line, '草\v稿')
  assert.equal(s.rl.cursor, 2)
  await s.show('纸\r')
  assert.deepEqual(s.chat, ['聊天', '草\v纸稿'])
})

test('Esc 取消当前请求，恢复草稿和光标，下一项留在 Ctrl+G', async t => {
  const s = screen(t)
  await s.show('草稿' + left)
  s.actions.update([adopt, send])
  assert.match(await s.show(), /重新绑定 sample 到 lead2？/)
  s.source.write('\x1b')
  await setTimeout(650)
  const closed = await s.show()
  assert.match(closed, /Ctrl\+G 待确认 1/)
  assert.doesNotMatch(closed, /确认 Enter/)
  assert.equal(s.rl.line, '草稿')
  assert.equal(s.rl.cursor, 1)
  assert.match(s.frame(), /\x1b\[22;5H$/)
  assert.deepEqual(s.calls, [['b', false]])
  assert.match(await s.show(open + '\r'), /发送消息给 sample/)
  assert.deepEqual(s.calls, [['b', false]])
  await s.show('\x1b[13u\r')
  assert.deepEqual(s.calls, [['b', false], ['a', true]])
  assert.deepEqual(s.chat, [])
  await s.show('纸\r')
  assert.deepEqual(s.chat, ['草纸稿'])
})

test('延迟解析的 Esc 不取消未绘制或已被另一项替换的请求', async t => {
  const s = screen(t, [send])
  await s.show(open + '\x1b')
  await setTimeout(100)
  assert.deepEqual(s.calls, [])
  s.source.write('\x1b')
  const done = { ...send, status: 'done' }
  s.actions.update([done])
  await s.show()
  s.actions.update([done, adopt])
  assert.match(await s.show(), /重新绑定/)
  await setTimeout(100)
  assert.deepEqual(s.calls, [])
  assert.match(await s.show(), /重新绑定/)
})

test('POP-05 跨帧连发 Enter 不提交草稿，继续编辑后可正常发送', async t => {
  const s = screen(t)
  await s.show('前后' + left)
  s.actions.update([send])
  await s.show()
  await s.show('\r')
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
  assert.deepEqual(s.chat, [])
  assert.equal(s.rl.line, '前后')
  assert.equal(s.rl.cursor, 1)
  await s.show('中\r')
  assert.deepEqual(s.chat, ['前中后'])
})

for (const code of ['13', '27']) test(`POP-05 分包 CSI ${code}u 不能从 A 落到新弹窗 B`, async t => {
  const s = screen(t)
  s.actions.update([send])
  await s.show()
  s.source.write('\x1b[' + code[0])
  await setTimeout(80)
  s.actions.update([{ ...send, status: 'done' }])
  await s.show()
  s.actions.update([adopt])
  await s.show()
  assert.match(await s.show(code[1] + 'u'), /重新绑定/)
  assert.deepEqual(s.calls, [])
  assert.deepEqual(s.chat, [])
  await s.show('\x1b[' + code + 'u')
  assert.deepEqual(s.calls, [['b', code === '13']])
})

test('POP-05 Esc 连发不取消后到的请求，关闭帧的 Enter 不发送草稿', async t => {
  const s = screen(t)
  await s.show('保留')
  s.actions.update([send])
  await s.show()
  await s.show('\x1b[27u')
  s.actions.update([adopt])
  await s.show()
  await s.show('\x1b[27u')
  assert.deepEqual(s.calls, [['a', false]])
  s.actions.update([{ ...adopt, status: 'done' }])
  await s.show('\r')
  await s.show('\r')
  assert.equal(s.rl.line, '保留')
  assert.deepEqual(s.chat, [])
})

test('POP-04 32 列上翻时优先显示结果未知，不被其他完成项覆盖', async t => {
  const s = screen(t)
  Object.assign(s.output, { columns: 32, rows: 12 })
  s.output.emit('resize')
  s.conversation.update({ entries: [{ id: 1, role: 'assistant', text: '历史内容\n'.repeat(40) }] })
  await s.show()
  assert.match(await s.show('\x1b[5~'), /Ctrl\+End/)
  s.actions.decide = async () => { throw Object.assign(Error(), { code: 'outcome_unknown' }) }
  s.actions.update([send, adopt])
  await s.show()
  assert.match(await s.show('\r'), /结果未知/)
  s.actions.update([send, { ...adopt, status: 'done' }])
  assert.match(await s.show(), /结果未知/)
})

test('回复改变弹窗可用高度时不会跳过未显示的消息行', async t => {
  const s = screen(t, [{ ...send, text: '1\n2\n3\n4' }])
  s.output.rows = 16
  s.output.emit('resize')
  s.conversation.update({ entries: [], running: true })
  assert.match(await s.show(open), /│ 1 /)
  s.source.write('\x1b[6~')
  s.conversation.update({ entries: [], running: true, partial: '回答' })
  assert.match(await s.show(), /│ 2 /)
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
})

test('Ctrl+G 按编号轮换，同一批按键不能决定刚切换的请求', async t => {
  const s = screen(t, [send, adopt])
  await s.show(open)
  s.actions.update([{ ...send }, { ...adopt }])
  assert.match(await s.show(open + '\r'), /重新绑定 sample 到 lead2？/)
  assert.deepEqual(s.calls, [])
  await s.show('\r\r')
  assert.deepEqual(s.calls, [['b', true]])
  assert.deepEqual(s.chat, [])
})

test('另一端先处理不移交选择，重新打开核对改绑前后的目标，取消只传当前编号', async t => {
  const s = screen(t, [send, adopt])
  await s.show(open)
  await s.show(right)
  s.actions.update([{ ...send, status: 'done' }, adopt])
  assert.doesNotMatch(await s.show('\r'), /已发送|发送消息给/)
  assert.deepEqual(s.calls, [])
  const view = await s.show(open)
  for (const text of ['old', 'lead0', '/tmp/old', 'remote', 'lead2']) assert.ok(view.includes(text), text)
  await s.show(right + left)
  await s.show('\x1b[27u')
  assert.deepEqual(s.calls, [['b', false]])
  assert.deepEqual(s.chat, [])
})

test('分包粘贴不打开、选择或执行，离线不提交，Esc 还原输入', async t => {
  const s = screen(t, [send])
  const paste = text => { for (const byte of Buffer.from(`\x1b[200~${text}\x1b[201~`)) s.source.write(Buffer.of(byte)) }
  paste('测试' + open + right + '\r')
  assert.deepEqual(s.chat, [])
  assert.match(await s.show(), /Ctrl\+G.*待确认/)
  const draft = s.rl.line
  await s.show(open)
  await s.show(right)
  paste('\r\x03恶意')
  s.conversation.update({ entries: [], offline: true })
  assert.match(await s.show('\r'), /离线/)
  assert.deepEqual(s.calls, [])
  s.source.write('\x1b')
  await setTimeout(650)
  assert.equal(s.rl.line, draft)
  assert.match(await s.show(), /测试/)
  assert.ok(s.frame().includes('\x1b[?2004h'))
  s.rl.close()
  assert.ok(s.frame().includes('\x1b[?2004l'))
})

for (const [name, key, approve] of [['Enter', '\r', true], ['Esc', '\x1b[27u', false]]) {
  test(`POP-05 多页首屏 ${name} 只处理当前项，连发不穿透`, async t => {
    const s = screen(t)
    await s.show('中文草稿' + left)
    s.actions.update([{ ...send, text: '正文\n'.repeat(90) }, adopt])
    assert.match(await s.show(), /操作确认 1\/[2-9]/)
    const closed = await s.show(key + key + '\r')
    assert.deepEqual(s.calls, [['a', approve]])
    assert.doesNotMatch(closed, /操作确认/)
    assert.match(closed, /Ctrl\+G 待确认 1/)
    assert.equal(s.rl.line, '中文草稿')
    assert.equal(s.rl.cursor, 3)
    assert.deepEqual(s.chat, [])
  })
}

test('POP-04 上翻历史中弹窗居中，保留两侧、页外内容、草稿和光标', async t => {
  const s = screen(t)
  const entries = [{ id: 1, role: 'assistant', text: Array.from({ length: 100 }, (_, i) =>
    String(i).padStart(3, '0') + 'x'.repeat(68) + 'right').join('\n') }]
  s.conversation.update({ entries })
  await s.show('中间草稿' + left)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await s.show('\x1b[5~')
  t.mock.timers.tick(1000) // Compare the idle background on both sides of the modal.
  const before = (await s.show()).split('\n')
  assert.match(before.at(-4), /Ctrl\+End/)
  const cursor = () => s.frame().match(/\x1b\[\d+;\d+H$/)?.[0]
  const position = cursor()
  s.actions.update([{ ...send, text: '第一段\n' + '长文\n'.repeat(25) + '末尾' }])
  const first = (await s.show()).split('\n')
  const top = first.findIndex(line => line.includes('操作确认'))
  const bottom = first.findIndex(line => line.includes('╰'))
  assert.ok(top >= 0 && bottom > top)
  assert.equal(top, Math.floor((19 - (bottom - top + 1)) / 2))
  function background(rows) {
    for (let i = 0; i < rows.length; i++) {
      if (i < top || i > bottom) assert.equal(rows[i], before[i])
      else {
        assert.equal(rows[i].slice(0, 7), before[i].slice(0, 7))
        assert.ok(rows[i].endsWith(before[i].slice(73)))
      }
    }
    assert.equal(cursor(), position)
  }
  background(first)
  const next = (await s.show('\x1b[<65;20;6M')).split('\n')
  assert.match(next[top], / 2\//)
  background(next)
  const last = (await s.show('\x1b[6~')).split('\n')
  assert.match(last.join('\n'), /末尾/)
  assert.match(last[bottom], /╰/)
  background(last)
  const closed = (await s.show('\x1b[27u')).split('\n')
  assert.deepEqual(closed.slice(0, -4), before.slice(0, -4))
  assert.deepEqual(closed.slice(-3), before.slice(-3))
  assert.equal(cursor(), position)
  assert.equal(s.rl.cursor, 3)
  assert.deepEqual(s.calls, [['a', false]])
  assert.deepEqual(s.chat, [])
})

test('POP-04 Ctrl+G 和关闭同帧的导航不改变临界高度的上翻位置', async t => {
  const s = screen(t, [send])
  const entries = Array.from({ length: 11 }, (_, i) => ({ id: i, role: 'assistant', text: '记录' + i }))
  s.conversation.update({ entries })
  await s.show('保留输入' + left)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await s.show('\x1b[1;5H')
  t.mock.timers.tick(1000)
  const before = (await s.show()).split('\n')
  assert.match(before[1], /记录0/)
  assert.match(before.at(-4), /Ctrl\+G.*Ctrl\+End/)
  await s.show(open)
  const after = (await s.show('\x03\x1b[1;5F')).split('\n')
  assert.deepEqual(after, before)
  s.conversation.update({ entries: [...entries, { id: 11, role: 'assistant', text: '新增' }] })
  assert.match((await s.show()).split('\n')[1], /记录0/)
  assert.match(await s.show('\x1b[1;5F'), /新增/)
  assert.deepEqual(s.chat, [])
  assert.deepEqual(s.calls, [])
})

test('消息逐行标记，主动翻到末页也能确认当前请求', async t => {
  const s = screen(t, [{ ...send, text: '第一行\n[确认]\n\n' + '正文\n'.repeat(12) + '最后一行' }])
  s.output.rows = 17
  s.output.emit('resize')
  const first = await s.show(open)
  assert.match(first, /│ 第一行.*\n.*│ \[确认\]/)
  assert.deepEqual(s.calls, [])
  for (let i = 0; i < 10; i++) if ((await s.show('\x1b[6~')).includes('最后一行')) break
  assert.match(await s.show(), /最后一行/)
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
})

test('另一端执行时不显示正文回执，提交中的迟到回执不影响下一个选择', async t => {
  const s = screen(t, [send, adopt])
  const pending = Promise.withResolvers()
  s.actions.decide = (id, approve) => {
    s.calls.push([id, approve])
    return pending.promise
  }
  await s.show(open)
  await s.show(right)
  await s.show('\r')
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
  await s.show('\x03')
  await s.show('草稿')
  s.actions.update([{ ...send, status: 'running' }, adopt])
  assert.doesNotMatch(await s.show(), /执行中/)
  const final = { ...send, status: 'done', result: '回执一' }
  s.actions.update([final, adopt])
  s.actions.update([final, adopt])
  const chat = await s.show()
  assert.doesNotMatch(chat, /已发送|回执一/)
  assert.match(chat, /> 草稿/)
  await s.show(open)
  await s.show(right)
  pending.resolve(final)
  assert.match(await s.show(), /\[ 确认 Enter \]/)
  assert.equal(s.rl.line, '草稿')
})

test('提交异常显示失败，不回显异常原文，不因重复回车重试', async t => {
  const s = screen(t, [send])
  s.actions.decide = async (id, approve) => {
    s.calls.push([id, approve])
    throw Error('隐藏异常原文')
  }
  s.output.columns = 40
  s.output.emit('resize')
  await s.show('\x1b[103;5u')
  await s.show(right)
  assert.match(await s.show('\r'), /提交失败.*Ctrl\+G/)
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
  assert.match(await s.show('\x1b[99;5u'), /提交失败/)
  assert.ok(!s.frame().includes('隐藏异常原文'))
})

test('按键连发、未标识的粘贴和断线恢复都不能沿用确认选择', async t => {
  const s = screen(t, [send])
  await s.show(open + right + '\r')
  assert.deepEqual(s.calls, [])
  await s.show(right)
  await s.show('粘贴\r')
  assert.deepEqual(s.calls, [])
  await s.show(right)
  s.actions.update([])
  s.conversation.update({ entries: [], offline: true })
  s.conversation.update({ entries: [], offline: false })
  s.actions.update([send])
  assert.match(await s.show(open + '\r'), /\[ 取消 Esc \]/)
  assert.deepEqual(s.calls, [])
})

test('决定回执丢失提示未知，先断线或先报错都不重发', async t => {
  for (const first of [true, false]) {
    const s = screen(t, [send])
    const receipt = Promise.withResolvers()
    s.actions.decide = (id, approve) => { s.calls.push([id, approve]); return receipt.promise }
    await s.show(open)
    await s.show(right)
    await s.show('\r')
    if (first) s.actions.update([])
    receipt.reject(Object.assign(Error('隐藏异常'), { code: 'outcome_unknown' }))
    await s.show()
    if (!first) s.actions.update([])
    await s.show('\r')
    assert.match(await s.show(), /结果未知.*核对/)
    s.actions.update([{ ...send, status: 'done', result: '已送达' }])
    assert.doesNotMatch(await s.show(), /结果未知|已发送|已送达/)
    assert.deepEqual(s.calls, [['a', true]])
    s.rl.close()
  }
})

test('连发翻页不能越过未绘制的内容，末页直接确认', async t => {
  const s = screen(t, [{ ...send, text: '第一段\n'.repeat(20) + '中间检查点\n' + '其他段落\n'.repeat(45) + '末尾' }])
  await s.show(open)
  await s.show(right)
  assert.match(await s.show('\x1b[6~'.repeat(8)), / 2\/\d+/)
  for (let i = 0; i < 10; i++) if ((await s.show('\x1b[6~')).includes('末尾')) break
  assert.match(await s.show(), /末尾/)
  assert.deepEqual(s.calls, [])
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
})

test('确认界面按原样展示引号与路径分隔符', async t => {
  const text = '请查看 "A" 与 C:\\work\\demo'
  const s = screen(t, [{ ...send, text }])
  assert.ok((await s.show(open)).includes('│ ' + text))
})

test('窄屏完整翻阅正文，转义控制字符，过小窗口禁决', async t => {
  const s = screen(t, [{ ...send, text: '开头\x1b[2J\u202e\n' + '中文🐈'.repeat(90) + '末尾' }])
  Object.assign(s.output, { columns: 16, rows: 7 })
  s.output.emit('resize')
  let page = await s.show(open), all = page
  assert.deepEqual(page.split('\n').slice(-2), ['> \x1b[7m \x1b[27m', '● Ready'])
  for (let i = 0; i < 80 && !page.includes('末尾'); i++) {
    page = await s.show('\x1b[6~')
    all += '\n' + page
  }
  assert.match(all, /开头/)
  assert.match(all, /末尾/)
  assert.ok(all.split('\n').every(line => width(line) <= 16))
  assert.equal(s.frame().split('\x1b[2J').length, 2)
  assert.ok(!s.frame().includes('\u202e'))
  Object.assign(s.output, { columns: 5, rows: 2 })
  s.output.emit('resize')
  await s.show(right)
  await s.show('\r')
  assert.deepEqual(s.calls, [])
})
