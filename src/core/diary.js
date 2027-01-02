import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export function targetDate(argument, now) {
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(v => String(v).padStart(2, '0')).join('-')
  const day = argument === '' ? today : typeof argument === 'string' && /^\d\d-\d\d$/.test(argument)
    ? today.slice(0, 5) + argument : argument
  if (typeof day !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(day) || day > today ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
    throw Object.assign(Error('请使用今天或更早的有效日期，格式为 MM-DD 或 YYYY-MM-DD'), { code: 'invalid_input' })
  return { day, checkedOn: today }
}

// Only return evidence about this particular file. Never include diary text in inbox or tool results.
export function inspectDiary(cwd, day, metadataOnly = false) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return { state: 'unsafe' }
  const dir = join(cwd, '01-daily-日记'), path = join(dir, day + '.md')
  const unsafe = { state: 'unsafe', path }
  let fd
  try {
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    if (!folder) return { state: 'absent', path }
    if (!folder.isDirectory() || realpathSync(dir) !== dir) return unsafe
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) return { state: 'absent', path }
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) || stat.size > 1024n * 1024n) return unsafe
    if (metadataOnly) return { state: 'present', path }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const same = s => s.dev === stat.dev && s.ino === stat.ino && s.ctimeNs === stat.ctimeNs && s.size === stat.size
    if (!same(fstatSync(fd, { bigint: true }))) return unsafe
    const data = Buffer.alloc(Number(stat.size))
    if (readSync(fd, data) !== data.length || !same(fstatSync(fd, { bigint: true })) ||
        !same(lstatSync(path, { bigint: true })) || realpathSync(path) !== path) return unsafe
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (text.includes('\0')) return unsafe
    const log = text.match(/^## 日志[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1].trim()
    const logState = !log ? 'empty' : log === '美好的一天，从这里开始' ? 'placeholder' : 'present'
    return { state: 'present', path, bytes: data.length, digest: createHash('sha256').update(data).digest('hex'),
      logState, logDigest: createHash('sha256').update(log ?? '').digest('hex'), references: (text.match(/^!\[\[Daily References\.base#/gm) ?? []).length }
  } catch { return unsafe } finally { if (fd !== undefined) closeSync(fd) }
}
