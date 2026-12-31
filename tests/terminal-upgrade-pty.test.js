import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters as plain } from 'node:util'
import { channel, endpoint } from '../src/local.js'

const old = 'a'.repeat(40), next = 'b'.repeat(40)
const root = join(import.meta.dirname, '..')
const entries = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, role: 'assistant', text: `历史${i + 1}` }))

// stdin and stdout of the driver are pipes. Only the CLI owns the slave tty.
const driver = `
import fcntl, os, pty, select, struct, subprocess, sys, termios
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, int(sys.argv[1]), 0, 0))
if 'COPY_TEST' in os.environ: os.environ['PATH'] = os.environ['HOME']
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
while True:
    for fd in select.select([0, master], [], [])[0]:
        try: data = os.read(fd, 65536)
        except OSError: data = b''
        if not data: sys.exit(child.wait())
        os.write(master if fd == 0 else 1, data)
`

async function fixture(t, mode, columns = 80) {
  const home = realpathSync(mkdtempSync('/tmp/neruko-pty-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const base = join(home, '.local/share/neruko'), data = join(home, 'data')
  mkdirSync(data)
  for (const commit of [old, next]) {
    const dir = join(base, 'releases', commit)
    mkdirSync(dir, { recursive: true })
    for (const name of ['package.json', 'neruko.js', 'src', 'assets/neruko-perch.json'])
      cpSync(join(root, name), join(dir, name), { recursive: true })
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
    writeFileSync(join(dir, '.neruko-release.json'), JSON.stringify({ commit }))
  }
  symlinkSync(`releases/${old}`, join(base, 'current'))
  // Record actual IPC children, including a candidate that fails before opening its socket.
  writeFileSync(join(home, 'probe.cjs'), `
    if (process.send) {
      const { basename, dirname } = require('node:path')
      const commit = basename(dirname(process.argv[1]))
      require('node:fs').appendFileSync(process.env.HOME + '/starts', commit + ' ' + process.pid + '\\n')
      if (commit === '${next}') {
        if (${mode === 'fail'}) throw Error('simulated startup failure')
        if (${mode === 'pause'}) {
          require('node:fs').writeSync(1, 'CANDIDATE-PAUSED')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
        }
      }
    }`)
  let commit = old, peer, offer, publish
  const calls = []
  const server = createServer(socket => {
    const wire = channel(socket, { server: true })
    wire.listen(({ id, method }) => {
      calls.push(method)
      if (method === 'watchConversation') {
        peer = wire
        // Put a right-aligned bubble border under the flash.
        const history = mode === 'copy' ? entries.map(entry => entry.id === 80
          ? { ...entry, text: '历史80\n末行' } : { ...entry, role: 'user' }) : entries
        publish = state => wire.send({ id, value: { entries: history, before: null, ...state } })
        return publish(mode === 'stream' && commit === next ? { running: true, partial: '流式内容' } : {})
      }
      if (method === 'watchActions') offer = () => wire.send({ id, value: [{
        kind: 'send', id: 'demo', project: 'demo', address: 'test', status: 'pending', text: '请确认',
      }] })
      if (method !== 'unwatch') wire.send({ id, value: method === 'version' ? { commit } : [] })
    }, () => {})
  })
  server.listen(endpoint(data))
  await once(server, 'listening')
  t.after(() => server.close())
  if (mode === 'copy') {
    for (const tool of ['pbcopy', 'wl-copy']) {
      writeFileSync(join(home, tool), `#!${process.execPath}
        const fs = require('node:fs')
        fs.appendFileSync(process.env.HOME + '/copies', fs.readFileSync(0, 'utf8') + '\\n')
      `, { mode: 0o700 })
    }
  }
  const proc = spawn('python3', ['-I', '-c', driver, String(columns), process.execPath, 'neruko.js', 'chat'], {
    cwd: join(base, 'current'), detached: true,
    env: { PATH: process.env.PATH, HOME: home, NERUKO_HOME: data, TERM: 'xterm-256color',
      ...(mode === 'copy' && { COPY_TEST: '1', WAYLAND_DISPLAY: 'fake' }),
      ...(mode === 'selection' && { SSH_TTY: 'test', COLORTERM: 'truecolor' }),
      NODE_OPTIONS: `--require=${home}/probe.cjs` },
  })
  const exit = once(proc, 'close')
  exit.catch(() => {}) // The driver may fail to spawn before the first frame.
  t.after(() => {
    if (proc.exitCode === null && proc.pid) process.kill(-proc.pid, 'SIGKILL')
  })
  let output = ''
  for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
  async function wait(text, source = () => output) {
    for (let i = 0; i < 400; i++) {
      if (plain(source()).includes(text)) return
      if (proc.exitCode !== null) break
      await delay(25)
    }
    assert.fail(`Missing ${text}, RPC ${calls}, output ${plain(output).slice(-1500)}`)
  }
  await wait(mode === 'copy' ? '0 Agents' : 'Host aaaaaaa · TUI aaaaaaa')
  return {
    copies: () => readFileSync(join(home, 'copies'), 'utf8'),
    colors: settings => writeFileSync(join(data, 'terminal.json'), JSON.stringify(settings)),
    wait, send: text => proc.stdin.write(text), offer: () => offer(), finish: () => publish({}),
    starts: () => readFileSync(join(home, 'starts'), 'utf8').trim().split('\n').map(row => row.split(' ')),
    screen: () => output.split('\x1b[?1049h').at(-1),
    deploy() {
      symlinkSync(`releases/${next}`, join(base, 'switch'))
      renameSync(join(base, 'switch'), join(base, 'current'))
      commit = next
      peer.close()
    },
    async quit() {
      proc.stdin.write('/quit\r')
      assert.deepEqual(await exit, [0, null])
      assert.equal(calls.filter(method => method === 'attach').length, 1)
      assert.deepEqual(calls.filter(method => ['decideAction', 'submit', 'send', 'terminalAction'].includes(method)), [])
      assert.ok(output.includes('\x1b[?1049l'))
    },
  }
}

for (const columns of [40, 80]) {
  test('TUI-09 ' + columns + ' 列 PTY 聊天和草稿拖选后右上角闪现一秒，原位恢复', { timeout: 15000 }, async t => {
    const tty = await fixture(t, 'copy', columns)
    tty.send('草稿\x1b[D')
    await tty.wait('> 草稿')
    function rows() {
      const lines = []
      for (const [, row, line] of tty.screen().matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g))
        lines[Number(row) - 1] = line
      return lines
    }
    const chat = rows().findIndex(line => plain(line).includes('历史80')) + 1
    assert.ok(chat > 1)
    const flash = '\x1b[' + (columns - 8) + 'G\x1b[7m Copied! \x1b[27m'
    for (const [row, from, to] of [[chat, 9, 14], [22, 3, 6]]) {
      const before = rows(), first = before[0]
      assert.match(plain(first), /╰─+╯$/)
      const mouse = (code, x, end) => '\x1b[<' + code + ';' + x + ';' + row + end
      tty.send(mouse(0, from, 'M') + mouse(32, to, 'M') + mouse(0, to, 'm'))
      await t.waitFor(() => assert.match(rows()[0], /Copied!/), { interval: 20, timeout: 3000 })
      assert.equal(rows()[0], first + flash)
      const during = rows()
      assert.equal(during.length, 24)
      assert.deepEqual(during.slice(1, 17).map(plain), before.slice(1, 17).map(plain))
      assert.equal(plain(during[21]), plain(before[21]))
      assert.equal(tty.copies(), row === chat ? '历史80\n' : '历史80\n草稿\n')
      await delay(750)
      assert.equal(rows()[0], first + flash)
      await t.waitFor(() => assert.equal(rows()[0], first), { interval: 20, timeout: 750 })
      // The portrait blinks independently in rows 18–21.
      assert.deepEqual(rows().slice(0, 17), [first, ...during.slice(1, 17)])
      assert.deepEqual(rows().slice(21), during.slice(21))
      assert.ok(tty.screen().endsWith('\x1b[22;5H'))
    }
    tty.send('原')
    await tty.wait('草原稿')
    tty.send('\x03')
    await tty.quit()
  })
}

test('TUI-06 全屏 PTY 拖选、Copy 和热切换主题，保持草稿与弹窗隔离', { timeout: 15000 }, async t => {
  const tty = await fixture(t, 'selection')
  async function raw(token) {
    for (let i = 0; i < 120; i++) {
      if (tty.screen().includes(token)) return
      await delay(25)
    }
    assert.fail('未收到 ' + JSON.stringify(token))
  }
  const osc = text => '\x1b]52;c;' + Buffer.from(text).toString('base64') + '\x07'
  tty.send('甲乙\x1b[13;2u草稿\x1b[D')
  await tty.wait('草稿')
  tty.colors({ theme: 'one-dark' })
  await raw('\x1b[7m\x1b[38;2;171;178;191m稿')
  tty.colors({ colors: { fg: '#123456' } })
  await raw('\x1b[7m\x1b[38;2;18;52;86m稿')
  tty.send('\x1b[<0;3;21M\x1b[<32;6;22M\x1b[<0;6;22m')
  await tty.wait('Copy')
  tty.send('\x1b[<0;3;23M\x1b[<0;3;23m')
  await raw(osc('甲乙\n草稿'))
  const frame = tty.screen().replace(/\x1b\[[\d;]*m/g, '')
  const row = [...frame.matchAll(/\x1b\[(\d+);1H\x1b\[2KNeruko: 历史80/g)].at(-1)?.[1]
  assert.ok(row)
  tty.send('\x1b[<0;9;' + row + 'M\x1b[<32;14;' + row + 'M\x1b[<0;14;' + row + 'm\x18')
  await raw(osc('历史80'))
  tty.offer()
  await tty.wait('操作确认')
  tty.send('\x18\x03')
  await delay(100)
  assert.equal(tty.screen().split('\x1b]52;c;').length, 5)
  assert.equal(tty.screen().split(osc('甲乙\n草稿')).length, 3)
  assert.equal(tty.screen().split(osc('历史80')).length, 3)
  assert.ok(!tty.screen().includes('Copied!'))
  tty.send('原')
  await tty.wait('草原稿')
  tty.send('\x03')
  await tty.quit()
})

describe('terminal upgrade on a PTY', { concurrency: true, timeout: 25000 }, () => {
  test('editing and confirmation delay the switch, preserving scroll position and cursor', async t => {
    const tty = await fixture(t)
    tty.send('提醒我\x1b[D\x1b[5~')
    await tty.wait('> 提醒我')
    await tty.wait('Ctrl+End ↓')
    // Compare a visible message's physical row across separate alternate screens.
    const position = () => tty.screen().replace(/\x1b\[[\d;]*m/g, '')
      .match(/\x1b\[(\d+);1H\x1b\[2KNeruko: 历史67/)?.[1]
    const reading = position()
    assert.ok(reading)
    tty.deploy()
    const editing = setInterval(() => tty.send('\x1b[C\x1b[D'), 400)
    try { await tty.wait('Host bbbbbbb · TUI aaaaaaa') } finally { clearInterval(editing) }
    await delay(1000)
    assert.equal(tty.starts().length, 1)
    tty.offer()
    await tty.wait('[ 确认 Enter ]')
    await delay(2500)
    assert.equal(tty.starts().length, 1)
    tty.send('\x03')
    await tty.wait('Host bbbbbbb · TUI bbbbbbb')
    const starts = tty.starts()
    assert.deepEqual(starts.map(([sha]) => sha), [old, next])
    assert.notEqual(starts[0][1], starts[1][1])
    assert.equal(position(), reading)
    assert.match(plain(tty.screen()), /> 提醒我/)
    assert.ok(tty.screen().includes('\x1b[22;7H'))
    tty.send('一')
    await tty.wait('> 提醒一我')
    tty.send('\x03')
    await tty.quit()
  })

  test('streaming defers the upgrade and /version reports the old process separately', async t => {
    const tty = await fixture(t, 'stream')
    tty.deploy()
    await tty.wait('流式内容')
    await tty.wait('Host bbbbbbb · TUI aaaaaaa 版本不一致 ↑')
    tty.send('/version\r')
    await tty.wait('TUI ' + old)
    await tty.wait('Host ' + next)
    await tty.wait('已部署 ' + next)
    await tty.wait('TUI 可更新至 ' + next)
    await delay(2300)
    assert.equal(tty.starts().length, 1)
    tty.finish()
    await tty.wait('Host bbbbbbb · TUI bbbbbbb')
    await tty.quit()
  })

  test('idle terminal switches without a keystroke', async t => {
    const tty = await fixture(t)
    tty.deploy()
    await tty.wait('Host bbbbbbb · TUI bbbbbbb')
    assert.deepEqual(tty.starts().map(([sha]) => sha), [old, next])
    await tty.quit()
  })

  test('input during handoff becomes a multiline draft without submitting', async t => {
    const tty = await fixture(t, 'pause')
    tty.deploy()
    await tty.wait('CANDIDATE-PAUSED')
    tty.send('草稿\r继续')
    await tty.wait('Host bbbbbbb · TUI bbbbbbb')
    await tty.wait('继续', tty.screen)
    const draft = plain(tty.screen())
    tty.send('\x03')
    await tty.quit()
    assert.match(draft, /> 草稿  继续/)
  })

  test('bracketed paste spanning the first frame stays in the draft', async t => {
    const tty = await fixture(t, 'pause')
    tty.deploy()
    await tty.wait('CANDIDATE-PAUSED')
    assert.ok(!tty.screen().includes('\x1b[?2004l'))
    tty.send('\x1b[200~/send demo ')
    await tty.wait('Host bbbbbbb · TUI bbbbbbb')
    tty.send('text\r下一行\x1b[201~')
    await tty.wait('下一行', tty.screen)
    assert.match(plain(tty.screen()), /\/send demo text  下一行/)
    tty.send('\x03')
    await tty.quit()
  })

  test('startup failure restores the previous release without a retry loop', async t => {
    const tty = await fixture(t, 'fail')
    tty.send('草稿前后\x1b[D')
    await tty.wait('> 草稿前后')
    tty.deploy()
    await tty.wait('终端更新失败，已恢复 TUI aaaaaaa')
    await delay(2500)
    assert.deepEqual(tty.starts().map(([sha]) => sha), [old, next, old])
    tty.send('中')
    await tty.wait('> 草稿前中后', tty.screen)
    tty.send('\x03')
    await tty.quit()
  })
})
