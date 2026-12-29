import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { projects } from '../src/core/projects.js'

test('启动位置必须匹配，查询或启动期间改绑也不覆盖或发信', () => {
  const db = new DatabaseSync(':memory:')
  const other = projects(db)
  let result = { address: 't1', cwd: '/other' }
  const p = projects(db, cmd => {
    if (cmd === 'send') assert.fail('不能向旧地址发信')
    if (cmd === 'ls' || result.address === 't3') other.register('demo', 'local', '/repo', 't2')
    if (cmd === 'ls') return { terminals: [{ address: 't1', agent: 'pi', state: 'live', cwd: '/repo' }] }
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
  const calls = []
  const p = projects(db, (...args) => {
    calls.push(args)
    return args[0] === 'ls' ? { terminals } : { address: 'm/t3', cwd: '/work/a b' }
  })
  p.adopt('a', 'm/t2')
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
