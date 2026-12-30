import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

export function hc(...args) {
  return JSON.parse(execFileSync('hc', args, { encoding: 'utf8', timeout: 75000, maxBuffer: 8 << 20, stdio: 'pipe' }))
}

// A snapshot establishes identity. Never treat its current status as a new event.
export function eventReader(box, project) {
  const { address, cwd, name } = project
  let created
  return frame => {
    if (frame.terminals) {
      const t = frame.terminals.find(t => t.address === address && t.cwd === cwd)
      if (!t || t.status?.app !== 'pi') throw Error('目标与登记的 Pi 会话不符')
      created = t.created_ms
      return
    }
    const event = frame.params
    if (frame.method !== 'event' || event.terminal !== address || !created) return
    if (!['status', 'turn', 'finished'].includes(event.type)) return
    const current = box.registry.get(name)
    if (current.address !== address || current.cwd !== cwd) throw Error('项目已重新绑定，请重启 watch')
    const data = event.data
    const state = event.type === 'status' ? data?.state ?? data?.status?.state ?? data?.status : event.type
    if (!['working', 'idle', 'done', 'blocked', 'error', 'turn', 'finished'].includes(state)) return
    return box.emit({ project: name, topic: `hc.${state}`, id: `${address}/${created}/${event.seq}`,
      body: `${address} · ${state}` })
  }
}

export async function watch(box, name) {
  const project = box.registry.get(name)
  if (project.address?.startsWith('direct:')) throw Error('直连回报请用 /inbox 查看，watch 只支持 Herdr')
  if (!project.address) throw Error('请先绑定在线 Lead')
  const read = eventReader(box, project)
  const child = spawn('hc', ['events', '--json', '--terminal', project.address], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = once(child, 'close')
  const stop = () => child.kill()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const lines = createInterface({ input: child.stdout })
    for await (const line of lines) {
      const frame = JSON.parse(line)
      const result = read(frame)
      if (result?.status === 'accepted') console.log(result)
      if (frame.params?.type === 'finished') break
    }
  } finally {
    stop()
    const [code] = await exit
    if (code) throw Error(`hc events 退出码 ${code}`)
  }
}
