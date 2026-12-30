import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs, { cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deploy } from '../scripts/deploy.js'
import { connect, observe } from '../src/local.js'

const old = 'a'.repeat(40), next = 'b'.repeat(40), broken = 'c'.repeat(40)

async function sandbox(t, { versions = [old, next], omit = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'neruko-deploy-'))
  const dir = join(base, 'data')
  const release = id => join(base, 'releases', id)
  const model = createServer()
  const env = process.env
  let child, watch
  t.after(async () => {
    watch?.stop()
    process.env = env
    const host = await connect(dir).catch(() => null)
    try {
      if (host) {
        const { pid } = await host.call('attach')
        await host.call('shutdown')
        await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }))
      }
    } finally {
      host?.close()
      if (child && child.exitCode === null && !child.signalCode) child.kill()
      model.close()
      model.closeAllConnections()
      rmSync(base, { recursive: true, force: true })
    }
  })
  mkdirSync(dir)
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  process.env = { ...env, NERUKO_HOME: dir, NERUKO_MODEL: 'mock', NERUKO_MODELS: join(dir, 'models.json') }
  writeFileSync(process.env.NERUKO_MODELS, JSON.stringify({ providers: { magpie } }))
  for (const id of versions) {
    for (const file of ['src', 'neruko.js', 'package.json', 'NERUKO.md', 'assets/neruko-perch.json'])
      cpSync(new URL('../' + file, import.meta.url), join(release(id), file), { recursive: true })
    if (omit[id]) {
      const file = join(release(id), 'src/conversation.js')
      const source = readFileSync(file, 'utf8')
      const field = `${omit[id]}:`
      assert.ok(source.includes(field))
      writeFileSync(file, source.replace(field, 'omitted:'))
    }
    // Record the actual launch directory independently of the links and deploy result.
    const launcher = join(release(id), 'src/host/launcher.js')
    writeFileSync(launcher, `import { writeFileSync } from 'node:fs'
      writeFileSync(new URL('../../pid', import.meta.url), String(process.pid))
      ${readFileSync(launcher, 'utf8')}`)
    symlinkSync(join(import.meta.dirname, '../node_modules'), join(release(id), 'node_modules'))
    writeFileSync(join(release(id), '.neruko-release.json'), JSON.stringify({ commit: id }))
  }
  symlinkSync(`releases/${old}`, join(base, 'current'))
  child = spawn(process.execPath, [join(release(old), 'neruko.js'), 'host'])
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('旧版启动失败') })])
  const launched = id => Number(readFileSync(join(release(id), 'pid'), 'utf8'))
  return { base, dir, release, model, pid: child.pid, launched, observeHost(onState) { watch = observe(dir, onState) } }
}

test('更新和回退都切换 Host，已有订阅重连并保留待决', { timeout: 15000 }, async t => {
  const { base, dir, pid, launched, observeHost } = await sandbox(t)
  const connections = new EventEmitter()
  let current
  observeHost(state => {
    if (state.status === 'connected' && current !== state.client) {
      current = state.client
      connections.emit('ready', state)
    }
  })
  const [initial] = await once(connections, 'ready')
  const id = await initial.client.call('report', { lead: 'demo', kind: 'ask', body: '继续吗' })
  let previousPid = pid
  for (const [revision, target, previous] of [[next, next, old], ['rollback', old, next]]) {
    const ready = once(connections, 'ready')
    const result = await deploy(base, dir, revision)
    const [restored] = await ready
    const host = await restored.client.call('attach')
    assert.notEqual(host.pid, previousPid)
    assert.equal(host.pid, launched(target))
    assert.deepEqual(result, { pid: host.pid, release: target })
    assert.equal(readlinkSync(join(base, 'current')), `releases/${target}`)
    assert.equal(readlinkSync(join(base, 'previous')), `releases/${previous}`)
    assert.deepEqual(restored.inbox.map(row => [row.id, row.body]), [[id, '继续吗']])
    previousPid = host.pid
  }
})

test('回答中及失败后仍有排队输入时拒绝更新，原连接继续工作', { timeout: 10000 }, async t => {
  const { base, dir, model, pid } = await sandbox(t)
  const client = await connect(dir)
  t.after(() => client.close())
  const entered = once(model, 'request')
  await client.submit({ text: '等待回答' })
  const [, response] = await entered
  await assert.rejects(deploy(base, dir, next), /回答中|排队/)
  const queued = await client.submit({ text: '第二问' })
  response.writeHead(400).end()
  await assert.rejects(client.wait(queued.submissionId), { code: 'queued_after_failure' })
  await assert.rejects(deploy(base, dir, next), /排队/)
  assert.equal((await client.call('attach')).pid, pid)
  assert.equal(readlinkSync(join(base, 'current')), `releases/${old}`)
  await client.abortConversation()
})

test('旧版快照缺少 queued 时保留原进程', { timeout: 10000 }, async t => {
  const { base, dir, pid } = await sandbox(t, { omit: { [old]: 'queued' } })
  const client = await connect(dir)
  t.after(() => client.close())
  assert.equal(Object.hasOwn((await client.watchConversation()).value, 'queued'), false)
  await assert.rejects(deploy(base, dir, next), /快照不完整/)
  assert.equal((await client.call('attach')).pid, pid)
  assert.equal(readlinkSync(join(base, 'current')), `releases/${old}`)
})

test('新版快照缺少 before 时退回原程序并恢复分页', { timeout: 15000 }, async t => {
  const { base, dir, pid, launched } = await sandbox(t, { omit: { [next]: 'before' } })
  await assert.rejects(deploy(base, dir, next), /缺少历史分页.*已重新启动/)
  assert.equal(readlinkSync(join(base, 'current')), `releases/${old}`)
  const client = await connect(dir)
  t.after(() => client.close())
  assert.notEqual(launched(old), pid)
  assert.equal((await client.call('attach')).pid, launched(old))
  assert.equal((await client.watchConversation()).value.before, null)
})

test('准备切换链接途中持续 ENOSPC 时保留原进程和两个链接', { timeout: 10000 }, async t => {
  const { base, dir, pid } = await sandbox(t, { versions: [old, next, broken] })
  symlinkSync(`releases/${broken}`, join(base, 'previous'))
  const client = await connect(dir)
  t.after(() => client.close())
  const createLink = fs.symlinkSync
  let count = 0
  const link = t.mock.method(fs, 'symlinkSync', (...args) => {
    if (++count === 1) return createLink(...args)
    throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' })
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(deploy(base, dir, next), { code: 'ENOSPC' })
  } finally {
    link.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await client.call('attach')).pid, pid)
  assert.equal(readlinkSync(join(base, 'current')), `releases/${old}`)
  assert.equal(readlinkSync(join(base, 'previous')), `releases/${broken}`)
})

test('启动失败后自动重启原程序并保留上一次回退目标', { timeout: 15000 }, async t => {
  const { base, dir, release, launched } = await sandbox(t, { versions: [old, next, broken] })
  const { pid } = await deploy(base, dir, next)
  writeFileSync(join(release(broken), 'src/host/launcher.js'), 'process.exit(1)')
  await assert.rejects(deploy(base, dir, broken), /已重新启动/)
  assert.equal(readlinkSync(join(base, 'current')), `releases/${next}`)
  const client = await connect(dir)
  t.after(() => client.close())
  assert.notEqual(launched(next), pid)
  assert.equal((await client.call('attach')).pid, launched(next))
  assert.equal(readlinkSync(join(base, 'previous')), `releases/${old}`)
})
