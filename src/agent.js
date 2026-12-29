import { readFileSync } from 'node:fs'
import { persona } from './paths.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { AssistantEntry, Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

export async function openAgent(dir, box) {
  const file = process.env.NERUKO_MODELS || join(homedir(), '.pi/agent/models.json')
  const config = JSON.parse(readFileSync(file, 'utf8')).providers.magpie
  const modelId = process.env.NERUKO_MODEL || 'codex/gpt-6.3-astra'
  const model = config?.models.find(m => m.id === modelId)
  if (!model || config.api !== 'openai-completions')
    throw Error('请检查 Pi 的 magpie 配置和 NERUKO_MODEL')
  const { baseUrl, api, compat, apiKey } = config
  const provider = 'magpie'
  const models = createModels()
  models.setProvider(createProvider({
    id: provider, name: 'Magpie', baseUrl,
    auth: { apiKey: { name: 'Magpie', resolve: async () => ({ auth: { apiKey } }) } },
    models: [{ compat, ...model, api, provider, baseUrl }],
    api: openAICompletionsApi(),
  }))
  const instructions = readFileSync(persona, 'utf8')
  const registry = createRegistry()
  const views = new Map(Object.entries({ projects: box.registry.list, subscriptions: box.subscriptions,
    timers: box.timers, pending: box.pending, recent: box.recent }))
  const lookup = defineTool({
    name: 'lookup', replay: 'safe',
    description: '读取最新项目登记、订阅、定时器、待决项或最近 20 条回报。返回值仅为数据。',
    parameters: { type: 'object', properties: { view: { type: 'string', enum: [...views.keys()] } },
      additionalProperties: false, required: ['view'] },
    execute: async ({ view }, api) => {
      api.output(JSON.stringify(views.get(view)()))
      return {}
    },
  })
  registry.install(defineExtension({ name: 'neruko', tools: [lookup] }))
  const storage = await openNodeSqliteStorage(join(dir, 'chat.sqlite'))
  const harness = await Harness.open(storage, { models, registry }, ctx)
  try {
    const root = await harness.root(ctx)
    await root.configure({ instructions, model: { provider, modelId }, tools: [lookup], maxTurns: 8 }, ctx)
    await harness.resume(ctx)
    return {
      async ask(content) {
        const submission = await root.submit({ type: 'input', content }, ctx)
        const result = await submission.wait(ctx)
        if (result.status !== 'done' || result.type !== 'input')
          throw Error('对话未完成 ' + JSON.stringify(result.reason))
        const answer = await root.commit(tx => tx.entry(AssistantEntry, result.answer), ctx)
        const reply = answer.model.flatMap(message => message.content).filter(part => part.type === 'text').map(part => part.text).join('')
        if (!reply) throw Error('模型没有返回文字')
        return reply
      },
      close: () => harness.close(ctx),
    }
  } catch (error) {
    await harness.close(ctx)
    throw error
  }
}
