import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { validAddress } from '../core/projects.js'

const run = promisify(execFile)
const states = new Set(['idle', 'working', 'done', 'blocked', 'error'])

async function metadata(args, signal) {
  signal?.throwIfAborted()
  let result
  try {
    result = await run('hc', args, { signal, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1 << 20 })
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw Error('output_limit')
    throw Error(error.killed ? 'timeout' : 'offline')
  }
  signal?.throwIfAborted()
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw Error('invalid_response')
  }
}

function checkLive(terminal) {
  if (terminal.machine !== undefined && terminal.machine !== 'local') throw Error('unsupported_target')
  if (terminal.state === 'finished') throw Error('offline')
  if (terminal.state !== 'live') throw Error('invalid_response')
}

function label(labels, key) {
  const value = labels?.[key]
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw Error('invalid_response')
  return value
}

export async function inspectLead(address, signal) {
  if (!validAddress(address) || address.includes('/')) throw Error('unsupported_target')
  const list = await metadata(['ls', '--json'], signal)
  if (!Array.isArray(list?.terminals)) throw Error('invalid_response')
  const matches = list.terminals.filter(t => t?.address === address)
  if (!matches.length) throw Error('offline')
  if (matches.length !== 1) throw Error('invalid_response')
  const [listed] = matches
  checkLive(listed)
  if (listed.agent !== 'pi') throw Error('unsupported_target')

  const detail = await metadata(['get', '--json', '--', address], signal)
  if (!detail?.address) throw Error('invalid_response')
  if (detail.address !== address) throw Error('binding_changed')
  checkLive(detail)
  if (detail.status?.app !== 'pi' || (detail.agent !== undefined && detail.agent !== 'pi'))
    throw Error('unsupported_target')
  const { created_ms: createdMs, labels } = detail
  if (!Number.isSafeInteger(createdMs) || createdMs <= 0 ||
      (listed.created_ms !== undefined && listed.created_ms !== createdMs)) throw Error('binding_changed')
  // The list reports the launch directory, not the current foreground process.
  const cwd = detail.foreground?.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) throw Error('invalid_response')
  if (labels != null && (typeof labels !== 'object' || Array.isArray(labels))) throw Error('invalid_response')
  return {
    address, machine: 'local', cwd, createdMs,
    session: label(labels, 'pi-herdr-agents.session'),
    file: label(labels, 'pi-herdr-agents.session-file'),
    status: states.has(detail.status.state) ? detail.status.state : null
  }
}
