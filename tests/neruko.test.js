import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { inbox } from '../src/core/inbox.js'
import { defaultHome, persona, root } from '../src/paths.js'

test('从其他目录启动仍以仓根定位人格、默认数据和研发项目', async t => {
  const repo = join(import.meta.dirname, '..')
  assert.equal(root, repo)
  assert.equal(persona, join(repo, 'NERUKO.md'))
  assert.equal(defaultHome, join(repo, '.data'))
  const cwd = temp(t)
  const env = { ...process.env, NERUKO_HOME: join(cwd, 'data') }
  const run = async cmd => JSON.parse((await promisify(execFile)(process.execPath,
    [join(repo, 'neruko.js'), cmd], { cwd, env })).stdout)
  const project = await run('self')
  assert.equal(project.cwd, repo)
  assert.deepEqual(await run('projects'), [project])
})

test('显式空目录不能回落个人实例', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, ['neruko.js', 'projects'], {
    env: { ...process.env, NERUKO_HOME: '' },
  }), /NERUKO_HOME 不能为空/)
})

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'neruko-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Lead 可并发回报，只有待决项能回复且不能覆盖', t => {
  const dir = temp(t)
  const a = inbox(dir), b = inbox(dir)
  t.after(() => { a.close(); b.close() })
  const id = a.report('游戏', 'ask', '选哪天？')
  for (let i = 0; i < 25; i++) b.report('博客', 'info', '进度 ' + i)
  assert.deepEqual(b.pending().map(row => row.id), [id])
  assert.throws(() => b.reply(id + 1, '好'))
  a.reply(id, '周六')
  assert.throws(() => b.reply(id, '周日'))
  assert.deepEqual(b.pending(), [])
  assert.deepEqual(b.replies('博客'), [])
  assert.equal(b.replies('游戏')[0].reply, '周六')
})

test('重启后保留对话，简报仅发送待决项', async t => {
  const dir = temp(t)
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body).messages)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', model: 'mock', created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: '好呀' }, finish_reason: 'stop' }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const file = join(dir, 'models.json')
  const magpie = { api: 'openai-completions', apiKey: 'fake', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'mock', name: 'mock', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(file, JSON.stringify({ providers: { magpie } }))
  const env = { ...process.env, NERUKO_HOME: dir, NERUKO_MODELS: file, NERUKO_MODEL: 'mock' }
  const run = async (...args) => (await promisify(execFile)(process.execPath, ['neruko.js', ...args], { env })).stdout.trim()
  assert.equal(await run('ask', '柚子七号'), '好呀')
  await run('report', 'blog', 'info', '部署成功')
  assert.equal(await run('brief'), '没有待你拍板的事。')
  await run('report', 'game', 'ask', '选择试玩时间')
  assert.equal(await run('brief'), '好呀')
  assert.equal(requests.length, 2)
  const history = JSON.stringify(requests[1])
  for (const word of ['Neruko', '柚子七号', '好呀', '选择试玩时间']) assert.ok(history.includes(word), word)
  assert.ok(!history.includes('部署成功'))
})
