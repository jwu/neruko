import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ProjectError, projects } from '../src/core/projects.js'

test('批量发现只查一次列表，跳过损坏条目与本机不支持的路径', () => {
  const db = new DatabaseSync(':memory:')
  const pi = { address: 't1', agent: 'pi', state: 'live', cwd: '/repo', status: 'idle' }
  const terminals = [null, {}, { ...pi, address: 'bad/address/extra' }, { ...pi, cwd: 42 },
    { ...pi, cwd: '/bad\0path' }, { ...pi, cwd: 'relative' }, { ...pi, state: 'finished' },
    { ...pi, agent: 'other' }, pi]
  if (process.platform !== 'win32') terminals.unshift({ ...pi, address: 'win/t2', cwd: 'C:\\work' })
  const calls = []
  const p = projects(db, (...args) => {
    calls.push(args)
    return { terminals }
  })
  assert.deepEqual(p.discover(), [{ address: 't1', machine: 'local', cwd: '/repo', status: 'idle' }])
  assert.deepEqual(calls, [['ls', '--json']])
  db.close()
})

test('定向发现、绑定和投递复查前台目录，详情异常时拒绝投递或另起会话', () => {
  const db = new DatabaseSync(':memory:')
  const pi = { address: 't1', agent: 'pi', state: 'live', cwd: '/original', status: 'working' }
  let detail = { ...pi, foreground: { cwd: '/repo', private: 'SECRET' } }
  const calls = []
  const p = projects(db, (...args) => {
    calls.push(args)
    if (args[0] === 'ls') return { terminals: [pi, { ...pi, address: 't2' }] }
    if (args[0] === 'get') return detail
    assert.fail('不能投递或另起会话')
  })
  assert.deepEqual(p.discover('t1'), [{ address: 't1', machine: 'local', cwd: '/repo', status: 'working' }])
  assert.deepEqual(calls, [['ls', '--json'], ['get', 't1', '--json']])
  assert.equal(p.adopt('demo', 't1').cwd, '/repo')
  detail.foreground.cwd = '/elsewhere'
  assert.throws(() => p.lead('demo', 'hello'), /位置变化/)
  detail.foreground.cwd = 'relative'
  assert.throws(() => p.lead('demo'), /位置无效/)
  for (const foreground of [undefined, null, {}]) {
    detail = { ...pi, cwd: '/repo', foreground }
    assert.throws(() => p.lead('demo', 'hello'), /位置无效/)
    assert.throws(() => p.adopt('demo', 't1'), /位置无效/)
  }
  detail = { ...pi, address: 't2', foreground: { cwd: '/repo' } }
  assert.throws(() => p.lead('demo', 'hello'), /地址/)
  detail = { ...pi, state: 'finished' }
  assert.throws(() => p.lead('demo'), /状态已改变/)
  detail = { ...pi, agent: 'other' }
  assert.throws(() => p.adopt('demo', 't1'), /状态已改变/)
  assert.equal(p.get('demo').cwd, '/repo')
  assert.deepEqual(p.discover('t3'), [])
  assert.deepEqual(calls.at(-1), ['ls', '--json'])
  db.close()
})

function mockHerdr(sent, receipt = { turn: 1 }) {
  return (...args) => {
    const [cmd, address] = args
    if (cmd === 'ls') return { terminals: ['t1', 't2'].map(address => ({ address, agent: 'pi', state: 'live' })) }
    if (cmd === 'get') return { address, created_ms: 7, foreground: { cwd: '/repo' } }
    sent.push(args)
    return receipt
  }
}

test('旧库重开保留绑定代次，来回改绑使旧提议失效，无代次快照可手工确认', t => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'inbox.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE projects(name TEXT PRIMARY KEY,machine TEXT NOT NULL,cwd TEXT NOT NULL,address TEXT UNIQUE);
    INSERT INTO projects VALUES ('demo','local','/repo','t1')`)
  const sent = []
  const registry = projects(db, mockHerdr(sent))
  const previous = { name: 'demo', machine: 'local', cwd: '/repo', address: 't1' }
  const send = { kind: 'send', project: 'demo', address: 't1', previous, text: '--hello' }
  const first = registry.review(send)
  assert.equal(first.bindingVersion, 1)
  assert.equal(first.boundCreatedMs, null)
  registry.adopt('demo', 't2')
  assert.deepEqual({ ...registry.register('demo', 'local', '/repo', 't1') }, previous)
  const next = registry.review(send)
  assert.ok(next.bindingVersion > first.bindingVersion)
  db.close()
  const reopened = new DatabaseSync(file)
  t.after(() => reopened.close())
  const p = projects(reopened, mockHerdr(sent))
  assert.deepEqual(p.list().map(row => ({ ...row })), [previous])
  assert.deepEqual({ ...p.get('demo') }, previous)
  assert.deepEqual(p.review(send), next)
  for (const bindingVersion of [first.bindingVersion, String(next.bindingVersion), null])
    assert.throws(() => p.review({ ...next, bindingVersion }, null, true), /绑定已改变/)
  assert.deepEqual(sent, [])
  const legacy = { ...first }
  delete legacy.bindingVersion
  assert.deepEqual(p.review(legacy, null, true), { address: 't1', sent: true })
  assert.deepEqual(sent, [['send', '--json', '--', 't1', '--hello']])
})

test('绑定保存 Herdr 创建时间，重开后首次准备和执行都拒绝同址同目录的新会话', t => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'inbox.sqlite')
  let created_ms = 7
  const sent = []
  const mock = mockHerdr(sent)
  const run = (...args) => {
    if (args[0] === 'run') return { address: 't1', cwd: '/repo', created_ms }
    const result = mock(...args)
    return args[0] === 'get' ? { ...result, created_ms } : result
  }
  const db = new DatabaseSync(file)
  const registry = projects(db, run)
  const previous = registry.adopt('demo', 't1')
  const send = { kind: 'send', project: 'demo', address: 't1', previous, text: 'hello' }
  db.close()
  const reopened = new DatabaseSync(file)
  t.after(() => reopened.close())
  const p = projects(reopened, run)
  created_ms++
  assert.throws(() => p.review(send), /会话已改变/)
  assert.throws(() => p.lead('demo', 'hello'), /会话已改变/)
  const adopt = p.review({ ...send, kind: 'adopt' })
  p.review(adopt, null, true)
  const prepared = p.review(send)
  assert.equal(prepared.boundCreatedMs, created_ms)
  created_ms++
  assert.throws(() => p.review({ ...prepared, createdMs: created_ms }, null, true), /会话已改变/)
  assert.throws(() => p.review(send), /会话已改变/)
  p.register('demo', 'local', '/repo')
  p.lead('demo')
  assert.equal(p.review(send).boundCreatedMs, created_ms)
  created_ms++
  assert.throws(() => p.review(send), /会话已改变/)
  p.register('demo', 'local', '/repo', 't1')
  assert.equal(p.review(send).boundCreatedMs, null)
  for (const invalid of [undefined, 0, '1', -1, 1.5]) {
    created_ms = invalid
    p.adopt('demo', 't1')
    assert.throws(() => p.review(send), /创建时间/)
    created_ms = 1
    assert.equal(p.review(send).boundCreatedMs, null)
  }
  assert.deepEqual(sent, [])
})

test('发现或启动期间改绑又恢复原地址，拒绝发送和覆盖新绑定', () => {
  const db = new DatabaseSync(':memory:')
  const other = projects(db)
  const sent = []
  const mock = mockHerdr(sent)
  const p = projects(db, (...args) => {
    const start = args[0] === 'run'
    if (start || args[0] === 'ls') {
      other.register('demo', 'local', '/repo', 't2')
      other.register('demo', 'local', '/repo', start ? null : 't1')
    }
    return start ? { address: 't3', cwd: '/repo' } : mock(...args)
  })
  p.register('demo', 'local', '/repo', 't1')
  assert.throws(() => p.lead('demo', 'hello'), /绑定已改变/)
  assert.throws(() => p.adopt('demo', 't2'), /绑定已改变/)
  assert.equal(p.get('demo').address, 't1')
  assert.deepEqual(sent, [])
  p.register('demo', 'local', '/repo')
  assert.throws(() => p.lead('demo'), /绑定已改变/)
  assert.equal(p.get('demo').address, null)
  db.close()
})

test('Herdr 显式发送和确认发送均核对回执，未知或拒绝不重发', () => {
  const db = new DatabaseSync(':memory:')
  const previous = projects(db).register('demo', 'local', '/repo', 't1')
  for (const [receipt, expected] of [
    [{ turn: 0, started: false }, 'ok'], [{ turn: 2, started: null }, 'ok'], [{ sent: true }, 'ok'],
    [{ sent: false, turn: 1 }, 'failed'], [{ ok: false }, 'failed'], [{ error: 'SECRET' }, 'failed'],
    [null], [{}], [{ turn: -1 }], [{ turn: '1' }], [{ sent: 'false' }], [{ started: true }],
  ]) {
    const sent = []
    const p = projects(db, mockHerdr(sent, receipt))
    const snapshot = p.review({ kind: 'send', project: 'demo', address: 't1', previous, text: 'hello' })
    for (const send of [() => p.lead('demo', 'hello'), () => p.review(snapshot, null, true)]) {
      if (expected === 'ok') assert.deepEqual(send(), { address: 't1', sent: true })
      else if (expected === 'failed') assert.throws(send, /投递失败/)
      else assert.throws(send, { code: 'outcome_unknown' })
    }
    assert.deepEqual(sent, Array(2).fill(['send', '--json', '--', 't1', 'hello']))
  }
  db.close()
})

test('投递前明确叫停保留原因，其他异常仍视为结果未知', () => {
  const db = new DatabaseSync(':memory:')
  const stop = new ProjectError('已叫停')
  const mock = mockHerdr([])
  for (const cause of [stop, Error('SECRET')]) {
    const p = projects(db, (...args) => {
      if (args[0] === 'send') throw cause
      return mock(...args)
    })
    p.adopt('demo', 't1')
    assert.throws(() => p.lead('demo', 'hello'), cause === stop ? e => e === stop : { code: 'outcome_unknown' })
  }
  db.close()
})

test('Herdr 不启动或投递给已切换到直连的项目', () => {
  const db = new DatabaseSync(':memory:')
  const p = projects(db, () => assert.fail('不应调用 hc'))
  p.register('demo', 'local', '/repo', 'direct:demo')
  assert.throws(() => p.lead('demo'), /绑定已改变/)
  assert.throws(() => p.lead('demo', 'hello'), /绑定已改变/)
  db.close()
})

test('启动位置必须匹配，查询或启动期间改绑也不覆盖或发信', () => {
  const db = new DatabaseSync(':memory:')
  const other = projects(db)
  let result = { address: 't1', cwd: '/other' }
  const p = projects(db, cmd => {
    if (cmd === 'send') assert.fail('不能向旧地址发信')
    if (cmd === 'ls' || result.address === 't3') other.register('demo', 'local', '/repo', 't2')
    if (cmd === 'ls') return { terminals: [{ address: 't1', agent: 'pi', state: 'live', cwd: '/repo' }] }
    if (cmd === 'get') return { address: 't1', foreground: { cwd: '/repo' } }
    return result
  })
  p.register('demo', 'local', '/repo')
  assert.throws(() => p.lead('demo'), /位置/)
  result = { address: 'remote/t1', cwd: '/repo' }
  assert.throws(() => p.lead('demo'), /位置/)
  assert.equal(p.get('demo').address, null)
  result = { address: 't3', cwd: '/repo' }
  assert.throws(() => p.lead('demo'), /绑定已改变/)
  assert.equal(p.get('demo').address, 't2')
  p.register('demo', 'local', '/repo', 't1')
  assert.throws(() => p.lead('demo', 'hello'), /绑定已改变/)
  assert.equal(p.get('demo').address, 't2')
  db.close()
})

test('本仓重复登记保留 Lead 地址与已有项目，启动继承本地 PATH', () => {
  const db = new DatabaseSync(':memory:')
  const calls = []
  const p = projects(db, (...args) => {
    calls.push(args)
    return { address: 't9', cwd: process.cwd() }
  })
  const root = process.cwd()
  assert.equal(p.self(root).address, null)
  p.lead('neruko-dev')
  assert.equal(p.self(root).address, 't9')
  assert.equal(calls.length, 1)
  if (process.platform !== 'win32')
    assert.deepEqual(calls[0].slice(-4), ['/usr/bin/env', 'PATH=' + process.env.PATH, 'pi', '/skill:lead'])
  assert.throws(() => p.self(root + '-other'))
  assert.equal(p.get('neruko-dev').cwd, root)
  db.close()
})

test('绑定指定 Pi，复用地址，拒绝错投，离线时按原目录启动', () => {
  const db = new DatabaseSync(':memory:')
  let terminals = ['m/t1', 'm/t2'].map(address => ({ address, cwd: '/work/a b', agent: 'pi', state: 'live' }))
  let detailAddress = 'other/t2'
  const calls = []
  const p = projects(db, (...args) => {
    calls.push(args)
    if (args[0] === 'get') return { ...terminals[1], address: detailAddress, foreground: { cwd: terminals[1].cwd } }
    if (args[0] === 'send') return { turn: 0 }
    return args[0] === 'ls' ? { terminals } : { address: 'm/t3', cwd: '/work/a b' }
  })
  assert.throws(() => p.adopt('a', 'm/t2'), /地址/)
  assert.deepEqual(calls.at(-1), ['get', 'm/t2', '--json'])
  detailAddress = 'm/t2'
  assert.equal(p.adopt('a', 'm/t2').machine, 'm')
  assert.equal(p.lead('a').address, 'm/t2')
  p.lead('a', '进度如何？')
  assert.deepEqual(calls.at(-1), ['send', '--json', '--', 'm/t2', '进度如何？'])
  terminals[1].cwd = '/other'
  assert.throws(() => p.lead('a', '进度如何？'))
  terminals = []
  assert.throws(() => p.lead('a', '消息'))
  assert.equal(p.lead('a').address, 'm/t3')
  assert.deepEqual(calls.at(-1).slice(4), ['--on', 'm', '--cwd', '/work/a b', '--label', 'neruko.project=a', '--', 'pi', '/skill:lead'])
  db.close()
})
