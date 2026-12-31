import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const installation = () => join(homedir(), '.local/share/neruko')
export const isCommit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)

export function releasePath(sha, base = installation()) {
  if (!isCommit(sha)) return null
  try {
    const dir = resolve(base, 'releases', sha)
    if (realpathSync(dir) !== dir) return null
    const marker = join(dir, '.neruko-release.json')
    if (!lstatSync(marker).isFile()) return null
    return JSON.parse(readFileSync(marker, 'utf8')).commit === sha ? dir : null
  } catch {
    return null
  }
}

export function deployedVersion(base = installation()) {
  try {
    const target = readlinkSync(join(base, 'current'))
    const sha = basename(target)
    const dir = releasePath(sha, base)
    return dir && (target === join('releases', sha) || target === dir) ? sha : null
  } catch {
    return null
  }
}

// The loader resolved current before execution. Never follow it again for process identity.
const root = dirname(import.meta.dirname)
const commit = basename(root)
export const runningVersion = dirname(root) === join(installation(), 'releases') && root === releasePath(commit)
  ? commit : null
