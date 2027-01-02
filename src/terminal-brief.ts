import type { NotificationView } from './protocol.ts'

type Brief = NotificationView & { pending?: number[] }
const statuses = { completed: '已完成', failed: '失败', blocked: '阻塞', decision: '待决', notice: '提醒' }
const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi
const clean = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(uuid, '').trim()

// Compact only an uninterrupted run, preserving order, gaps and zero padding.
function compact(value: string) {
  value = value.replace(/^([A-Z][A-Z0-9-]*-)(\d+)[～~至–—]\1(\d+)$/, '$1$2～$3')
  const labels = value.split(/[、,，]\s*/)
  const first = /^([A-Z][A-Z0-9-]*-)(\d+)$/.exec(labels[0])
  if (!first || labels.length < 2) return value
  const [, prefix, digits] = first
  const start = Number(digits)
  if (!Number.isSafeInteger(start) || !labels.every((label, i) => label === prefix + String(start + i).padStart(digits.length, '0'))) return value
  return labels[0] + '～' + labels.at(-1)!.slice(prefix.length)
}

function bodyText(row: Brief, label: string) {
  let text = clean(row.summary).replace(/^(?:已向原任务索取验收证据|已询问原任务进度|已补充原派发信息)。/, '')
    .replace(/[（(]\s*[）)]/g, '').trim()
  for (const prefix of [row.project, row.taskId, label]) {
    if (prefix && text.startsWith(prefix) && /^[\s:：·]|$/.test(text.slice(prefix.length)))
      text = text.slice(prefix.length).replace(/^[\s:：·]+/, '')
  }
  return text.replace(/^[：:]+\s*/, '')
}

// Older reviews and raw fallback results can contain a whole acceptance log.
// Keep complete sentences, preferring a limitation or next action over routine checks.
const risk = /崩溃|仅限|仅支持|仅在|仍有|异常|不兼容|须|待确认|风险|超时|失败|阻塞|未通过|待授权|请授权|需你|仍需|需要|待决|决定|请选择|请核对|缺少|丢失|无法|不能|不可用|不支持|未确认|未核实|未实测|尚未|仍未|回退|受限|余项|限制/
const tally = /(\d+)\s*\/\s*(\d+)(?!\d|\s*列)/g

function limitation(sentence: string) {
  return risk.test(sentence) || [...sentence.matchAll(tally)].some(([, passed, total]) => passed !== total)
}

function resultSentence(sentence: string, undeployed: boolean) {
  if (undeployed && /^(?:尚未|暂未|没有|未)部署(?:，(?:实跑|当前入口)(?:仍为|为|是)\s*[\da-f]{7,40})?。?$/.test(sentence)) return ''
  if (undeployed) sentence = sentence.replace(/，(?:尚未|暂未|没有|未)部署。$/, '。')
  if (limitation(sentence)) return sentence
  if (/^(?:已逐条核对(?:原派发)?验收条件|(?:本轮|本次)?(?:隔离复测|回归测试|专项测试)\s*\d+\/\d+\s*通过)。?$/.test(sentence)) return ''
  // Only strip an unqualified success at the end. Keep partial results and caveats.
  return sentence.replace(/，(?:选区(?:复制)?(?:及原有行为|与弹窗保护)?)?(?:隔离复测\s*\d+\/\d+\s*通过|通过隔离测试，专项 \d+\/\d+)。$/, '。')
}

function concise(text: string, undeployed: boolean) {
  const sentences = text.split(/(?<=[。！？])/u).map(s => resultSentence(s.trim(), undeployed)).filter(Boolean)
  const outcome = sentences.filter(s => limitation(s) || !/^(?:本轮|本次)?(?:隔离复测|回归测试|专项测试)\s*\d+\/\d+\s*通过/.test(s))
  const [first, ...rest] = outcome.length ? outcome : sentences
  if (!first) return ''
  const body = first + (rest.find(limitation) ?? (limitation(first) ? '' : rest[0] ?? ''))
  const points = Array.from(body)
  return points.length <= 120 ? body : points.slice(0, 66).join('') + '…' + points.slice(-50).join('')
}

export function taskBlock(row: Brief) {
  const label = compact(clean(row.taskId))
  const project = clean(row.project)
  const pending = row.pending?.filter(id => id !== row.reportId) ?? []
  const decision = row.summary.startsWith('请你决定。') || row.status === 'decision'
  const urgent = decision || pending.length > 0 || row.status !== 'completed'
  const undeployed = row.deployment === 'not_deployed'
  let body = bodyText(row, label)
  let status = statuses[row.status]
  if (decision && row.status === 'completed') status = '待决'
  if (decision && row.status !== 'decision' && row.status !== 'completed') status += ' · 待决'
  if (!urgent) {
    const stage = /^(设计(?:与接口走读)?|开发候选)(?:验收通过|已完成|完成)[，。]/.exec(body)
    if (stage) {
      status = stage[1] === '开发候选' ? '开发完成' : '设计完成'
      if (stage[1] === '开发候选' && stage[0].includes('验收通过')) status = '已验'
      body = body.slice(stage[0].length)
    }
    body = concise(body.replace(/^(?:已完成|验收通过)[，。]/, ''), undeployed && status !== '设计完成')
  }
  if (undeployed) {
    if (status === '已验') status = '已验未部署'
    else if (status === '已完成') status = '未部署'
    else if (!/尚未实现或部署|未部署/.test(body)) status += ' · 未部署'
  }
  if (row.deployment === 'deployed') status = status === '已完成' ? '回报已部署' : status + ' · 回报已部署'
  if (pending.length) status += (status.includes('待决') ? ' ' : ' · 待决 ') + pending.map(id => '#' + id).join('、')
  const title = ['#' + row.reportId, project, label.replaceAll('～', '~'), urgent && '⚠', status].filter(Boolean).join(' ')
  return `${title}\n${body || '详情见 /inbox。'}`
}
