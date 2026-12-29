import { join } from 'node:path'
import { root } from '../src/paths.js'
import { message } from '../src/terminal-screen.js'
import { terminalTheme } from '../src/terminal-settings.js'

const styles = {
  soft: '单侧圆角',
  powerline: 'Powerline 分隔符',
  rail: '双侧色条',
  framed: '圆角与方角',
  mist: '无框留白',
  orbit: '圆角与色条',
  echo: '单侧色条',
  petal: '圆角框上署名',
  signal: '色条与箭头',
  ink: '方角与留白',
  luna: '箭头与圆角',
  ember: '单侧方角',
}
const args = process.argv.slice(2)
const long = args.includes('--long')
const [selected, extra] = args.filter(arg => arg !== '--long')
if (extra || (selected && !Object.hasOwn(styles, selected))) {
  console.error(`用法 just bubbles [${Object.keys(styles).join('|')}] [--long]`)
  process.exit(1)
}

// Fictional conversation. Keep both layouts on the same text and line breaks.
const turns = long ? [
  ['昨晚的 API benchmark 怎么样？值得上线吗？',
    `我会先把 5% 的流量切到新版本，观察半小时。首页快了不少，搜索接口在高峰期却变慢了。

用同一批 1,000 条请求对比 main 和 preview。下表是 p95 响应时间，越低越好。

Endpoint       main    preview    变化
GET /home     420 ms    260 ms    -38%
GET /feed     310 ms    248 ms    -20%
GET /search   180 ms    216 ms    +20%

搜索页的 cache hit rate 从 92% 掉到了 74%。先查一下缓存键，尤其是带空格和大小写混排的查询。`],
  ['给我个 TypeScript 例子，顺便说下怎么跑测试。',
    `如果搜索不区分大小写，可以在生成 key 前统一格式。原始输入留给 UI 展示。

\`\`\`ts
function cacheKey(query: string) {
  const term = query.trim().toLowerCase()
  return JSON.stringify(["search", term])
}

const a = cacheKey("  Neruko  ")
const b = cacheKey("neruko")
console.assert(a === b)
\`\`\`

在项目根目录运行测试，预期输出如下。
$ npm test -- search.test.ts
PASS  12 tests · 0 failed

还有个容易漏掉的边界。若不同用户能看到的结果不同，缓存键里也要包含权限范围。`],
] : [['今天有什么要我拍板的？', '博客封面还没定。\n我选夜景那张，标题更好读。']]

const columns = process.stdout.columns || 72
for (const [index, name] of Object.keys(styles).entries()) {
  if (selected ? selected !== name : long && !['rail', 'petal'].includes(name)) continue
  const { paint, bubbles } = terminalTheme(join(root, 'examples/bubbles', name))
  const number = String(index + 1).padStart(2, '0')
  console.log(paint('info', `${number}  ${name}  ·  ${styles[name]}`))
  console.log()
  for (const [question, reply] of turns) {
    console.log(message('user', question, columns, paint, bubbles).join('\n'))
    console.log(message('assistant', reply, columns, paint, bubbles).join('\n'))
    console.log()
  }
}
