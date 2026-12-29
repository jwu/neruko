import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  { encoding: 'utf8' }).split('\0').filter(Boolean).sort()
const hash = createHash('sha256')
for (const file of files) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) continue
  const body = stat.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : readFileSync(file)
  hash.update(JSON.stringify([file, stat.mode, body.length])).update(body)
}
console.log(hash.digest('hex'))
