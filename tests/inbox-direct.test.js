import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { runHost } from '../src/host/server.js'
import { connect, endpoint } from '../src/local.js'

test('直连容量拒收后沿用原编号，回执可由独立读者核实，重开仍只收录一次', { timeout: 10000 }, async t => {
  const dir = mkdtempSync('/tmp/neruko-direct-'), project = 'demo', env = process.env
  process.env = { ...env, HOME: dir, PATH: dir, NERUKO_HOME: dir, NERUKO_MODELS: join(dir, 'no-model.json') }
  let db, socket, client, done
  t.after(async () => {
    try {
      db?.close()
      socket?.destroy()
      if (client) {
        await client.call('shutdown')
        client.close()
        await done
      }
    } finally {
      process.env = env
      rmSync(dir, { recursive: true, force: true })
    }
  })
  const ready = Promise.withResolvers()
  done = runHost(dir, { ready: ready.resolve })
  await Promise.race([ready.promise, done])
  client = await connect(dir)
  socket = createConnection(endpoint(dir, { name: 'agents' }))
  const file = join(dir, 'inbox.sqlite')
  db = new DatabaseSync(file)
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  const read = async () => JSON.parse((await lines.next()).value)
  const write = (...frames) => socket.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  write({ type: 'hello', project, cwd: dir, sessionId: 'demo-session', reportAck: true })
  const hello = await read()
  assert.equal(hello.reportAck, true)
  await client.call('adopt', { project, address: hello.address })
  db.exec("INSERT INTO inbox_load(source,active) VALUES ('demo',10000)")
  const sent = client.call('send', { project, text: '构建结果？' })
  const { id } = await read()
  const report = { type: 'report', id, message: '构建通过' }
  write({ type: 'ack', id }, report)
  assert.equal((await sent).id, id)
  assert.deepEqual(await read(), { type: 'report_ack', id, status: 'retry' })
  assert.deepEqual(await client.call('recent'), [])
  db.exec("UPDATE inbox_load SET active=0 WHERE source='demo'")
  write(report)
  const ack = await read()
  assert.deepEqual(ack, { type: 'report_ack', id, status: 'accepted', reportId: ack.reportId })
  const verify = () => {
    assert.deepEqual(db.prepare('SELECT id FROM reports').all().map(row => row.id), [ack.reportId])
    assert.deepEqual(db.prepare('SELECT report,mechanism,event FROM inbox_queue').all().map(row => ({ ...row })),
      [{ report: ack.reportId, mechanism: 'direct', event: id }])
  }
  verify()
  write(report, { ...report, message: '改写' })
  assert.deepEqual(await read(), ack)
  assert.deepEqual(await read(), { type: 'report_ack', id, status: 'rejected' })
  db.close()
  db = new DatabaseSync(file, { readOnly: true })
  verify()
})
