import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters as plain } from 'node:util'
import width from 'string-width'
import { channel, endpoint } from '../src/local.js'

const old = 'a'.repeat(40), next = 'b'.repeat(40)
const root = join(import.meta.dirname, '..')
const entries = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, role: 'assistant', text: `历史${i + 1}` }))

// stdin and stdout of the driver are pipes. Only the CLI owns the slave tty.
const driver = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, int(sys.argv[1]), 0, 0))
os.environ['PATH'] = os.environ['HOME']
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
while True:
    for fd in select.select([0, master, 3], [], [])[0]:
        if fd == 3:
            columns = os.read(fd, 1)[0]
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 24, columns, 0, 0))
            # The detached driver group has no controlling terminal.
            os.killpg(os.getpgrp(), signal.SIGWINCH)
            continue
        try: data = os.read(fd, 65536)
        except OSError: data = b''
        if not data: sys.exit(child.wait())
        os.write(master if fd == 0 else 1, data)
`

async function fixture(t, mode, columns = 80, settings, platform = process.platform) {
  const home = realpathSync(mkdtempSync('/tmp/neruko-pty-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const base = join(home, '.local/share/neruko'), data = join(home, 'data')
  mkdirSync(data)
  if (settings) writeFileSync(join(data, 'terminal.json'), JSON.stringify(settings))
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
      Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} })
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
  const clipboard = mode === 'copy' || mode === 'regions'
  let commit = old, peer, offer, publish, notify
  const calls = []
  const server = createServer(socket => {
    const wire = channel(socket, { server: true })
    wire.listen(({ id, method }) => {
      calls.push(method)
      if (method === 'watchConversation') {
        peer = wire
        // Put a right-aligned bubble border under the flash.
        const history = mode === 'regions' ? [] : mode === 'copy' ? entries.map(entry => entry.id === 80
          ? { ...entry, text: '历史80\n末行' } : { ...entry, role: 'user' }) : entries
        publish = state => wire.send({ id, value: { entries: history, before: null, ...state } })
        return publish(mode === 'stream' && commit === next ? { running: true, partial: '流式内容' } : {})
      }
      if (method === 'watchNotifications' || method === 'watchTaskBriefs') notify = item => wire.send({ id, value: [item] })
      if (method === 'watchActions') offer = () => wire.send({ id, value: [{
        kind: 'send', id: 'demo', project: 'demo', address: 'test', status: 'pending', text: '请确认',
      }] })
      if (method !== 'unwatch') wire.send({ id, value: method === 'version' ? { commit } : [] })
    }, () => {})
  })
  server.listen(endpoint(data))
  await once(server, 'listening')
  t.after(() => server.close())
  if (clipboard) {
    writeFileSync(join(home, 'copies'), '')
    for (const tool of ['pbcopy', 'wl-copy', 'clip']) {
      writeFileSync(join(home, tool), `#!${process.execPath}
        const fs = require('node:fs')
        fs.appendFileSync(process.env.HOME + '/copies', JSON.stringify(fs.readFileSync(0, '${tool === 'clip' ? 'utf16le' : 'utf8'}')) + '\\n')
      `, { mode: 0o700 })
    }
  }
  const proc = spawn('python3', ['-I', '-c', driver, String(columns), process.execPath, 'neruko.js', 'chat'], {
    cwd: join(base, 'current'), detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, NERUKO_HOME: data, TERM: 'xterm-256color',
      NERUKO_MODELS: join(home, 'models.json'),
      ...(clipboard && { WAYLAND_DISPLAY: 'fake' }),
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
  await wait(clipboard || columns === 40 ? '0 Agents' : 'Host aaaaaaa · TUI aaaaaaa')
  return {
    copies: () => readFileSync(join(home, 'copies'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    publish: state => publish(state), notify: item => notify(item),
    colors: settings => writeFileSync(join(data, 'terminal.json'), JSON.stringify(settings)),
    wait, send: text => proc.stdin.write(text), offer: () => offer(), finish: () => publish({}),
    starts: () => readFileSync(join(home, 'starts'), 'utf8').trim().split('\n').map(row => row.split(' ')),
    resize: columns => proc.stdio[3].write(Buffer.from([columns])),
    screen: () => output.split('\x1b[?1049h').at(-1),
    deploy() {
      symlinkSync(`releases/${next}`, join(base, 'switch'))
      renameSync(join(base, 'switch'), join(base, 'current'))
      commit = next
      peer.close()
    },
    async quit(keys = '/quit\r') {
      proc.stdin.write(keys)
      assert.deepEqual(await exit, [0, null])
      assert.equal(calls.filter(method => method === 'attach').length, 1)
      assert.deepEqual(calls.filter(method => ['decideAction', 'submit', 'send', 'terminalAction', 'abortConversation'].includes(method)), [])
      assert.ok(output.includes('\x1b[?1049l'))
    },
  }
}

function screenRows(tty) {
  const lines = []
  for (const [, row, line] of tty.screen().matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g))
    lines[Number(row) - 1] = line
  return lines
}

// Check every redraw, including transient hints between a key and mouse-up.
function checkDivider(tty, columns) {
  const writes = [...tty.screen().matchAll(/\x1b\[23;1H\x1b\[2K(.*?)(?=\x1b\[\d+;\d+H)/g)]
  assert.ok(writes.length)
  for (const [, line] of writes) assert.equal(plain(line), '─'.repeat(columns))
}

function selectionDriver(t, tty) {
  // Locate the actual terminal cells, including overlays positioned by CSI G.
  function locate(token, last = false) {
    for (const [i, raw] of screenRows(tty).entries()) {
      let column = 1
      for (const part of raw.replace(/\x1b\[[\d;]*m/g, '').split(/(\x1b\[\d+G)/)) {
        if (part.startsWith('\x1b[')) column = Number(part.slice(2, -1))
        else if (part.includes(token)) {
          const x = column + width(part.slice(0, part.indexOf(token)))
          return [last ? x + width(token) - 1 : x, i + 1]
        }
      }
    }
    assert.fail('找不到 ' + token + '\n' + screenRows(tty).map(plain).join('\n'))
  }
  const mouse = (code, [x, y], end = 'M') => '\x1b[<' + code + ';' + x + ';' + y + end
  const begin = (from, to) => mouse(0, from) + mouse(32, to)
  const release = point => mouse(0, point, 'm')
  const click = point => mouse(0, point) + release(point)
  const expected = []
  async function check(keys, text) {
    tty.send(keys)
    expected.push(text)
    await t.waitFor(() => assert.equal(tty.copies().length, expected.length, `复制 ${JSON.stringify(text)}`), { interval: 15, timeout: 3000 })
    assert.deepEqual(tty.copies(), expected)
  }
  const drag = (from, to, text) => check(begin(from, to) + release(to), text)
  async function finish() {
    tty.send('原')
    await tty.wait('草原稿')
    assert.ok(tty.screen().endsWith('\x1b[22;7H'))
    tty.send('\x03')
    await tty.quit()
    assert.deepEqual(tty.copies(), expected)
    assert.ok(!tty.screen().includes('\x1b]52;'))
  }
  return { locate, mouse, begin, release, click, check, drag, finish }
}

const mixed = [{ id: 1, role: 'user', text: '输入文字' }, { id: 2, role: 'assistant',
  text: '# 标题\n```js\n  const n = 1\n```\n| 项目 | 值 |\n| --- | --- |\n| 中文 | 42 |\n尾行' }]
for (const columns of [40, 80]) {
  test('TUI-19 ' + columns + ' 列聊天区滚动条计时、悬停、拖动和右侧选文', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, { bubbles: { user: 'plain' } })
    const { mouse, release, locate, drag, finish } = selectionDriver(t, tty)
    const move = (x, y = 8) => mouse(35, [x, y])
    // Only the first 17 rows belong to chat. Resolve CSI G before checking the last cell.
    const chat = () => screenRows(tty).slice(0, 17).map(raw => {
      const line = raw.replace(/\x1b\[[\d;]*m/g, '')
      return line.replace(/\x1b\[(\d+)G/, (_, x, index) => ' '.repeat(x - 1 - width(line.slice(0, index))))
    })
    const hidden = () => assert.doesNotMatch(chat().join('\n'), /[┃█│]/)
    const checkBar = (pattern, cols = columns) => {
      const rows = chat()
      assert.match(rows.map(line => line.at(-1)).join(''), pattern)
      for (const line of rows) assert.equal(width(line), cols)
    }
    const bar = (pattern, cols) => t.waitFor(() => checkBar(pattern, cols), { timeout: 500 })
    async function fades(pattern) {
      await bar(pattern)
      await delay(800)
      checkBar(pattern)
      await t.waitFor(hidden, { timeout: 500 })
    }
    const history = [...entries, { id: 81, role: 'user', text: '一二三四五六七八九十'.repeat(4) + '最右' }]
    tty.send(move(columns) + '草')
    await tty.wait('> 草')
    hidden()
    tty.publish({ entries: history })
    await tty.wait('最右')
    hidden()
    const before = chat()
    assert.ok(locate('最右')[1] > locate('一二三四')[1])
    const stable = () => assert.deepEqual(chat().map(row => row.slice(0, -1).trimEnd()), before.map(row => row.trimEnd()))
    // The second wheel event must outlive the first event's one-second timer.
    tty.send(mouse(64, [10, 8]))
    await bar(/^│+┃┃│*$/)
    assert.ok(!chat().join('').includes('最右'))
    await delay(500)
    tty.send(mouse(65, [10, 8]))
    await t.waitFor(stable, { timeout: 500 })
    await fades(/^│+┃┃$/)
    assert.deepEqual(chat(), before)

    // No hover reports since the track became available.
    tty.send(mouse(0, [columns, 1]))
    await bar(/^██│+$/)
    assert.ok(locate('Neruko ·'))
    tty.send(release([columns, 1]))
    await fades(/^┃┃│+$/)
    tty.send(move(columns - 1) + '稿\x1b[D')
    await tty.wait('草稿')
    hidden()
    tty.send(mouse(0, [columns, 17]) + release([columns, 17]))
    await bar(/^│+┃┃$/)
    stable()
    tty.send(move(columns))
    await bar(/^│+██$/)
    await delay(1100)
    checkBar(/^│+██$/)
    stable()
    tty.send(move(columns - 1))
    await bar(/^│+┃┃$/)
    stable()
    await fades(/^│+┃┃$/)
    assert.deepEqual(chat(), before)

    tty.send(move(columns) + mouse(0, [columns, 1]) + mouse(32, [columns, 9]))
    await bar(/^│{7}██│+$/)
    tty.send(mouse(32, [10, 7]))
    await bar(/^│{5}██│+$/)
    assert.ok(chat().some(row => row.includes('历史')))
    tty.send(mouse(32, [10, 17]))
    await bar(/^│+██$/)
    stable()
    tty.send(release([10, 17]))
    await fades(/^│+┃┃$/)
    tty.send(mouse(32, [10, 1]) + move(columns))
    await bar(/^│+██$/)
    assert.ok(locate('最右'))
    assert.deepEqual(tty.copies(), [])

    tty.send(mouse(0, [columns, 17]) + release([columns, 17]))
    tty.publish({ entries: history, running: true, partial: '流式追加' })
    await tty.wait('流式追加')
    await bar(/^│+█+$/)
    const resized = columns === 40 ? 80 : 40
    tty.resize(resized)
    await t.waitFor(() => assert.equal(plain(screenRows(tty)[22]), '─'.repeat(resized)))
    hidden()
    tty.send(move(resized))
    await bar(/^│+█+$/, resized)
    tty.send(move(resized, 22))
    await bar(/^│+┃+$/, resized)
    tty.publish({ entries: [...history, { id: 82, role: 'user', text: '右侧文字' }] })
    await tty.wait('右侧文字')
    const edge = locate('右侧文字', true)
    assert.equal(edge[0], resized - 1)
    await drag(edge, locate('右侧文字'), '右侧文字')
    await drag(locate('右侧文字'), [resized, edge[1]], '右侧文字')
    await finish()
  })

  test('TUI-22 ' + columns + ' 列从行尾和消息间空行双向拖选，只反显并复制两端之间的文字', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, { bubbles: { user: 'plain', userAlign: 'left' } })
    const { locate, begin, release, check, finish } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    tty.publish({ entries: [
      { id: 1, role: 'assistant', text: '上一条' },
      { id: 2, role: 'user', text: '春夏秋冬' },
    ] })
    await tty.wait('春夏秋冬')
    const [x, y] = locate('春夏秋冬')
    const gap = [columns - 2, y - 1], right = [columns - 2, y]
    assert.equal(plain(screenRows(tty)[y - 2]).trim(), '')
    assert.equal(locate('上一条')[1], y - 2)
    const highlighted = () => screenRows(tty).slice(y - 3, y).flatMap(line =>
      [...line.matchAll(/\x1b\[7m(.*?)\x1b\[27m/g)].map(match => plain(match[1])))
    async function select(from, to, text, end = to, copied = text) {
      const before = tty.copies()
      tty.send(begin(from, to))
      await t.waitFor(() => assert.deepEqual(highlighted(), [text]))
      assert.deepEqual(tty.copies(), before)
      await check(release(end), copied)
      await t.waitFor(() => assert.deepEqual(highlighted(), [copied]))
    }
    const middle = [x + 2, y], tail = [x + 5, y] // 夏的第一格和秋的第二格
    await select(right, tail, '秋冬')
    // Release farther right than the last motion report.
    await select(middle, tail, '夏秋', right, '夏秋冬')
    await select(gap, middle, '春夏')
    await select(tail, gap, '春夏秋')
    // The previous message ends before the start of this range.
    await select([right[0], y - 2], middle, '春夏')
    tty.send(begin(right, [x + 9, y]) + release([x + 9, y]))
    await t.waitFor(() => assert.deepEqual(highlighted(), []))
    tty.send(begin(gap, [1, y - 1]) + release([1, y - 1]))
    await finish()
  })

  test('TUI-12 ' + columns + ' 列标题、命令、气泡、代码表格与跨区双向拖选', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns)
    const { locate, drag, finish } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    await drag(locate('Neruko ·'), locate('件待决', true), 'Neruko · 0 件待决')
    await drag(locate('/quit'), locate('/quit', true), '/quit')
    tty.publish({ entries: mixed })
    await tty.wait('尾行')
    await drag(locate('输入文字', true), locate('输入文字'), '输入文字')
    await drag(locate('Neruko:'), locate('尾行', true),
      'Neruko: # 标题\n```js\n  const n = 1\n```\n项目 值\n中文 42\n尾行')
    // Start on the second cell of 尾 and stop on the first cell of 稿.
    const [x, y] = locate('尾行'), from = [x + 1, y], to = locate('稿')
    await drag(from, to, '尾行\n草稿')
    await drag(to, from, '尾行\n草稿')
    await finish()
  })

  test('TUI-12 ' + columns + ' 列独立标题或框上标题、命令帮助和错误提示', { timeout: 20000 }, async t => {
    const bubbles = columns === 40 ? { namePosition: 'above', heading: '助手标题' }
      : { namePosition: 'border', neruko: 'rounded' }
    const tty = await fixture(t, 'regions', columns, { bubbles })
    const { locate, drag, finish } = selectionDriver(t, tty)
    tty.send('/help\r')
    await tty.wait('/discover')
    await drag(locate('/discover'), locate('/discover', true), '/discover')
    tty.send('/invalid\r')
    await tty.wait('未知命令')
    await drag(locate('未知命令'), locate('未知命令', true), '未知命令')
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    tty.publish({ entries: [{ id: 1, role: 'assistant', text: '标题下正文' }] })
    await tty.wait('标题下正文')
    const title = columns === 40 ? '助手标题' : '─ Neruko '
    await drag(locate(title), locate('标题下正文', true), (columns === 40 ? title : 'Neruko') + '\n标题下正文')
    await finish()
  })

  test('TUI-12 TUI-13 TUI-16 TUI-17 ' + columns + ' 列 Linux 无复制提示、底栏、版本和右上角通知', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, undefined, 'linux')
    const { locate, mouse, release, check, drag, finish } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    await drag(locate('Ready'), locate('0 Agents', true), 'Ready · 0 Agents')
    await tty.wait('Copied!')
    assert.deepEqual(locate('Copied!'), [columns - 7, 1])
    await drag(locate('Copied!'), locate('Copied!', true), 'Copied!')
    if (columns === 80) {
      const versions = 'Host aaaaaaa · TUI aaaaaaa'
      await drag(locate(versions), locate(versions, true), versions)
    } else assert.doesNotMatch(plain(screenRows(tty).at(-1)), /Host|TUI/)
    await drag(locate('草稿'), locate('草稿', true), '草稿')
    await check('\x18', '草稿')
    await check('\x03', '草稿')
    checkDivider(tty, columns)
    assert.doesNotMatch(plain(tty.screen()), /(?:Cmd|Ctrl)\+[CX]|Copy/)
    tty.send(mouse(0, [4, 23]) + release([4, 23]))
    await t.waitFor(() => assert.equal(plain(screenRows(tty)[22]), '─'.repeat(columns)))
    await finish()
  })

  test('TUI-12 ' + columns + ' 列流式刷新保留未变前缀，替换选区取消复制，临时通知可选', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns)
    const { locate, begin, release, check, drag, finish } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    const stream = async partial => {
      tty.publish({ running: true, partial })
      await tty.wait(partial)
    }
    await stream('流式一')
    await drag(locate('正在回答'), locate('正在回答', true), '正在回答')
    const from = locate('流式'), to = locate('流式', true)
    tty.send(begin(from, to))
    await t.waitFor(() => assert.match(screenRows(tty)[to[1] - 1], /\x1b\[7m流式\x1b\[27m/))
    await stream('流式一追加')
    await check(release(to), '流式')
    // Wait for a new highlight before replacing the selected text over IPC.
    tty.send(begin(from, locate('流式一', true)))
    await t.waitFor(() => assert.match(screenRows(tty)[to[1] - 1], /\x1b\[7m流式一\x1b\[27m/))
    await stream('替换内容')
    tty.send(release(locate('替换内', true)))
    tty.notify({ id: 1, reportId: 5, project: 'demo', taskId: 'T-1', status: 'completed', summary: '临时通知' })
    await tty.wait('临时通知')
    await drag(locate('临时通知'), locate('临时通知', true), '临时通知')
    tty.finish()
    await tty.wait('Ready', () => plain(screenRows(tty).at(-1)))
    await finish()
  })

  test('TUI-12 TUI-14 TUI-16 TUI-17 ' + columns + ' 列确认弹窗只选本层，有选区复制，无选区收起', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, undefined, 'darwin')
    const { locate, begin, release, click, check, drag, finish } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    tty.publish({ entries: mixed })
    await tty.wait('尾行')
    tty.offer()
    await tty.wait('操作确认')
    const draft = locate('草稿')
    tty.send(begin(draft, locate('草稿', true)) + release(locate('草稿', true)))
    await drag(locate('操作确认'), locate('操作确认', true), '操作确认')
    assert.equal(plain(screenRows(tty)[22]), '─'.repeat(columns))
    tty.send(click([4, 23]))
    await drag(locate('请确认'), locate('请确认', true), '请确认')
    await drag(locate('[ 确认 Enter ]'), locate('[ 取消 Esc ]', true), '确认 Enter 取消 Esc')
    for (const key of ['\x03', '\x1b[99;5u', '\x1b[99;9u', '\x18'])
      await check(key, '确认 Enter 取消 Esc')
    assert.ok(locate('操作确认'))
    checkDivider(tty, columns)
    tty.send(click([1, 1]) + '\x03')
    await tty.wait('Ctrl+G', () => screenRows(tty).map(plain).join('\n'))
    await finish()
  })

  test('TUI-13 TUI-16 TUI-17 ' + columns + ' 列 macOS 拖选、按键和重选只复制，不显示快捷键', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, undefined, 'darwin')
    const { locate, begin, release, drag, check, click, finish } = selectionDriver(t, tty)
    const bar = () => plain(screenRows(tty)[22])
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    tty.publish({ entries: mixed })
    await tty.wait('尾行')
    const rule = '─'.repeat(columns)
    assert.equal(bar(), rule)
    const end = locate('尾行', true)
    tty.send(begin(locate('尾行'), end))
    await t.waitFor(() => assert.match(screenRows(tty)[end[1] - 1], /\x1b\[7m尾行\x1b\[27m/))
    assert.equal(bar(), rule)
    assert.deepEqual(tty.copies(), [])
    await check(release(end), '尾行')
    assert.equal(bar(), rule)
    await tty.wait('Copied!', () => screenRows(tty)[0])
    assert.deepEqual(locate('Copied!'), [columns - 7, 1])
    tty.send(click([4, 23]))
    await drag(locate('草稿'), locate('草稿', true), '草稿')
    assert.equal(bar(), rule)
    await drag(locate('尾行'), locate('稿', true), '尾行\n草稿')
    assert.equal(bar(), rule)
    await drag(locate('尾行'), locate('尾行', true), '尾行')
    await check('\x03', '尾行')
    assert.equal(bar(), rule)
    await check('\x1b[99;5u', '尾行')
    await check('\x1b[99;9u', '尾行')
    assert.equal(bar(), rule)
    await drag(locate('草稿'), locate('草稿', true), '草稿')
    assert.equal(bar(), rule)
    await check('\x1b[99;9u', '草稿')
    await drag(locate('尾行'), locate('稿', true), '尾行\n草稿')
    for (const key of ['\x03', '\x1b[99;5u', '\x1b[99;9u'])
      await check(key, '尾行\n草稿')
    checkDivider(tty, columns)
    assert.doesNotMatch(plain(tty.screen()), /(?:Cmd|Ctrl)\+[CX]|Copy/)
    tty.send(click([4, 23]))
    await t.waitFor(() => assert.equal(bar(), rule))
    await finish()
  })

  test('TUI-15 TUI-16 TUI-17 TUI-19 ' + columns + ' 列 Windows 回答中复制保留草稿，无选区 Ctrl+C 清空并连按退出', { timeout: 20000 }, async t => {
    const tty = await fixture(t, 'regions', columns, undefined, 'win32')
    const { locate, drag, check, click } = selectionDriver(t, tty)
    tty.send('草稿\x1b[D')
    await tty.wait('草稿')
    tty.publish({ running: true, partial: '流式正文' })
    await tty.wait('流式正文')
    await drag(locate('流式正文'), locate('流式正文', true), '流式正文')
    checkDivider(tty, columns)
    await tty.wait('Copied!', () => screenRows(tty)[0])
    await t.waitFor(() => assert.doesNotMatch(screenRows(tty)[0], /Copied!/), { timeout: 2500 })
    await check('\x03', '流式正文')
    await t.waitFor(() => assert.match(screenRows(tty)[0], /Copied!/))
    assert.deepEqual(locate('Copied!'), [columns - 7, 1])
    await check('\x1b[99;5u', '流式正文')
    assert.ok(locate('正在回答'))
    checkDivider(tty, columns)
    tty.send(click([1, 1]) + '原')
    await tty.wait('草原稿')
    const interrupt = columns === 40 ? '\x03' : '\x1b[99;5u'
    tty.send(interrupt)
    await t.waitFor(() => assert.equal(plain(screenRows(tty)[21]).trim(), '>'))
    tty.send('再次输入')
    await tty.wait('再次输入')
    // A wheel event interrupts the pair. Passive motion and focus reports do not.
    tty.send(interrupt + '\x1b[<64;4;3M' + interrupt + '继续')
    await tty.wait('> 继续')
    await tty.quit(interrupt + '\x1b[<35;5;3M\x1b[O\x1b[I' + interrupt)
    assert.deepEqual(tty.copies(), Array(3).fill('流式正文'))
    assert.ok(!tty.screen().includes('\x1b]52;'))
  })

  test('TUI-09 ' + columns + ' 列 PTY 聊天和草稿拖选后右上角闪现一秒，原位恢复', { timeout: 15000 }, async t => {
    const tty = await fixture(t, 'copy', columns)
    tty.send('草稿\x1b[D')
    await tty.wait('> 草稿')
    const rows = () => screenRows(tty)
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
      assert.deepEqual(tty.copies(), row === chat ? ['历史80'] : ['历史80', '草稿'])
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

for (const columns of [40, 80]) test('TUI-06 TUI-15 TUI-16 TUI-17 ' + columns + ' 列 SSH 复制后分隔线不变，热切换主题，保持草稿与弹窗隔离', { timeout: 15000 }, async t => {
  const tty = await fixture(t, 'selection', columns, undefined, 'linux')
  const { locate, begin, release, click } = selectionDriver(t, tty)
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
  await raw(osc('甲乙\n草稿'))
  assert.equal(plain(screenRows(tty)[22]), '─'.repeat(columns))
  tty.send(click([3, 23]))
  const frame = tty.screen().replace(/\x1b\[[\d;]*m/g, '')
  const row = [...frame.matchAll(/\x1b\[(\d+);1H\x1b\[2KNeruko: 历史80/g)].at(-1)?.[1]
  assert.ok(row)
  tty.send('\x1b[<0;9;' + row + 'M\x1b[<32;14;' + row + 'M\x1b[<0;14;' + row + 'm\x18')
  await raw(osc('历史80'))
  tty.send('\x03')
  await t.waitFor(() => assert.equal(tty.screen().split(osc('历史80')).length, 4))
  checkDivider(tty, columns)
  tty.send('\x1b[99;9u')
  await t.waitFor(() => assert.equal(tty.screen().split(osc('历史80')).length, 5))
  checkDivider(tty, columns)
  tty.offer()
  await tty.wait('操作确认')
  const end = locate('请确认', true)
  tty.send(begin(locate('请确认'), end) + release(end))
  await raw(osc('请确认'))
  assert.doesNotMatch(plain(tty.screen()), /Cmd\+C/)
  tty.send(click([1, 1]) + '\x18\x03')
  await tty.wait('Ctrl+G', () => screenRows(tty).map(plain).join('\n'))
  assert.equal(tty.screen().split('\x1b]52;c;').length, 7)
  assert.equal(tty.screen().split(osc('甲乙\n草稿')).length, 2)
  assert.equal(tty.screen().split(osc('历史80')).length, 5)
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
