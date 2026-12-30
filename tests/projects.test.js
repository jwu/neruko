import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { projects } from '../src/core/projects.js'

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
