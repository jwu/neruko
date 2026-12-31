import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { projects, ProjectError } from '../core/projects.js'
import { stillCurrent } from './auto-follow.ts'
import { hc } from '../adapters/herdr.js'

const { dir, method, project, address, text } = workerData
const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
try {
  const registry = projects(db, (command, ...args) => {
    // Discovery may block long enough for the user to revoke this task.
    const id = workerData.snapshot?.dispatchId
    if (command === 'send' && id && !db.prepare(`SELECT 1 FROM dispatch_log d JOIN action_requests a ON a.id=d.action
      WHERE d.action=? AND d.stopped IS NULL AND a.status='running'`).get(id))
      throw new ProjectError('已停止跟进，未发送')
    if (command === 'send' && id && !stillCurrent(db, id))
      throw new ProjectError('任务已有新回报，未发送')
    return hc(command, ...args)
  })
  let result
  switch (method) {
    case 'prepare': result = registry.review(workerData.snapshot); break
    case 'confirm': result = registry.review(workerData.snapshot, null, true); break
    case 'discover': result = registry.discover(address); break
    case 'adopt': result = registry.adopt(project, address); break
    case 'start': result = registry.lead(project, undefined, workerData.reviewBinding); break
    case 'send': result = registry.lead(project, text); break
    default: throw Error()
  }
  parentPort.postMessage({ result })
} catch (error) {
  parentPort.postMessage(error instanceof ProjectError ? { problem: error.message, code: error.code } : {})
} finally { db.close() }
