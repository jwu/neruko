// Commands are checked independently in action-risk.ts. For natural language,
// associate each verb with its own object, including fronted objects and lists.
const action = /(?<destructive>删掉|清空|删光|删库|删表|清库|清盘|销毁|擦除|抹掉)|(?:删除|删了|清除|清理|重置|覆盖|格式化|移除)(?!按钮|文案|图标|率)|\b(?:delete|purge|destroy|truncate|format|overwrite|remove)\b(?!\s+button)/gi
const stored = /数据|文件|目录|记录|备份|分区|磁盘|硬盘|生产库|线上库|仓库|分支|日志|历史|账号|账户|[\w-]+\.\w+|\b(?:data|databases?|db|files?|directories|directory|records?|backups?|disks?|drives?|tables?|logs?|branch(?:es)?|repository|repositories|accounts?|everything)\b/i
const modifier = /(?:请|直接|全部|都|一并|立即|彻底|进行|需要|可以|予以|必须|\s)*$/
const fronted = new RegExp(`(?:${stored.source}|表|项目|全部|所有)(?:库|夹|表)?[”’」\x60]*${modifier.source}`, 'i')
const negation = /(?:禁止|避免|无需|切勿|请勿|不要|不得|不能|不应|不许|不允许|不|勿|(?<!分|区|特|个)别|\bnever|\bnot|\bdon['’]t)\s*(?:再|直接|随意|擅自|执行)?\s*(?:[把将][^,;。\n]*)?$/i
const boundary = /[。!?;]|(?<!\d)\.(?=\s|$)|然后|随后|(?<!合|一)并(?!发|行|列)(?:且)?|同时|但|\b(?:then|but|and(?=\s+(?:review|check|verify|report|inspect|test)\b))\b/i
const listItem = /^\s*(?:[-*•]|\d+[.)、])\s*/
const instruction = /^(?:检查|回报|验证).+/
const introducesList = /^(?:以下|如下|这些|下列|目标|对象|内容|:|\bthe following\b)/i

function target(verb: string, object: string) {
  if (/^(?:[~/]|\.\.?\/|(?:全部|所有)(?:内容)?$|一切$)/.test(object)) return true
  if (verb === '删除' && /^项目|表/.test(object)) return true
  if (verb !== '覆盖' && /全部|所有/.test(object)) return true
  if (verb === '覆盖' && /^[^、和与及后再]*(?:场景|用例)$/.test(object)) return false
  return stored.test(object)
}

function listedTarget(verb: string, after: string, parts: string[], first: number) {
  const list = introducesList.test(after)
  // A comma can also separate coordinated nouns from an existing object.
  if (after && !list) {
    const next = parts[first] ?? ''
    return /(?:和|与|及|、|\band\b)/i.test(next) && !instruction.test(next) && !next.match(action)
      && fronted.test(next) && target(verb, next)
  }
  const marked = list && listItem.test(parts[first] ?? '')
  for (let j = first; j < parts.length; j++) {
    if (j > first && (!list || marked) && !listItem.test(parts[j])) break
    const object = parts[j].replace(listItem, '')
    // A marked list may contain a separate (possibly negated) action. Its
    // own pass handles that action without hiding the remaining objects.
    const bullet = listItem.test(parts[j])
    if (object.match(action)) {
      if (bullet) continue
      break
    }
    if (!bullet && instruction.test(object)) break
    if (target(verb, object.replace(/^记录(?=.)/, ''))) return true
  }
  return false
}

function inSentence(sentence: string) {
  const parts = sentence.split(/[,\n]/).map(part => part.trim()).filter(Boolean)
  for (const [index, part] of parts.entries()) {
    const verbs = [...part.matchAll(action)]
    let start = 0
    let denied = false
    for (const [i, match] of verbs.entries()) {
      const verb = match[0]
      const before = part.slice(start, match.index).trim()
      start = match.index + verb.length
      const after = part.slice(start, verbs[i + 1]?.index).trim()
      const previous = parts[index - 1] ?? ''
      const splitObject = !before.replace(modifier, '') && /[把将被]/.test(previous) && fronted.test(previous)
      denied = negation.test(before) || (splitObject && negation.test(previous)) || (denied && /(?:或|和|与|及|、|\bor)$/i.test(before))
      if (denied) continue
      // Under test coverage, a branch can be control flow. Keep any other
      // explicit object, including a repository qualifying the branch.
      if (verb === '覆盖' && /测试$/.test(before) && after.endsWith('分支') && !stored.test(after.slice(0, -2))) continue
      if (match.groups?.destructive || splitObject || target(verb, after)) return true

      // 把文件覆盖为… / 旧文件，直接覆盖
      if (/[把将被]/.test(before) && target(verb, before)) return true
      if (/^(?:掉|了|完|干净|即可)?$/.test(after)) {
        if (fronted.test(before)) return true
        if (!before.replace(modifier, '') && fronted.test(previous)) return true
      }
      if (!verbs[i + 1] && listedTarget(verb, after, parts, index + 1)) return true
    }
  }
  return false
}

export function destroysStoredObject(message: string) {
  return message.split(boundary).some(inSentence)
}
