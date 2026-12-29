import { readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'

const root = resolve(import.meta.dirname, '..')
const { profile, version, files } = JSON.parse(readFileSync(resolve(root, '.lead/template.json')))
const errors = []
const seen = new Set()
function visit(path) {
  if (seen.has(path)) return
  seen.add(path)
  const source = readFileSync(path, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '')
  for (const [, link] of source.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https?:/.test(link)) continue
    const [name, anchor] = link.split('#')
    const target = name ? resolve(dirname(path), name) : path
    if (!target.startsWith(root + sep) || !target.endsWith('.md')) continue
    try {
      visit(target)
      if (anchor && !readFileSync(target, 'utf8').split('\n').some(line => /^#+ /.test(line) &&
        line.replace(/^#+ /, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-') === decodeURIComponent(anchor)))
        errors.push(`无对应标题 ${link}`)
    } catch { errors.push(`无法读取 ${link}`) }
  }
}
visit(resolve(root, 'AGENTS.md'))
for (const file of ['specs/project.md', 'workflows/project.md', ...Object.keys(files)]) {
  const path = resolve(root, file)
  if (!path.startsWith(root + sep)) throw Error('清单路径越界')
  if (file.endsWith('.md') && !seen.has(path)) errors.push(`任务入口无法到达 ${file}`)
  if (files[file] && createHash('sha256').update(readFileSync(path)).digest('hex') !== files[file])
    errors.push(`共享文件已改变 ${file}`)
}
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1 }
else console.log(`${profile} ${version.slice(0, 12)} · 入口可达，共享文件一致`)
