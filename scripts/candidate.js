import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export function candidate(visit) {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' }).split('\0').filter(Boolean).sort()
  const hash = createHash('sha256')
  for (const file of files) {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    // A tracked directory may have been replaced by a link since checkout.
    const parent = dirname(file)
    if (realpathSync(parent) !== resolve(parent)) throw new Error(`候选路径经过符号链接：${file}`)
    const body = stat.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : readFileSync(file)
    hash.update(JSON.stringify([file, stat.mode, body.length])).update(body)
    visit?.(file, stat, body)
  }
  return hash.digest('hex')
}

if (import.meta.main ?? (process.argv[1] === import.meta.filename)) console.log(candidate())
