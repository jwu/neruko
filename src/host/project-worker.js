import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { projects, ProjectError } from '../core/projects.js'
import { hc } from '../adapters/herdr.js'

const { dir, method, project, address, text } = workerData
const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { timeout: 5000 })
try {
  const registry = projects(db, hc)
  let result
  switch (method) {
    case 'prepare': result = registry.review(workerData.snapshot); break
    case 'confirm': result = registry.review(workerData.snapshot, null, true); break
    case 'discover': result = registry.discover(address); break
    case 'adopt': result = registry.adopt(project, address); break
    case 'start': result = registry.lead(project); break
    case 'send': result = registry.lead(project, text); break
    default: throw Error()
  }
  parentPort.postMessage({ result })
} catch (error) {
  parentPort.postMessage(error instanceof ProjectError ? { problem: error.message, code: error.code } : {})
} finally { db.close() }
