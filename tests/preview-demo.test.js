import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { runtime } from '../src/host/runtime.js'
import { startDemo } from '../scripts/preview-demo.js'

async function history(host) {
  let page
  const stop = await host.watch('watchConversation', value => { page = value })
  await stop()
  const entries = page.entries
  while (page.before) {
    page = await host.call('history', { before: page.before })
    entries.unshift(...page.entries)
  }
  return entries
}

test('预览通过本机流式模型回答，重开保留对话和决定', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'neruko-preview-'))
  const dir = join(root, 'demo')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = process.env
  t.after(() => { process.env = env })
  let previous
  for (const remaining of [3, 2, 0]) {
    const demo = await startDemo(dir)
    const host = runtime(dir)
    let url
    try {
      assert.ok(isAbsolute(demo.models))
      const { magpie } = JSON.parse(readFileSync(demo.models)).providers
      assert.match(magpie.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
      assert.equal(magpie.models[0].id, demo.model)
      url = magpie.baseUrl
      process.env = { ...env, NERUKO_MODELS: demo.models, NERUKO_MODEL: demo.model }
      const entries = await history(host)
      const pending = await host.call('pending')
      const recent = await host.call('recent')
      const info = recent.find(row => row.kind === 'info')
      const projects = await host.call('projects')
      assert.ok(pending.every(row => projects.some(p => p.name === row.lead)))
      assert.equal(pending.length, remaining)
      assert.equal(recent.length, 6)
      if (previous) assert.deepEqual(entries, previous)
      if (remaining === 3) {
        assert.equal(entries.length, 300)
        assert.equal(new Set(entries.map(e => e.text)).size, 300)
        await host.call('reply', { id: pending[0].id, body: '选第一版' })
        const partials = new Set()
        const stop = await host.watch('watchConversation', s => { if (s.partial) partials.add(s.partial) })
        const input = await host.call('submit', { text: '你好', requestId: 'hello' })
        const answer = await host.call('wait', input)
        await stop()
        assert.match(answer.text, /模拟/)
        assert.ok(partials.size > 1)
        previous = await history(host)
        assert.equal(previous.length, 302)
      } else if (remaining) {
        const replied = recent.find(row => row.reply === '选第一版')
        for (const method of ['brief', 'status']) {
          const { text } = await host.call('wait', await host.call(method))
          assert.match(text, /模拟/)
          assert.ok(pending.every(row => text.includes(row.body)))
          assert.equal(text.includes(info.body), method === 'status')
          assert.ok(!text.includes(replied.body))
        }
        for (const { id } of pending) await host.call('reply', { id, body: '第二个' })
        previous = await history(host)
      } else {
        assert.deepEqual(await host.call('brief'), { empty: true })
      }
    } finally {
      await host.close()
      await demo.close()
    }
    assert.ok(!existsSync(demo.models))
    const socket = connect(Number(new URL(url).port), '127.0.0.1')
    try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }) }
    finally { socket.destroy() }
  }
})
