import { createRequire } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import { highlightAnswer } from '../src/terminal-highlight.js'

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
    ['operator', '-'], ['operator', '12.'],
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

test('long plain answers and unmatched Markdown delimiters leave no ranges', () => {
  assert.deepEqual(highlightAnswer('普通文本\n'.repeat(200_000) + '['.repeat(100_000) + '](missing'), [])
})
