import { stripVTControlCharacters } from 'node:util'

const kinds = ['finish', 'blocked', 'failed', 'ask'] as const
const deployments = ['unknown', 'not_deployed', 'deployed'] as const

type Outcome = {
  evidence: string[]
  remaining: string[]
  deployment: typeof deployments[number]
  options: string[]
}

export type TaskEvent = Outcome & {
  taskId: string
  eventId: string
  kind: typeof kinds[number]
  result: string
  sequence?: number
}

// Keep the same version details while review is pending, unavailable or mistaken.
// This affects display only, never task identity, deployment status or permissions.
export function rolloutBlocker(project: string, event: Pick<TaskEvent, 'kind' | 'result' | 'remaining' | 'evidence'>) {
  if (project !== 'neruko-dev' || event.kind !== 'blocked') return
  const version = /本机生效受阻|(?:当前窗口|旧窗口|\bTUI\b(?!-\d)).{0,32}(?:切换|版本|旧版|更新|[a-f\d]{7})/iu
  const details = [event.result, ...event.remaining, ...event.evidence.filter(line => version.test(line))]
  if (!details.some(line => version.test(line))) return
  const [result, ...notes] = details
  notes.sort((a, b) => Number(version.test(b)) - Number(version.test(a)))
  return [result, ...notes].map(line => stripVTControlCharacters(line).replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 360).toWellFormed()).join(' ').slice(0, 1200).toWellFormed()
}

const identifier = /^[a-zA-Z0-9._:-]{1,128}$/
const list = { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 1024 } }

// The direct link supplies taskId from the acknowledged request.
export const eventProperties = {
  eventId: { type: 'string', pattern: identifier.source },
  kind: { type: 'string', enum: kinds },
  result: { type: 'string', minLength: 1, maxLength: 4096 },
  evidence: list, remaining: list, options: list,
  deployment: { type: 'string', enum: deployments },
  sequence: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim() && !value.includes('\0')
}

function validList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= list.maxItems && value.every(item => text(item, list.items.maxLength))
}

export function parseTaskEvent(body: string): TaskEvent | undefined {
  if (Buffer.byteLength(body) > 32 * 1024 || !body.trimStart().startsWith('{')) return
  let value
  try { value = JSON.parse(body) } catch { return }
  if (Object.keys(value).some(key => key !== 'taskId' && !Object.hasOwn(eventProperties, key))) return
  const { taskId, eventId, kind, result, sequence, deployment = 'unknown', evidence = [], remaining = [], options = [] } = value
  if (typeof taskId !== 'string' || !identifier.test(taskId) || typeof eventId !== 'string' || !identifier.test(eventId) ||
      !kinds.includes(kind) || !text(result, eventProperties.result.maxLength) || !deployments.includes(deployment) ||
      !validList(evidence) || !validList(remaining) || !validList(options) || (kind !== 'ask' && options.length) ||
      (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 1))) return
  return { taskId, eventId, kind, result, evidence, remaining, options, deployment, ...(sequence !== undefined && { sequence }) }
}

export function legacyOutcome(body: string): Outcome {
  const outcome: Outcome = { evidence: [], remaining: [], options: [], deployment: 'unknown' }
  const lines = stripVTControlCharacters(body).split(/[\r\n\p{Zl}\p{Zp}]/u)
  for (const raw of lines) {
    const line = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/(?:^|\s|[：:])\/[a-z][\w-]*(?:\s.*|$)/i, '').trim()
    for (const sentence of line.split(/(?<=[。！？；])/)) {
      if (/如果|假如|若|是否|示例|[?？]/.test(sentence)) continue
      if (/未(?:提交(?:或|和|、))?部署|没有部署/.test(sentence)) outcome.deployment = 'not_deployed'
      else if (outcome.deployment === 'unknown' &&
          /^(?:\[[A-Z][A-Z0-9-]*-\d+(?:[、,，][A-Z][A-Z0-9-]*-\d+)*\]\s*)?(?:(?:本次|本机|新版|当前版本|候选版本)\s*)?(?:UI\s*)?(?:已部署|部署成功)[。！；]?$/.test(sentence.trim()))
        outcome.deployment = 'deployed'
    }
    const match = /^(证据|余项)[：:。]\s*(.+)/.exec(line)
    if (!match) continue
    const items = match[1] === '证据' ? outcome.evidence : outcome.remaining
    if (items.length < list.maxItems) items.push(match[2].slice(0, list.items.maxLength).toWellFormed())
  }
  return outcome
}
