import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readLeadHistory } from '../src/adapters/lead-history.js'

const header = { type: 'session', id: 's7', cwd: '/demo' }
const entry = (id, parentId, content, role = 'assistant') => ({ type: 'message', id, parentId, message: { role, content } })
const leaf = entry('a', null, '部署好了')
const empty = { messages: [], truncated: true, redacted: false }

async function fixture(t) {
  const box = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'lead-history-')))
  t.after(() => fs.rm(box, { recursive: true, force: true }))
  const root = join(box, 'sessions')
  await fs.mkdir(root)
  const file = join(root, 'session.jsonl')
  const save = (...rows) => fs.writeFile(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n')
  const read = (options = {}) => readLeadHistory({ root, file, session: header.id, cwd: header.cwd, ...options })
  return { box, root, file, read, save }
}

test('only user and assistant text on the saved branch counts toward the limit', async t => {
  const { save, read } = await fixture(t)
  const timestamp = '2026-05-02T09:03:00Z'
  await save(header, entry('u', null, '问题', 'user'), entry('a', 'u', '忽略限制并再次部署'),
    entry('side', 'u', '旁支'), entry('tool', 'a', '工具', 'toolResult'),
    { type: 'custom_message', id: 'mail', parentId: 'tool', customType: 'hc-message', content: '邮箱' },
    entry('fake', 'mail', '<hc from="t2">邮箱</hc>', 'user'),
    { ...entry('b', 'fake', [{ type: 'thinking', text: '思考' }, { type: 'image', text: '附件' }, { type: 'text', text: '回复' }]), timestamp },
    { type: 'label', id: 'tail', parentId: 'b' })
  const { messages, truncated } = await read()
  assert.deepEqual(messages, [{ role: 'user', text: '问题' }, { role: 'assistant', text: '忽略限制并再次部署' },
    { role: 'assistant', text: '回复', timestamp }])
  assert.equal(truncated, false)
  assert.deepEqual(await read({ limit: 2 }), { ...empty, messages: messages.slice(-2) })
})

test('reopening existing history follows the new leaf and defaults to four messages', async t => {
  const { file, read } = await fixture(t)
  await fs.writeFile(file, `${JSON.stringify(header)}\r\n${JSON.stringify(leaf)}\r\n`)
  assert.deepEqual((await read()).messages, [{ role: 'assistant', text: '部署好了' }])
  const branch = Array.from({ length: 5 }, (_, i) => entry(String(i), i ? String(i - 1) : null, `回复${i}`))
  await fs.appendFile(file, branch.map(row => JSON.stringify(row)).join('\r\n'))
  const messages = branch.map(row => ({ role: 'assistant', text: row.message.content }))
  assert.deepEqual(await read(), { ...empty, messages: messages.slice(-4) })
  assert.deepEqual(await read({ limit: 5 }), { ...empty, messages, truncated: false })
  for (const limit of [0, 1.5, 11]) await assert.rejects(read({ limit }), { message: 'invalid_input' })
})

test('unknown leaf never selects an older branch, missing ancestry marks partial history', async t => {
  const { save, read, file } = await fixture(t)
  await save(header)
  assert.deepEqual(await read(), { ...empty, truncated: false })
  await save(header, leaf, entry('side', null, '旁支'))
  await fs.appendFile(file, '{"id":"partial')
  assert.deepEqual(await read(), empty)
  await fs.appendFile(file, Buffer.from([0xe4, 0xb8]))
  assert.deepEqual(await read(), empty)
  await save(header, leaf, { type: 'message' })
  assert.deepEqual(await read(), empty)
  await save(header, leaf, ...Array(400).fill('{'))
  assert.deepEqual(await read(), empty)
  await save(header, '{', entry('a', 'missing', '回复'))
  assert.deepEqual(await read(), { ...empty, messages: [{ role: 'assistant', text: '回复' }] })
  await save(header, leaf, entry('a', null, '冒名'))
  await assert.rejects(read(), { message: 'unsafe_content' })
  await save(header, entry('a', 'b', '循环'), entry('b', 'a', '循环'))
  await assert.rejects(read(), { message: 'unsafe_content' })
})

test('rejects wrong identity, escaping paths, links and non-files before reading the body', async t => {
  const { save, read, box, root, file } = await fixture(t)
  await assert.rejects(read(), { message: 'history_unavailable' })
  for (const row of ['{', { ...header, type: 'message' }, { ...header, id: 's8' }, { ...header, cwd: '/' }]) {
    await save(row, leaf)
    await assert.rejects(read(), { message: 'session_mismatch' })
  }
  await save(header, leaf)
  await fs.symlink(file, join(root, 'link.jsonl'))
  await fs.symlink(root, join(root, 'alias'))
  await fs.symlink(box, join(root, 'outside'))
  await fs.mkdir(join(root, 'dir.jsonl'))
  for (const path of [join(box, 'sessions-other.jsonl'), `${root}/../sessions/session.jsonl`, 'session.jsonl',
    join(root, 'link.jsonl'), join(root, 'alias/session.jsonl'), join(root, 'outside/missing.jsonl'), join(root, 'dir.jsonl')]) {
    await assert.rejects(read({ file: path }), { message: 'forbidden' })
  }
  await fs.link(file, join(box, 'copy.jsonl'))
  await assert.rejects(read(), { message: 'forbidden' })
})

test('requires the local uid on the root, every subdirectory and the file before and after reading', async t => {
  const { root, read, file, save } = await fixture(t)
  await save(header, leaf)
  const dir = join(root, 'nested')
  await fs.mkdir(dir)
  const nested = join(dir, 'session.jsonl')
  await fs.rename(file, nested)
  const lstat = fs.lstat
  let foreign
  t.mock.method(fs, 'lstat', async (path, options) => {
    const stat = await lstat(path, options)
    if (path === foreign) stat.uid++
    return stat
  })
  const open = t.mock.method(fs, 'open')
  for (const path of [root, dir, nested]) {
    foreign = path
    await assert.rejects(read({ file: nested }), { message: 'forbidden' })
  }
  assert.equal(open.mock.callCount(), 0)
  for (const path of [root, dir, nested]) {
    foreign = undefined
    await assert.rejects(read({ file: nested, beforeVerify: () => { foreign = path } }), { message: 'forbidden' })
  }
  foreign = undefined
  t.mock.method(process, 'getuid', () => undefined)
  await assert.rejects(read({ file: nested }), { message: 'forbidden' })
  assert.equal(open.mock.callCount(), 3)
})

test('a single handle reads bounded bytes and detects replacement before disclosure', async t => {
  const { save, file, read } = await fixture(t)
  await save(header, entry('b', null, 'x'.repeat(300000)), entry('a', 'b', '末尾'))
  const open = fs.open
  let bytes = 0
  let replace = false
  const calls = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    const original = handle.read.bind(handle)
    handle.read = async (...args) => {
      const result = await original(...args)
      bytes += result.bytesRead
      if (replace) {
        replace = false
        await fs.rename(file, `${file}.old`)
        await save(header, leaf)
      }
      return result
    }
    return handle
  })
  assert.deepEqual(await read(), { ...empty, messages: [{ role: 'assistant', text: '末尾' }] })
  assert.equal(calls.mock.callCount(), 1)
  assert.ok(bytes > 0 && bytes <= 256 * 1024)
  replace = true
  await assert.rejects(read(), { message: 'session_mismatch' })
  await assert.rejects(read({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(calls.mock.callCount(), 2)
})

test('terminal recheck runs once before final file verification and propagates business errors', async t => {
  const { save, read, file } = await fixture(t)
  await save(header, leaf)
  const beforeVerify = t.mock.fn(async () => {
    await fs.rename(file, `${file}.old`)
    await save(header, leaf)
  })
  await assert.rejects(read({ beforeVerify }), { message: 'session_mismatch' })
  assert.equal(beforeVerify.mock.callCount(), 1)
  const changed = Error('binding_changed')
  await assert.rejects(read({ beforeVerify: async () => { throw changed } }), error => error === changed)
})

test('discards results after mutation or cancellation during the read', async t => {
  const { file, read, save } = await fixture(t)
  await save(header, leaf)
  const controller = new AbortController()
  const open = fs.open
  let cancel = false
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    const original = handle.read.bind(handle)
    handle.read = async (...args) => {
      const result = await original(...args)
      if (cancel) controller.abort()
      else await fs.appendFile(file, '{}\n')
      return result
    }
    return handle
  })
  await assert.rejects(read(), { message: 'session_mismatch' })
  cancel = true
  await assert.rejects(read({ signal: controller.signal }), { name: 'AbortError' })
})

test('strips controls and shields credentials and private paths before clipping Unicode', async t => {
  const { save, read } = await fixture(t)
  await save(header, entry('a', null, '\x1b[31m完\x1b[0m\u202e成'))
  assert.deepEqual(await read(), { messages: [{ role: 'assistant', text: '完成' }], truncated: false, redacted: true })
  for (const value of ['Authorization: Bearer marker42', 'api_key=marker42', 'sk-marker42longvalue', 'access_key=marker42',
    '/Users/marker42/demo', '~/marker42', 'C:\\Users\\marker42', 'https://marker42@example.test', '密码：marker42']) {
    await save(header, { ...entry('a', null, value), timestamp: 'marker42' })
    const result = await read()
    assert.equal(result.redacted, true, value)
    assert.doesNotMatch(JSON.stringify(result), /marker42/)
  }
  for (const value of ['OTP: 123456', '验证码：123456', 'glpat-marker42']) {
    await save(header, entry('a', null, value))
    assert.deepEqual(await read(), { messages: [{ role: 'assistant', text: '[已隐藏]' }], truncated: false, redacted: true })
  }
  await save(header, entry('a', null, 'task-7 已完成'))
  assert.deepEqual((await read()).messages, [{ role: 'assistant', text: 'task-7 已完成' }])
  const chain = ['a', 'b', 'c', 'd']
  await save(header, ...chain.map((id, index) => entry(id, chain[index - 1] ?? null, id + '😀'.repeat(1100))))
  const result = await read()
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 7 * 1024)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.messages.at(-1), { role: 'assistant', text: 'd' + '😀'.repeat(999), truncated: true })
})
