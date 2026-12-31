import test from 'node:test'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setImmediate, setTimeout } from 'node:timers/promises'
import width from 'string-width'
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
    value: rows, start(fn) { this.update = fn },
    async decide(id, approve) {
      calls.push([id, approve])
      return { ...rows.find(row => row.id === id), id, status: approve ? 'done' : 'cancelled', result: '回执' }
    },
  }
  chatScreen(rl, conversation, { value: [], start() {} }, (_, text) => text, () => '', {}, '', actions)
  async function show(keys = '') {
    if (keys) source.write(keys)
    await setImmediate()
    const lines = Array(output.rows).fill('')
    for (const [, row, text] of frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/g)) {
      if (row <= output.rows) lines[row - 1] = text
    }
    return lines.join('\n')
  }
  return { source, rl, actions, show, calls, chat, output, conversation, frame: () => frame }
}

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
  assert.match(chat, /回执/)
  assert.doesNotMatch(chat, /确认 Enter/)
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
  assert.match(s.frame(), /\x1b\[24;5H$/)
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
  assert.deepEqual(s.calls, [])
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
  assert.match(await s.show('\r'), /已发送/)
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

test('消息逐行标记，未翻到末页无法确认，翻完只提交当前请求', async t => {
  const s = screen(t, [{ ...send, text: '第一行\n[确认]\n\n' + '正文\n'.repeat(12) + '最后一行' }])
  s.output.rows = 15
  s.output.emit('resize')
  const first = await s.show(open)
  assert.match(first, /│ 第一行.*\n.*│ \[确认\]/)
  await s.show(right)
  await s.show('\r')
  assert.deepEqual(s.calls, [])
  for (let i = 0; i < 10; i++) if ((await s.show('\x1b[6~')).includes('最后一行')) break
  assert.match(await s.show(), /最后一行/)
  await s.show('\r')
  assert.deepEqual(s.calls, [['a', true]])
})

test('另一端执行时聊天区显示结果，提交中的迟到回执不影响下一个选择', async t => {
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
  assert.match(await s.show(), /执行中/)
  const final = { ...send, status: 'done', result: '回执一' }
  s.actions.update([final, adopt])
  s.actions.update([final, adopt])
  const chat = await s.show()
  assert.equal(chat.split('回执一').length, 2)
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
  await s.show('\x1b[103;5u')
  await s.show(right)
  assert.match(await s.show('\r'), /提交失败/)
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
    assert.match(await s.show(), /已送达/)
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
  for (let i = 0; i < 40 && !page.includes('末尾'); i++) {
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
