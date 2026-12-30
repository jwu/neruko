import { createRequire } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import { highlightAnswer, layoutAnswer } from '../src/terminal-highlight.js'
import { message } from '../src/terminal-screen.js'
import { painter, themes } from '../src/terminal-colors.js'
import { stripVTControlCharacters } from 'node:util'
import width from 'string-width'

function tokens(text) {
  let previous = 0
  return highlightAnswer(text).map(({ start, end, role }) => {
    assert.ok(previous <= start && start < end && end <= text.length)
    previous = end
    return [role, text.slice(start, end)]
  })
}

test('Markdown keeps markers and UTF-16 offsets without styling ordinary prose', () => {
  const text = '## 标题\n🌙 **粗体** 和 `**原样**` [文档](https://example.org)\n> 引用 __重点__\n- 内容\n12. 下一项'
  assert.deepEqual(tokens(text), [
    ['heading', '## 标题'], ['strong', '**粗体**'], ['inlineCode', '`**原样**`'],
    ['link', '[文档](https://example.org)'], ['quote', '> 引用 '], ['strong', '__重点__'],
    ['bullet', '-'], ['bullet', '12.'],
  ])
})

test('a streaming code fence preserves original HTML entities and multiline scopes', () => {
  const text = '🌙\n```js example\n/* <span>\n& */ const x = "<&lt;>🌙\'"; return 42'
  const result = tokens(text)
  assert.deepEqual(result.filter(([role]) => role !== 'code'), [
    ['fence', '```js example'], ['comment', '/* <span>\n& */'], ['keyword', 'const'],
    ['string', '"<&lt;>🌙\'"'], ['keyword', 'return'], ['number', '42'],
  ])
  assert.equal(result.slice(1).map(([, value]) => value).join(''), text.slice(text.indexOf('/*')))
})

test('only a matching fence ends a block and unsupported languages stay plain', () => {
  for (const language of ['', 'unknown', 'constructor', '__proto__']) {
    const body = 'const x = 1\n~~~\n```\n**bold**'
    assert.deepEqual(tokens(`~~~~${language}\n${body}\n~~~~~\n# 后文`), [
      ['fence', `~~~~${language}`], ['code', body], ['fence', '~~~~~'], ['heading', '# 后文'],
    ])
  }
})

test('oversized code and grammar failures keep the original code range', t => {
  const source = 'const x = "🌙";\n'.repeat(4096)
  const result = tokens('```js\n' + source)
  assert.equal(result.length, 2)
  assert.deepEqual(result[1], ['code', source])
  const hljs = createRequire(import.meta.url)('highlight.js/lib/common')
  t.mock.method(hljs, 'highlight', () => { throw new Error('grammar failed') })
  assert.deepEqual(tokens('```js\nconst x = 1'), [['fence', '```js'], ['code', 'const x = 1']])
})

test('class and function names use distinct scopes', () => {
  const result = tokens('```js\nclass Thing { run() {} }\n```')
  assert.deepEqual(result.filter(([role]) => role === 'function' || role === 'type'), [
    ['type', 'Thing'], ['function', 'run'],
  ])
})

test('diff marks added and removed lines', () => {
  assert.deepEqual(tokens('```diff\n-old\n+new\n```').filter(([role]) => role !== 'code'), [
    ['fence', '```diff'], ['removed', '-old'], ['added', '+new'], ['fence', '```'],
  ])
})

test('answer layout keeps source code literal and aligns later spans after a leading table', () => {
  const table = '| 功能 | Pi | Neruko |\n|---|:---:|:---:|\n| 代码语法高亮 | ✅ | 待确认 |\n| 表格自动排版 | ✅ | 待确认 |'
  const literal = '```unknown\n' + table + '\n  **保持**\n```'
  const sample = table + '\n**粗体**\n' + literal
  assert.equal(layoutAnswer(literal, 32, true).source, literal)
  for (const columns of [40, 80]) {
    for (const depth of [1, 4, 24]) {
      const rows = message('assistant', sample, columns, painter(themes.system, depth), {}, depth > 1)
      assert.ok(rows.every(row => width(row) <= columns))
      assert.equal(rows[0], 'Neruko:')
      assert.ok(rows.includes('代码语法高亮 │ ✅ │ 待确认'))
      if (depth > 1) assert.ok(rows[5].includes('\x1b[1m粗体\x1b[22m'))
      else assert.ok(!rows.join('').includes('\x1b'))
      assert.equal(rows.slice(6).map(stripVTControlCharacters).join('\n'), literal)
    }
  }
})

test('identifiers, escaped stars and blocks following a table stay literal', () => {
  assert.equal(layoutAnswer(String.raw`*a\*b*`, 40, true).source, 'a*b')
  const path = layoutAnswer('`C:\\`', 40, true)
  assert.equal(path.source, 'C:\\')
  assert.deepEqual(path.spans.map(span => span.role), ['inlineCode'])
  const escaped = String.raw`foo__bar__baz \*literal\* __重点__`
  assert.equal(layoutAnswer(escaped, 40, true).source, 'foo__bar__baz *literal* 重点')
  for (const columns of [40, 80]) {
    for (const body of ['# 标题 | 说明', '```unknown a|b\n**keep**', '```unknown a|b\n**keep**\n```']) {
      assert.ok(layoutAnswer('A | B\n--- | ---\n' + body, columns, true).source.endsWith('\n' + body))
    }
  }
})

test('TypeScript highlights the greeting without changing interpolation or indentation', () => {
  const sample = '```typescript\nfunction greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n```'
  const { source, spans } = layoutAnswer(sample, 64, true)
  assert.equal(source, sample)
  const pieces = role => spans.filter(s => s.role === role).map(s => source.slice(s.start, s.end))
  assert.deepEqual(pieces('keyword'), ['function', 'return'])
  assert.equal(pieces('string').join(''), '`Hello, ${name}!`')
})

test('long plain answers and unmatched Markdown delimiters leave no ranges', () => {
  assert.deepEqual(highlightAnswer('普通文本\n'.repeat(200_000) + '['.repeat(100_000) + '](missing'), [])
})
