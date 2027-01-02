import { once } from 'node:events'
import { inbox } from '../core/inbox.js'
import { watch } from '../adapters/herdr.js'
import { webhook } from '../adapters/webhook.js'

// Herdr cannot replay a rejected frame. Keep observing later events.
export function watchReceiver(box) {
  return {
    registry: box.registry,
    emit(event) {
      try { return box.emit(event) } catch (error) {
        if (error.code !== 'inbox_busy') throw error
        box.gap(event.project)
      }
    },
  }
}

// Standalone event sources have no access to the chat writer or Host commands.
export async function runSource(dir, command, project) {
  const box = inbox(dir)
  try {
    box.tick()
    if (command === 'watch') return await watch(watchReceiver(box), project)
    const server = webhook(box.emit, process.env.NERUKO_TOKEN)
    server.listen(Number(process.env.NERUKO_PORT || 8787), '127.0.0.1')
    await once(server, 'listening')
    console.log(`http://127.0.0.1:${server.address().port}/events`)
    const timer = setInterval(() => {
      try { box.tick() } catch (error) { console.error(error.message) }
    }, 1000)
    const stop = () => server.close()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try { await once(server, 'close') } finally { clearInterval(timer) }
  } finally { box.close() }
}
