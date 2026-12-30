import { once } from 'node:events'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai'
import { AssistantEntry, createRegistry, Harness, UserEntry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { inbox } from '../src/core/inbox.js'

const model = 'neruko-demo'
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

function* diary() {
  const sites = ['旧车站', '北门花市', '河畔书店', '海边栈道', '钟楼', '渡口', '老茶馆', '玻璃温室', '露天剧场', '灯塔']
  const themes = [
    ['清晨的光', '等阳光刚好越过屋顶，把影子也留在画面里'],
    ['雨后的倒影', '蹲到水洼边，试试只拍水面里的世界'],
    ['路过的人', '先定好画框，等一个背影走到画面边缘'],
    ['风的痕迹', '把快门调慢一点，留住衣角或树叶的晃动'],
    ['暮色里的灯', '趁天空还有蓝色，找一盏暖黄色的灯做主角'],
  ]
  let day = 0
  for (const [theme, tip] of themes) {
    for (const site of sites) {
      yield [`摄影日记 · 第 ${++day} 天\n今天去${site}，拍点什么？`, `在${site}找找「${theme}」吧。${tip}。`]
      yield [`「${theme}」这组在${site}拍的照片怎么选？`, `给${site}留两张，一张交代环境，一张只突出${theme}。并排看时，先放远景。`]
      yield [`给第 ${day} 天的照片起个标题吧。`, `《${site}，${theme}》\n放进街巷影集时，可以在旁边留一行，写下当时听见的声音。`]
    }
  }
}

async function seed(dir) {
  const file = resolve(dir, 'chat.sqlite')
  if (existsSync(file) || existsSync(resolve(dir, 'inbox.sqlite'))) return
  const storage = await openNodeSqliteStorage(file)
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx)
  try {
    const root = await harness.root(ctx)
    await root.commit(async tx => {
      let timestamp = Date.now() - 300
      for (const [question, answer] of diary()) {
        await tx.appendEntry(UserEntry, root.id, { model: [{ role: 'user', content: question, timestamp: timestamp++ }] })
        await tx.appendEntry(AssistantEntry, root.id, { model: [{ role: 'assistant', content: [{ type: 'text', text: answer }],
          api: 'openai-completions', provider: 'magpie', model, stopReason: 'stop', timestamp: timestamp++,
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } }] })
      }
    }, ctx)
  } finally { await harness.close(ctx) }

  const box = inbox(dir)
  try {
    for (const [name, progress, question] of [
      ['album', '街巷影集初选完成，留下了 100 张照片。', '影集封面用旧车站还是灯塔？'],
      ['walk', '夜游路线已试走，全程约 45 分钟。', '周六夜游安排在六点还是七点出发？'],
      ['radio', '渡口的环境音已剪成三分钟片段。', '开场用汽笛声还是海浪声？'],
    ]) {
      box.registry.register(name, 'local', resolve(dir, name))
      box.report(name, 'info', progress)
      box.report(name, 'ask', question)
    }
  } finally { box.close() }
}

function answer(text) {
  if (text.startsWith('请整理这份收件箱快照。') && text.includes('\n{')) {
    let snapshot
    try { snapshot = JSON.parse(text.slice(text.indexOf('\n') + 1)) } catch {}
    if (Array.isArray(snapshot?.pending)) return summary(snapshot)
  }
  if (/照片|摄影|拍摄|影集/.test(text)) return '今天试试拍同一个地方的远景和特写吧。比如在渡口，先拍一整条岸线，再拍缆绳上的水珠。'
  if (/你好|在吗|早安/.test(text)) return '你好呀！向上翻能看到街巷摄影日记，也可以输入 /brief 看看有哪些事等你决定。'
  return '这里用固定示例回复，不会调用真实模型或执行操作。可以问我「今天拍什么照片」，或输入 /status 查看演示项目的进度。'
}

function summary({ pending, recent }) {
  const lines = [`待你决定的有 ${pending.length} 件。`, ...pending.map(r => `- #${r.id} ${r.lead} · ${r.body}`)]
  if (Array.isArray(recent)) lines.push('', '近期进度', ...recent.filter(r => r.kind === 'info').map(r => `- ${r.lead} · ${r.body}`))
  return lines.join('\n')
}

async function respond(req, res) {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
  try {
    req.setEncoding('utf8')
    let body = ''
    for await (const chunk of req) body += chunk
    const { content } = JSON.parse(body).messages.at(-1)
    const text = typeof content === 'string' ? content : content.map(p => p.text).join('')
    const reply = `【本地模拟】${answer(text)}`
    const header = { id: `chatcmpl-${crypto.randomUUID()}`, object: 'chat.completion.chunk', model, created: Math.floor(Date.now() / 1000) }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(delta, finish_reason = null) {
      const choices = [{ index: 0, delta, finish_reason }]
      res.write(`data: ${JSON.stringify({ ...header, choices })}\n\n`)
    }
    send({ role: 'assistant' })
    for (const content of reply.match(/.{1,5}/gsu)) {
      if (res.destroyed) return
      send({ content })
      await delay(35)
    }
    send({}, 'stop')
    res.end('data: [DONE]\n\n')
  } catch {
    if (!res.headersSent) res.writeHead(400)
    res.end()
  }
}

export async function startDemo(dir) {
  mkdirSync(dir, { recursive: true })
  await seed(dir)
  const server = createServer(respond)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const models = resolve(dir, `models-${crypto.randomUUID()}.json`)
  const magpie = { api: 'openai-completions', apiKey: 'demo', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: model, name: '本地模拟', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048, cost }] }
  async function close() {
    const closed = new Promise(done => server.close(done))
    server.closeAllConnections()
    await closed
    rmSync(models, { force: true })
  }
  try {
    writeFileSync(models, JSON.stringify({ providers: { magpie } }))
    return { models, model, close }
  } catch (error) {
    await close()
    throw error
  }
}
