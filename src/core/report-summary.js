import { stripVTControlCharacters } from 'node:util'

const decision = /(?:^|[，,]\s*)(?:(?:还|仍)?需(?:要)?|请|等待|待)(?:你|您|用户|负责人)?(?:拍板|决定|决策|确认|批准|选择)/
const deployment = /^(?:尚未|还未|未|暂未|已)部署|^当前(?:入口|运行|线上|版本|Host)/

function outcome(headline) {
  if (/^(?:进度|计划|预计|准备|如果|若|假如|示例|测试用例)|正在|进行中|\d+\s*\/\s*\d+|\d+%|[？?]/.test(headline)) return
  const clauses = headline.split(/[，,。；！!]/).map(text => text.trim())
  for (const clause of clauses) {
    if (/^(?:若|如果|假如)/.test(clause)) continue
    if (/(?:失败|未通过)(?:$|[：:])/.test(clause) && !/(?:未|没有|零|无)失败/.test(clause)) return 'failed'
    if (/(?:受阻|阻塞|卡住|无法继续)(?:$|[：:在])/.test(clause) && !/(?:无|没有|未|解除)阻塞/.test(clause)) return 'blocked'
  }
  if (/继续|下一步|进行验证|测试中|验证中|部分完成|(?:未|没有|即将|快要)(?:完成|通过|实现|部署成功)/.test(headline)) return
  const result = clauses[0]
  if (/(?:完成|已实现|已交付|已修复|已部署|部署成功|验收通过|通过(?:隔离)?验收|候选(?:验证|检查)?通过|验证通过)$/.test(result) || /^已完成[：:]/.test(result)) return 'completed'
}

function shorten(text, size) {
  if (text.length <= size) return text
  // 句尾常含部署状态，截去中间的细节。
  return `${text.slice(0, size - 17)}…${text.slice(-16)}`.toWellFormed()
}

export function reportSummary({ kind, body }) {
  const sentences = stripVTControlCharacters(body)
    .replace(/^\s*[【\[][^\]】\n]+[】\]]\s*/, '')
    .split(/[\r\n\p{Zl}\p{Zp}]/u)
    .flatMap(line => line.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\/[a-z].*/i, '').split(/(?<=[。！？；])/))
    .map(text => text.trim())
    .filter(Boolean)
  const [headline, ...details] = sentences
  const request = sentences.find(text => decision.test(text)) || (kind === 'ask' && details.find(text => /[？?]$/.test(text)))
  const problem = sentences.find(text => ['failed', 'blocked'].includes(outcome(text)))
  const continuing = details.some(text => /^(?:目前|还在|仍在|正在|继续|下一步|接下来|测试中|验证中)/.test(text))
  const status = kind === 'ask' || request ? 'decision' : problem ? outcome(problem)
    : !continuing && headline && outcome(headline)
  if (!status) return
  if (!headline) return { status, summary: '请查看原回报并决定。' }

  const impact = details.find(text => deployment.test(text) || /^(?:影响|原因)[：:]/.test(text))
  const index = sentences.findIndex(text => /^余项[。：:]/.test(text))
  const remaining = index >= 0 && (sentences[index].slice(3).trim() || sentences[index + 1])
  const parts = [...new Set([problem || headline, impact, request || remaining])].filter(Boolean)
  const summary = parts.map((text, i) => {
    const separator = i && !/[。！？；?!]$/.test(parts[i - 1]) ? '。' : ''
    return separator + shorten(text, i ? 49 : 100)
  }).join('')
  return { status, summary }
}
