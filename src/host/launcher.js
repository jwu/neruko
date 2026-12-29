import { defaultHome } from '../paths.js'
import { runHost } from './server.js'

process.umask(0o077)
const dir = process.env.NERUKO_HOME ?? defaultHome
if (!dir.trim() || !process.send) throw Error('请通过 neruko.js 启动 Host')
try {
  await runHost(dir, { temporary: true, ready: () => process.send?.({ ready: true }) })
} catch (error) {
  // A concurrent launch may have won the writer lock. The parent retries connect.
  if (process.connected) process.send(error.code === 'busy' ? { busy: true } : { error: error.message })
  process.exitCode = 1
}
