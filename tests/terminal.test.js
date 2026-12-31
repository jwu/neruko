import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { format } from 'node:util'
import { terminalTheme } from '../src/terminal-settings.js'
import { message } from '../src/terminal-screen.js'
import { terminalSession } from '../src/terminal-session.js'
import { runTerminal } from '../src/terminal.js'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-terminal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function subscription(value) {
  const { promise, resolve } = Promise.withResolvers()
  return {
    value, closed: promise, disconnect: resolve, stops: 0,
    start(fn) { this.push = fn },
    stop() { this.stops++; resolve() },
  }
}

async function terminal(t, initial = {}, dir = temp(t), options = {}) {
  const { noColor = '', depth = 24, columns = 100, isTTY = true, TERM = 'xterm-256color' } = options
  for (const [key, value] of Object.entries({ TERM, NO_COLOR: noColor })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY, columns, rows: options.rows, getColorDepth: () => depth })
  let text = ''
  output.on('data', chunk => { text += chunk })
  t.mock.getter(process, 'stdin', () => input)
  t.mock.getter(process, 'stdout', () => output)
  t.mock.method(console, 'log', line => { text += line + '\n' })
  const conversation = subscription({ entries: [], ...initial })
  const inbox = subscription([{ id: 1 }])
  const calls = []
  const client = {
    watchConversation: async () => conversation,
    watchInbox: async () => inbox,
    async submit({ text }) { calls.push(text); return { submissionId: 'accepted' } },
    async wait() { calls.push('wait') },
    async call(method) { if (method === 'version') return { commit: null }; calls.push(method) },
  }
  let update, fail, stopped = 0
  const session = options.recover && await terminalSession(onState => {
    update = onState
    onState({ status: 'connected', client, conversation: conversation.value, inbox: inbox.value })
    const { promise, resolve } = Promise.withResolvers()
    fail = resolve
    return { closed: promise, stop() { stopped++; resolve() } }
  })
  const done = runTerminal(session || client, 'chat', [], () => terminalTheme(dir), options.preview)
  t.after(async () => {
    input.end()
    await done.catch(() => {})
  })
  await new Promise(resolve => setImmediate(resolve))
  return { conversation, inbox, input, done, calls, output: () => text, client, update, fail, stopped: () => stopped }
}

for (const [mode, rows] of [['逐行', undefined], ['全屏', 16]]) {
  test(`${mode}离线 Enter 保留中文插入点，重连后只向新连接手动发送`, async t => {
    const term = await terminal(t, { before: null }, temp(t), { recover: true, rows })
    term.input.write('提前后\x1b[D')
    term.update({ status: 'disconnected' })
    term.input.write('\r中\n')
    if (!rows) assert.match(term.output(), /断开.*重连/)
    const calls = []
    term.update({ status: 'connected', client: {
      async submit({ text }) { calls.push(text); return {} },
      async call(method, params) { calls.push([method, params]) },
    }, conversation: { before: null, entries: [{ id: 7, role: 'assistant', text: '已回答' }] }, inbox: [] })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.match(term.output(), /已回答/)
    if (!rows) assert.match(term.output(), /还有 0 件待决/)
    term.input.write('文\r/send demo 测试\r/quit\r')
    await term.done
    assert.deepEqual(term.calls, [])
    assert.deepEqual(calls, ['提前中文后', ['terminalAction', { kind: 'send', project: 'demo', text: '测试' }]])
    assert.equal(term.stopped(), 1)
  })

  test(`${mode}离线可执行 /version，显示未知且不调用聊天`, async t => {
    const term = await terminal(t, {}, temp(t), { recover: true, rows })
    term.update({ status: 'disconnected' })
    const log = t.mock.method(console, 'log', () => {})
    term.input.write('/version\r')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.match(rows ? term.output() : log.mock.calls.at(-1).arguments[0], /Host 未知/)
    term.input.write('/quit\r')
    await term.done
    assert.deepEqual(term.calls, [])
  })

  test(`${mode}断线后可退出，离线命令不执行`, async t => {
    const term = await terminal(t, {}, temp(t), { recover: true, rows })
    term.update({ status: 'disconnected' })
    term.input.write('/send demo 禁发\r\x03' + (rows ? '\x03' : '/quit\r'))
    await term.done
    assert.deepEqual(term.calls, [])
    assert.equal(term.stopped(), 1)
  })
}

test('普通终端忽略环境变量注入的预览标志', async t => {
  const previous = process.env.NERUKO_PREVIEW
  process.env.NERUKO_PREVIEW = 'live abcdef12'
  t.after(() => {
    if (previous === undefined) delete process.env.NERUKO_PREVIEW
    else process.env.NERUKO_PREVIEW = previous
  })
  const term = await terminal(t)
  assert.doesNotMatch(term.output(), /PREVIEW/)
})

for (const piped of [false, true]) {
  test(`${piped ? '管道' : '逐行'}预览开屏标明模式和版本`, async t => {
    const preview = 'demo abcdef12'
    if (!piped) {
      const term = await terminal(t, {}, temp(t), { TERM: 'dumb', preview })
      assert.match(term.output(), /^PREVIEW demo abcdef12\n/)
      return
    }
    const input = new PassThrough()
    t.mock.getter(process, 'stdin', () => input)
    const logs = t.mock.method(console, 'log', () => {})
    input.end('/quit\n')
    await runTerminal({ call: async () => [] }, 'chat', [], undefined, preview)
    assert.match(logs.mock.calls[0].arguments[0], /^PREVIEW demo abcdef12/)
  })
}

test('逐行 dumb 断线和恢复各自另起一行，完整显示编辑中的草稿', async t => {
  const term = await terminal(t, {}, temp(t), { recover: true, TERM: 'dumb' })
  term.input.write('测试草稿')
  term.update({ status: 'disconnected' })
  assert.match(term.output(), /测试草稿\r?\n.*正在重连.*> 测试草稿$/)
  term.input.write('甲\r乙')
  term.update({ status: 'connected', client: term.client, conversation: { entries: [] }, inbox: [{ id: 1 }] })
  assert.match(term.output(), /甲乙\r?\n.*> 测试草稿甲乙$/)
  assert.deepEqual(term.calls, [])
  term.input.write('\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['测试草稿甲乙'])
})

test('恢复会话不会将输入中的草稿写到重定向的输出', async t => {
  const redirected = Object.assign(new PassThrough(), { isTTY: false })
  let errors = ''
  redirected.on('data', chunk => { errors += chunk })
  t.mock.getter(process, 'stderr', () => redirected)
  const term = await terminal(t, {}, temp(t), { recover: true, isTTY: false })
  term.input.write('秘密草稿')
  term.update({ status: 'disconnected' })
  term.input.write('保密\r\x03/quit\r')
  await term.done
  assert.doesNotMatch(term.output() + errors, /秘密|草稿|保密/)
  assert.deepEqual(term.calls, [])
})

test('旧命令回执丢失后逐行重绘保留下一行插入点', async t => {
  const term = await terminal(t, {}, temp(t), { recover: true })
  const pending = Promise.withResolvers()
  term.client.call = () => pending.promise
  t.mock.method(console, 'error', () => {})
  term.input.write('/projects\r前后\x1b[D')
  await new Promise(resolve => setImmediate(resolve))
  term.update({ status: 'disconnected' })
  pending.reject(Error('旧请求中断'))
  await new Promise(resolve => setImmediate(resolve))
  term.update({ status: 'connected', client: term.client, conversation: { entries: [] }, inbox: [] })
  term.input.write('中\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['前中后'])
})

test('恢复会话终止时传递 SDK 的错误', async t => {
  const term = await terminal(t, {}, temp(t), { recover: true })
  const error = Error('Host 数据目录已改变')
  term.fail(error)
  await assert.rejects(term.done, cause => cause === error)
  assert.equal(term.stopped(), 1)
})

test('逐行 TTY 首次 Ctrl+C 清空草稿，连续两次才退出', async t => {
  const term = await terminal(t)
  term.input.write('旧草稿\x03新消息\r')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(term.calls, ['新消息'])
  term.input.write('\x03\x03')
  await term.done
  assert.equal(term.input.listenerCount('keypress'), 0)
})

test('TTY 按窗口去重，展示历史、在途回答、排队与待决变化，退出不取消工作', async t => {
  const first = { id: 1, role: 'user', text: '历史问题' }
  const second = { id: 2, role: 'assistant', text: '其他端的回答' }
  const view = { entries: [first, second], running: false, queued: 0 }
  const term = await terminal(t, { entries: [first], running: true, partial: '正在写', queued: 2 })
  term.conversation.push(view)
  term.conversation.push(view)
  term.conversation.push({ ...view, entries: [second] })
  term.conversation.push(view)
  term.inbox.push([{ id: 1 }, { id: 2 }])
  term.inbox.push([{ id: 2 }])
  term.input.write('继续\r/quit\r')
  await term.done
  const output = term.output()
  assert.ok(output.startsWith(logo))
  assert.equal(output.match(/\( -\.- \)/g)?.length, 1)
  assert.ok(output.includes('/quit\n\n历史问题'))
  assert.match(output, /正在写.*排队 2/)
  assert.equal(output.match(/其他端的回答\n\n(?!\n)/g)?.length, 1)
  assert.equal(output.match(/历史问题/g)?.length, 2)
  assert.match(output, /新增 1 件待决/)
  assert.match(output, /还有 1 件待决/)
  assert.deepEqual(term.calls, ['继续'])
  term.conversation.push({ entries: [], running: true })
  term.inbox.push([])
  assert.equal(term.output(), output)
  assert.equal(term.input.isPaused(), true)
  assert.equal(term.conversation.stops, 1)
  assert.equal(term.inbox.stops, 1)
})

test('TTY 清除本地输入回显，按记录显示同文两轮，只在回答后空行', async t => {
  const term = await terminal(t)
  const question = 'Hi 你现在用什么模型呢'
  const entries = []
  for (const id of [1, 3]) {
    term.input.write(question + '\r')
    await new Promise(resolve => setImmediate(resolve))
    assert.match(term.output(), /\r\n\x1b\[1A\x1b\[1G\x1b\[0J/)
    entries.push({ id, role: 'user', text: question })
    term.conversation.push({ entries, running: true })
    entries.push({ id: id + 1, role: 'assistant', text: '测试模型。' })
    term.conversation.push({ entries })
  }
  term.input.write('/quit\r')
  await term.done
  assert.deepEqual(term.calls, [question, question])
  const output = term.output()
  assert.equal(output.split(`${question}\n`).length - 1, 2)
  assert.ok(!output.includes(`> ${question}\n`))
  assert.ok(!output.includes(`${question}\n\n`))
  assert.equal(output.split('Neruko: 测试模型。\n\n').length - 1, 2)
})

test('逐行 TTY 思考提示每 400ms 换帧，保留排队状态和草稿', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const waiting = { entries: [], running: true, partial: '', queued: 2 }
  const term = await terminal(t, waiting)
  assert.ok(term.output().includes('Neruko: (・_・) 正在思考.  排队 2  > '))
  term.input.write('前后\x1b[D')
  for (const dots of ['..', '...', '.']) {
    const before = term.output()
    t.mock.timers.tick(399)
    assert.equal(term.output(), before)
    t.mock.timers.tick(1)
    assert.ok(term.output().slice(before.length).includes(`Neruko: (・_・) 正在思考${dots}  排队 2  > 前后`))
  }
  for (const [view, expected] of [
    [{ ...waiting, partial: '开头' }, 'Neruko: 开头'],
    [{ entries: [{ id: 1, role: 'assistant', text: '完成' }] }, 'Neruko: 完成'],
    [{ entries: [], failed: true }, '本次回答失败。'],
  ]) {
    const start = term.output().length
    term.conversation.push(view)
    const update = term.output().slice(start)
    assert.ok(update.includes(expected))
    assert.doesNotMatch(update, /正在思考/)
    const before = term.output()
    t.mock.timers.tick(1200)
    assert.equal(term.output(), before)
    term.conversation.push(waiting)
    assert.ok(term.output().slice(before.length).includes('Neruko: (・_・) 正在思考.  排队 2  > 前后'))
  }
  term.input.write('中\r/quit\r')
  await term.done
  assert.deepEqual(term.calls, ['前中后'])
  const closed = term.output()
  t.mock.timers.tick(1200)
  assert.equal(term.output(), closed)
})

for (const [name, options] of [['输出重定向', { isTTY: false }], ['TERM=dumb', { TERM: 'dumb' }]]) {
  test(`逐行 ${name} 时静态显示思考提示，不重复写入`, async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const term = await terminal(t, { running: true }, temp(t), options)
    const before = term.output()
    assert.ok(before.includes('Neruko: (・_・) 正在思考...  > '))
    t.mock.timers.tick(1200)
    assert.equal(term.output(), before)
    term.input.write('/quit\n')
    await term.done
  })
}

test('TTY 失败只提示一次，隐藏内部错误，显式中止才调用共享中止操作', async t => {
  const term = await terminal(t)
  const failed = { entries: [], failed: true, queued: 1, error: '内部异常' }
  term.conversation.push(failed)
  term.conversation.push({ ...failed, queued: 2 })
  assert.equal(term.output().match(/回答失败/g)?.length, 1)
  term.conversation.push({ entries: [], failed: false })
  term.conversation.push(failed)
  term.input.write('/abort\r/quit\r')
  await term.done
  assert.equal(term.output().match(/回答失败/g)?.length, 2)
  assert.doesNotMatch(term.output(), /内部异常/)
  assert.deepEqual(term.calls, ['abortConversation'])
})

const logo = [' '.repeat(47) + '/\\_/\\', ' '.repeat(46) + '( -.- )', ' '.repeat(47) + '> ^ <'].join('\n')
const titlePad = ' '.repeat(41)

async function opening(t, dir, options) {
  const warnings = t.mock.method(console, 'warn', () => {})
  const term = await terminal(t, {}, dir, options)
  term.input.write('/quit\r')
  await term.done
  return { text: term.output(), warnings: warnings.mock.calls.map(call => format(...call.arguments)) }
}

test('开屏各行居中，窄屏按命令换行，空一行后从左侧输入', async t => {
  const { text } = await opening(t, temp(t), { columns: 27 })
  const [ears, face, paws, title, first, second, gap, prompt] = text.split('\n')
  assert.deepEqual([ears, face, paws], ['           /\\_/\\', '          ( -.- )', '           > ^ <'])
  assert.equal(title, '     Neruko · 1 件待决')
  assert.equal(first, '/brief  /status  /projects')
  assert.equal(second, '   /timers  /help  /quit')
  assert.equal(gap, '')
  assert.ok(prompt.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').startsWith('> '))
})

test('TTY 关闭开屏后保留待决提示，删除覆盖后重开恢复默认标志', async t => {
  const dir = temp(t)
  const file = join(dir, 'terminal.json')
  writeFileSync(file, JSON.stringify({ logo: false }))
  await t.test('关闭', async t => {
    const { text, warnings } = await opening(t, dir)
    assert.deepEqual(warnings, [])
    assert.match(text, /^Neruko · 1 件待决/)
    assert.doesNotMatch(text, /\( -\.- \)/)
  })
  writeFileSync(file, '{}')
  await t.test('恢复', async t => {
    const { text, warnings } = await opening(t, dir)
    assert.deepEqual(warnings, [])
    assert.ok(text.startsWith(`${logo}\n${titlePad}Neruko · 1 件待决`))
  })
})

for (const [problem, content] of [['JSON 损坏', 'private-value{'], ['logo 非布尔值', '{"logo":"private-value"}']]) {
  test(`TTY ${problem}时只警告一次，隐藏内容并使用默认标志`, async t => {
    const dir = temp(t)
    writeFileSync(join(dir, 'terminal.json'), content)
    const { text, warnings } = await opening(t, dir)
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(text + warnings[0], /private-value/)
    assert.ok(text.startsWith(`${logo}\n${titlePad}Neruko · 1 件待决`))
  })
}

test('气泡按角色覆盖，非法样式只回退对应一侧', t => {
  const dir = temp(t)
  const file = join(dir, 'terminal.json')
  const warnings = t.mock.method(console, 'warn', () => {})
  assert.deepEqual(terminalTheme(dir).bubbles, { user: 'rounded', neruko: 'plain', namePosition: 'inline' })
  writeFileSync(file, JSON.stringify({ bubbles: { user: 'plain' } }))
  assert.deepEqual(terminalTheme(dir).bubbles, { user: 'plain', neruko: 'plain', namePosition: 'inline' })
  assert.equal(warnings.mock.callCount(), 0)
  writeFileSync(file, JSON.stringify({ bubbles: { user: 'invalid', neruko: 'square' } }))
  assert.deepEqual(terminalTheme(dir).bubbles, { user: 'rounded', neruko: 'square', namePosition: 'inline' })
  assert.equal(warnings.mock.callCount(), 1)
  assert.match(warnings.mock.calls[0].arguments[0], /bubbles\.user/)
})

test('用户消息左对齐时色条随之移到左侧，保留正文缩进', t => {
  const dir = temp(t)
  const bubbles = { user: 'rail', userAlign: 'left' }
  writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ bubbles }))
  const theme = terminalTheme(dir)
  for (const columns of [48, 80]) {
    assert.deepEqual(message('user', '早上好\n  hi', columns, (_, text) => text, theme.bubbles),
      ['▐ 早上好', '▐   hi'])
  }
})

test('左半格色条紧贴第一列，不增加正文缩进', t => {
  const dir = temp(t)
  const bubbles = { user: 'rail', userAlign: 'left', userRail: '▌' }
  writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ bubbles }))
  const theme = terminalTheme(dir)
  assert.deepEqual(message('user', '你好\nHello', 48, (_, text) => text, theme.bubbles), ['▌ 你好', '▌ Hello'])
})

test('用户可将左侧色条替换为高亮的 >，不影响 Neruko', t => {
  const dir = temp(t)
  const bubbles = { user: 'rail', userAlign: 'left', userRail: '>' }
  writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ bubbles }))
  const theme = terminalTheme(dir)
  const paint = (role, text) => `[${role}]${text}`
  assert.deepEqual(message('user', '早上好', 48, paint, theme.bubbles), ['[user]> 早上好'])
  assert.deepEqual(message('assistant', '早。', 48, paint, theme.bubbles), ['[neruko]Neruko: 早。'])
})

test('自定义行内标题紧接正文，只在首行显示色条', t => {
  const dir = temp(t)
  const bubbles = { neruko: 'plain', namePosition: 'inline', heading: '▐ Neruko:' }
  writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ bubbles }))
  const theme = terminalTheme(dir)
  const rows = message('assistant', '早上好\n下一行', 14, (_, text) => text, theme.bubbles)
  assert.deepEqual(rows, ['▐ Neruko: 早上', '好', '下一行'])
})

test('独立标题只高亮标题行，拒绝控制字符并保留其余气泡配置', t => {
  const dir = temp(t)
  const file = join(dir, 'terminal.json')
  const warnings = t.mock.method(console, 'warn', () => {})
  for (const heading of ['(O_O) Neruko', '坏\x1b[2J标题']) {
    writeFileSync(file, JSON.stringify({ bubbles: { user: 'rounded', namePosition: 'above', heading } }))
    const { bubbles } = terminalTheme(dir)
    assert.equal(bubbles.user, 'rounded')
    const lines = message('assistant', '第一行\n  code()', 48, (role, text) => `[${role}]${text}`, bubbles)
    assert.deepEqual(lines, [heading.startsWith('坏') ? '[neruko]Neruko' : '[neruko](O_O) Neruko', '第一行', '  code()'])
  }
  assert.equal(warnings.mock.callCount(), 1)
})

const purpleLogo = `\x1b[38;2;198;120;221m${logo}\x1b[39m`
const userPrompt = '\x1b[38;2;97;175;239m>\x1b[39m '

test('回答高亮和鼠标可分别关闭，单色模式不做语法着色', async t => {
  const dir = temp(t)
  const term = await terminal(t, {}, dir)
  const file = join(dir, 'terminal.json')
  assert.equal(terminalTheme(dir).avatarDepth, 24)
  writeFileSync(file, '{"avatar":false}')
  assert.equal(terminalTheme(dir).avatarDepth, 0)
  assert.equal(terminalTheme(dir).highlight, true)
  assert.equal(terminalTheme(dir).mouse, true)
  writeFileSync(file, JSON.stringify({ theme: 'one-dark', mouse: false, colors: { keyword: 'red' } }))
  assert.equal(terminalTheme(dir).mouse, false)
  assert.equal(terminalTheme(dir).paint('keyword', 'let'), '\x1b[31mlet\x1b[39m')
  process.env.NO_COLOR = '1'
  assert.equal(terminalTheme(dir).avatarDepth, 0)
  assert.equal(terminalTheme(dir).highlight, false)
  process.env.NO_COLOR = ''
  for (const config of [{ theme: 'mono' }, { highlight: false }]) {
    writeFileSync(file, JSON.stringify(config))
    assert.equal(terminalTheme(dir).highlight, false)
    assert.equal(terminalTheme(dir).mouse, true)
  }
  term.input.write('/quit\r')
  await term.done
})

test('one-dark 按用途设置真彩前景，正文和提示符后的空格沿用终端默认颜色', async t => {
  const dir = temp(t)
  writeFileSync(join(dir, 'terminal.json'), '{"theme":"one-dark"}')
  const entries = [{ id: 1, role: 'user', text: '问题' }, { id: 2, role: 'assistant', text: '回答\n\n' }]
  const term = await terminal(t, { entries, running: true, partial: '正在写', queued: 2 }, dir)
  term.conversation.push({ entries, running: true })
  term.conversation.push({ entries, failed: true })
  term.inbox.push([{ id: 1 }, { id: 2 }])
  term.input.write('/quit\r')
  await term.done
  const text = term.output()
  assert.ok(text.startsWith(`${purpleLogo}\n`))
  assert.ok(text.includes(`\n问题\n\x1b[38;2;198;120;221mNeruko:\x1b[39m 回答\n\n`))
  assert.doesNotMatch(text, /回答\n\n\n/)
  assert.ok(text.includes(`\x1b[38;2;198;120;221mNeruko:\x1b[39m 正在写  \x1b[38;2;229;192;123m排队 2\x1b[39m  ${userPrompt}`))
  assert.ok(text.includes('\x1b[38;2;224;108;117m本次回答失败。\x1b[39m'))
  assert.ok(text.includes(`\x1b[38;2;198;120;221mNeruko:\x1b[39m \x1b[38;2;86;182;194m(・_・) 正在思考.\x1b[39m  ${userPrompt}`))
  assert.ok(text.includes('\x1b[38;2;229;192;123m新增 1 件待决，输入 /brief 查看。\x1b[39m'))
  assert.doesNotMatch(text, /\x1b\[(?!38;2;\d+;\d+;\d+m|39m)[\d;]*m/)
})

for (const [name, config, expected, warningCount = 0] of [
  ['局部覆盖', { colors: { logo: '#E06C75' } }, `\x1b[38;2;224;108;117m${logo}\x1b[39m\n`],
  ['恢复终端默认色', { colors: { logo: 'default' } }, `${logo}\n`],
  ['非法颜色继承预设', { colors: { logo: 'private-value' } }, `${purpleLogo}\n`, 1],
  ['隐藏标志', { logo: false }, ''],
]) {
  test(`one-dark ${name}不影响提示符`, async t => {
    const dir = temp(t)
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ theme: 'one-dark', ...config }))
    const { text, warnings } = await opening(t, dir)
    assert.equal(warnings.length, warningCount)
    assert.doesNotMatch(text + warnings.join(''), /private-value/)
    assert.ok(text.startsWith(`${expected}${expected ? titlePad : ''}\x1b[38;2;198;120;221mNeruko\x1b[39m · \x1b[38;2;229;192;123m1 件待决\x1b[39m`))
    assert.ok(text.includes(userPrompt))
  })
}

for (const [depth, pattern] of [[8, /^\x1b\[38;5;(?:\d{1,2}|1\d\d|2[0-4]\d|25[0-5])m$/], [4, /^\x1b\[3[0-7]m$/]]) {
  test(`one-dark 在 ${depth} 位终端降级前景色`, async t => {
    const dir = temp(t)
    writeFileSync(join(dir, 'terminal.json'), '{"theme":"one-dark"}')
    const { text, warnings } = await opening(t, dir, { depth })
    assert.deepEqual(warnings, [])
    for (const code of text.match(/\x1b\[[\d;]*m/g)) {
      if (code !== '\x1b[39m') assert.match(code, pattern)
    }
    assert.ok(text.includes(`${logo}\x1b[39m\n`))
  })
}

for (const [name, config, noColor, expected] of [
  ['只给标志着色', {}, '', `\x1b[35m${logo}\x1b[39m`],
  ['mono 禁用颜色', { theme: 'mono' }, '', logo],
  ['NO_COLOR 非空禁用颜色', { theme: 'one-dark' }, '1', logo],
]) {
  test(`彩色 TTY ${name}`, async t => {
    const dir = temp(t)
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ ...config, colors: { logo: 'magenta' } }))
    const { text, warnings } = await opening(t, dir, { noColor })
    assert.deepEqual(warnings, [])
    assert.ok(text.startsWith(`${expected}\n${titlePad}Neruko · 1 件待决`))
    assert.doesNotMatch(text.slice(expected.length), /\x1b\[[\d;]*m/)
  })
}

test('上一轮失败后 CLI 和管道报告仍在排队的编号，管道继续处理 /abort', async t => {
  const getTheme = () => assert.fail('非交互模式不应读取终端配置')
  const calls = []
  const client = {
    async call(method) { calls.push(method); return [] },
    async submit() { return { submissionId: 42 } },
    async wait(id) { throw Object.assign(Error(`请求 ${id} 仍在排队，上一轮失败。请用新输入继续，或用 /abort 取消。`), { code: 'queued_after_failure' }) },
  }
  await assert.rejects(runTerminal(client, 'ask', ['继续'], getTheme), { code: 'queued_after_failure', message: /42.*排队/ })
  const input = new PassThrough()
  t.mock.getter(process, 'stdin', () => input)
  const logs = t.mock.method(console, 'log', () => {})
  const errors = t.mock.method(console, 'error', () => {})
  input.end('继续\n/abort\n/quit\n')
  await runTerminal(client, 'chat', [], getTheme)
  assert.equal(logs.mock.callCount(), 1)
  assert.match(logs.mock.calls[0].arguments[0], /^Neruko · 0 件待决/)
  assert.deepEqual(calls, ['pending', 'abortConversation'])
  assert.equal(errors.mock.callCount(), 1)
  assert.match(errors.mock.calls[0].arguments[0], /42.*排队.*\/abort/)
})

for (const source of ['conversation', 'inbox']) {
  test(`TTY ${source} 断线时无需再输入即可退出并提示重连`, async t => {
    const term = await terminal(t)
    term[source].disconnect(Error('offline'))
    await assert.rejects(term.done, error => /重连/.test(error.message) && !error.message.includes('offline'))
    assert.equal(term.input.isPaused(), true)
    assert.equal(term.conversation.stops, 1)
    assert.equal(term.inbox.stops, 1)
    assert.deepEqual(term.calls, [])
  })
}
