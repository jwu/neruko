import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { screenInput, copyShortcuts } from '../src/terminal-input.js'

test('TUI-13 显示当前终端能用的复制键，隐藏兼容键，远程不推断客户端平台', () => {
  for (const os of ['win32', 'linux']) {
    const keys = copyShortcuts(os, {})
    assert.equal(keys.hint, 'Ctrl+C')
    assert.ok(keys.accept('\x1b[99;9u'))
    assert.equal(keys.hint, 'Ctrl+C')
  }
  const mac = copyShortcuts('darwin', { TERM_PROGRAM: 'ghostty' })
  assert.equal(mac.hint, '')
  assert.ok(mac.accept('\x18'))
  assert.equal(mac.hint, '')
  assert.ok(mac.accept('\x03'))
  assert.equal(mac.hint, 'Ctrl+C')
  assert.ok(mac.accept('\x1b[99;9u'))
  assert.equal(mac.hint, 'Cmd+C')
  assert.ok(mac.accept('\x1b[99;5u'))
  assert.equal(mac.hint, 'Cmd+C')
  for (const key of ['SSH_CLIENT', 'SSH_CONNECTION', 'SSH_TTY']) {
    const remote = copyShortcuts('linux', { [key]: 'test' })
    assert.equal(remote.hint, '')
    assert.ok(!remote.accept('\x1b[99;3u'))
    assert.ok(remote.accept('\x1b[99;9u'))
    assert.equal(remote.hint, '')
    assert.ok(remote.accept('\x1b[99;5u'))
    assert.equal(remote.hint, 'Ctrl+C')
  }
})

function capture(t) {
  const source = new PassThrough()
  const input = screenInput(source)
  t.after(() => input.dispose())
  const events = []
  input.on('scroll', event => events.push(event))
  return { source, input, events }
}

test('逐字节接收鼠标报告不改写草稿，Ctrl+C 仍中断，关闭 readline 时恢复终端模式', t => {
  const { source, input, events } = capture(t)
  const raw = []
  source.setRawMode = value => raw.push(value)
  const rl = createInterface({ input, terminal: true, prompt: '' })
  let interrupts = 0
  rl.on('SIGINT', () => interrupts++)
  for (const byte of Buffer.from('草🐈\x1b[<64;1;17M稿')) source.write(Buffer.of(byte))
  source.write('\x1b[<73;12;2M\x1b[<66;1;1M\x1b[<2;4;5M\x1b[<2;4;5m\x1b[<64;1;\x03')
  assert.equal(rl.line, '草🐈稿')
  assert.equal(interrupts, 1)
  assert.deepEqual(events, [
    { type: 'wheel', lines: -1, x: 1, y: 17 },
    { type: 'wheel', lines: 5, x: 12, y: 2 },
  ])
  rl.close()
  assert.deepEqual(raw, [true, false])
})

test('Kitty 查询答复逐字节到达时不进入草稿，只有成功答复触发 graphics', t => {
  const { source, input, events } = capture(t)
  const rl = createInterface({ input, terminal: true, prompt: '' })
  t.after(() => rl.close())
  input.on('graphics', () => events.push('graphics'))
  for (const byte of Buffer.from('草🐈\x1b_Gi=52418;OK\x1b\\稿')) source.write(Buffer.of(byte))
  source.write('\x1b[1;5H\x1b_Gi=52418;EINVAL: bad image\x1b\\\x1b[<64;2;3M好')
  assert.equal(rl.line, '草🐈稿好')
  assert.deepEqual(events, ['graphics', { type: 'top' }, { type: 'wheel', lines: -1, x: 2, y: 3 }])
})

test('未终止的图形答复超时后不吞掉后续草稿', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { source, input } = capture(t)
  const rl = createInterface({ input, terminal: true, prompt: '' })
  t.after(() => rl.close())
  source.write('草\x1b_Gi=52418;OK')
  t.mock.timers.tick(1000)
  source.write('稿')
  assert.equal(rl.line, '草稿')
})

test('其他图像编号原样透传，分包错误答复不触发 graphics', async t => {
  const { source, input, events } = capture(t)
  input.on('graphics', () => events.push('graphics'))
  const other = '\x1b_Gi=524180;OK\x1b\\'
  let text = ''
  input.on('data', chunk => { text += chunk })
  source.write(`${other}\x1b_Gi=52418;ENOENT: file missing\x1b`)
  source.end('\\')
  await once(input, 'end')
  assert.equal(text, other)
  assert.deepEqual(events, [])
})

test('Ctrl+C 能打断未完成的图形答复，流结束时丢弃残缺答复', async t => {
  const { source, input, events } = capture(t)
  input.on('graphics', () => events.push('graphics'))
  input.on('data', chunk => events.push(chunk.toString()))
  source.write('\x1b_Gi=52418;OK\x03继续')
  source.end('\x1b_Gi=52418;OK\x1b')
  await once(input, 'end')
  assert.deepEqual(events, ['\x03继续'])
})

test('本机 macOS 每次滚动一行，其他终端快速滚动时加速，换向和连发时复位', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { source, events } = capture(t)
  for (const [time, button] of [[0, 64], [50, 64], [51, 64], [85, 65]]) {
    now = time
    source.write(`\x1b[<${button};2;1M`)
  }
  const localMac = process.platform === 'darwin' &&
    !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY
  assert.deepEqual(events.map(event => event.lines), [-1, localMac ? -1 : -2, -1, 1])
})

test('左键按下、拖动、释放和导航按键与普通输入保持原有顺序', async t => {
  const { source, input, events } = capture(t)
  input.on('data', chunk => events.push(chunk.toString()))
  source.write('a\x1b[<0;80;2M\x1b[<32;80;5M\x1b[<0;80;5mb\x1b[1;')
  source.end('5H\x1b[1;5F\x1b[1;6A\x1b[1;6B\x1b[7;5~\x1b[8;5~')
  await once(input, 'end')
  assert.deepEqual(events, [
    'a', { type: 'press', x: 80, y: 2 }, { type: 'drag', x: 80, y: 5 },
    { type: 'release', x: 80, y: 5 }, 'b', { type: 'top' }, { type: 'bottom' },
    { type: 'previous' }, { type: 'next' }, { type: 'top' }, { type: 'bottom' },
  ])
})

test('TUI-14 增强复制按键逐字节输入只转发按下，重复与释放不改写草稿', async t => {
  const { source, input } = capture(t)
  let received = ''
  input.on('data', chunk => { received += chunk.toString('latin1') })
  const keys = 'a\x1b[99;9:1u\x1b[99;9:2u\x1b[99;9:3ub\x1b[99;5:1u\x1b[99;5:3u\x1b[27;5;99~c'
  for (const byte of Buffer.from(keys)) source.write(Buffer.of(byte))
  source.end()
  await once(input, 'end')
  assert.equal(received, 'a\x1b[99;9ub\x1b[99;5u\x1b[99;5uc')
})

test('其他按键逐字节透传，输入结束时丢弃残缺的鼠标报告', async t => {
  const { source, input, events } = capture(t)
  const keys = Buffer.from('\x1b[13;2u\x1b[99;5u\x1b\r\x1b[A\x1b[1;5D\x1b[5~\x1b[200~中文\x1b[201~')
  const chunks = []
  input.on('data', chunk => chunks.push(chunk))
  for (const byte of keys) source.write(Buffer.of(byte))
  source.end('\x1b[<64;1;')
  await once(input, 'end')
  assert.deepEqual(Buffer.concat(chunks), keys)
  assert.deepEqual(events, [])
})

test('单独的 Escape 能送达，释放输入流时清除等待中的按键和监听', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { source, input } = capture(t)
  let text = ''
  input.on('data', chunk => { text += chunk })
  source.write('\x1b')
  t.mock.timers.tick(500)
  assert.equal(text, '\x1b')
  source.write('\x1b')
  input.dispose()
  assert.equal(source.listenerCount('data'), 0)
  assert.equal(source.listenerCount('end'), 0)
  t.mock.timers.tick(500)
  assert.equal(text, '\x1b')
})
