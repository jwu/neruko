import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

const roles = ['coder', 'reviewer', 'scout', 'worker', 'writer']
const read = file => readFileSync(file, 'utf8')
const skill = '.agents/skills/lead/SKILL.md'

test('Lead 入口、角色名和只读边界', () => {
  assert.match(read(skill), /^---\nname: lead\n/)
  assert.match(read(skill), /^disable-model-invocation: true$/m)
  assert.ok(read('AGENTS.md').includes(skill))
  for (const role of roles) {
    const file = `.pi/agents/${role}.md`
    assert.ok(read('specs/lead.md').includes(file))
    const header = read(file).split('---')[1].trim().split('\n')
    assert.ok(header.includes('name: ' + role))
    assert.ok(header.includes('maxDepth: 0'))
    assert.ok(header.some(line => line.startsWith('models: magpie/')))
    if (['scout', 'reviewer'].includes(role)) assert.ok(header.includes('tools: read, grep, find, ls'))
  }
})

// The repository uses ATX headings and inline Markdown links.
const docs = ['README.md', 'AGENTS.md', skill]
for (const dir of ['specs', 'workflows', '.pi/agents']) {
  for (const name of readdirSync(dir, { recursive: true })) {
    if (name.endsWith('.md')) docs.push(join(dir, name))
  }
}
const prose = file => read(file).replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '')
const headings = file => [...prose(file).matchAll(/^(#{1,6}) +(.+)$/gm)]
const anchor = title => title.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-')

test('研发文档可从索引找到，相对链接与标题锚点有效', () => {
  for (const file of docs) {
    for (const dir of ['specs', 'workflows']) {
      const index = join(dir, 'README.md')
      if (file.startsWith(dir + sep) && file !== index) {
        const name = file.slice(dir.length + 1).replaceAll(sep, '/')
        assert.ok(read(index).includes('](' + name + ')'), index + ' 未收录 ' + name)
      }
    }
    for (const [, link] of prose(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(link)) continue
      const [target, fragment] = link.split('#')
      const path = target ? resolve(dirname(file), target) : resolve(file)
      const message = file + ' → ' + link
      assert.ok(path.startsWith(process.cwd() + sep) && existsSync(path), message)
      if (fragment && path.endsWith('.md'))
        assert.ok(headings(path).some(([, , title]) => anchor(title) === decodeURIComponent(fragment)), message)
    }
  }
})

test('规范与工作流的标题连续，操作步骤先写动作', () => {
  for (const file of docs.filter(file => /^(specs|workflows)[/\\]/.test(file))) {
    const levels = headings(file).map(([, marks]) => marks.length)
    assert.equal(levels.filter(n => n === 1).length, 1, file)
    assert.equal(levels[0], 1, file)
    levels.forEach((n, i) => assert.ok(!i || n <= levels[i - 1] + 1, file))
    if (!file.startsWith('workflows' + sep) || file === join('workflows', 'README.md')) continue
    const lines = prose(file).trim().split(/\r?\n/).filter(Boolean)
    assert.match(lines[1], /^(?!#|\d+\.|\|).+/, file + ' 缺少适用情形')
    const steps = lines.filter(line => /^\d+\. /.test(line))
    assert.ok(steps.length, file + ' 缺少编号步骤')
    for (const step of steps) assert.match(step, /^\d+\. \*\*[^*。]+\*\*。.+/, file + ' ' + step)
  }
})
