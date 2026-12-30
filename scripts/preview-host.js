import { basename, dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import { runHost } from '../src/host/server.js'

process.umask(0o077)
const snapshot = dirname(import.meta.dirname)
const digest = basename(snapshot)
const base = dirname(dirname(snapshot))
const mode = process.argv[2]
if (!process.connected || !/^[a-f0-9]{64}$/.test(digest) || !['demo', 'live'].includes(mode) ||
    snapshot !== join(base, 'builds', digest) || basename(base) !== '.preview') throw Error('请使用 just preview')
const dir = join(base, mode)
if (realpathSync(dir) !== dir) throw Error('预览数据目录不能是软链')
process.env.NERUKO_HOME = dir
const preview = `${mode} ${digest} ${process.argv[3]}`
// Keep the starter responsible for this process until the selection is durable.
let published = false
process.once('disconnect', () => { if (!published) process.exit(1) })
process.once('message', message => {
  if (message === 'published') {
    published = true
    process.disconnect()
  }
})
let demo
try {
  if (mode === 'demo') {
    const { startDemo } = await import('./preview-demo.js')
    demo = await startDemo(dir)
    process.env.NERUKO_MODELS = demo.models
    process.env.NERUKO_MODEL = demo.model
  }
  await runHost(dir, { preview, ready: () => process.send({ ready: true }) })
} catch {
  if (process.connected) process.send({ ready: false })
  process.exitCode = 1
} finally { await demo?.close() }
