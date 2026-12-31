import width from 'string-width'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function cells(line) {
  // Leave oversized lines to the plain wrapper instead of padding every continuation.
  if (!line?.includes('|') || line.length > 8192 || line.startsWith('    ')) return
  const text = line.trim()
  if (/^(?:`{3,}|~{3,}|>|#{1,6}\s|[-+*]\s|\d{1,9}[.)]\s)/.test(text)) return
  const parts = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '|') {
      if (i) parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  if (!start) return
  if (start < text.length) parts.push(text.slice(start))
  return parts.map(part => part.trim().replaceAll('\\|', '|'))
}

function columnWidths(records, available) {
  const sizes = records[0].map(() => 2)
  for (const record of records) {
    record.forEach((cell, i) => { sizes[i] = Math.max(sizes[i], width(cell)) })
  }
  // Fit short columns first and share the remaining space among longer ones.
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b])
  order.forEach((i, index) => {
    sizes[i] = Math.min(sizes[i], Math.floor(available / (sizes.length - index)))
    available -= sizes[i]
  })
  return sizes
}

function wrapCell(text, size) {
  if (width(text) <= size) return [text]
  const lines = []
  let line = '', used = 0
  for (const { segment } of graphemes.segment(text)) {
    const length = width(segment)
    if (length > size) return
    if (used + length > size) {
      lines.push(line)
      line = ''
      used = 0
    }
    line += segment
    used += length
  }
  lines.push(line)
  return lines
}

function align(text, size, marker) {
  const space = size - width(text)
  const left = !marker.endsWith(':') ? 0 : marker.startsWith(':') ? Math.floor(space / 2) : space
  return { padding: left, line: ' '.repeat(left) + text + ' '.repeat(space - left) }
}

export function tableAt(lines, index, columns, content) {
  const markers = cells(lines[index + 1])
  if (!markers?.length || !markers.every(cell => /^:?-+:?$/.test(cell))) return
  const available = columns - 3 * (markers.length - 1)
  if (available < 2 * markers.length) return
  const header = cells(lines[index])
  if (header?.length !== markers.length) return
  const records = [header]
  for (let i = index + 2; i < lines.length; i++) {
    const record = cells(lines[i])
    if (record?.length !== markers.length) break
    records.push(record)
  }

  const sizes = columnWidths(records, available)
  const rows = []
  let end = index + 1
  for (const record of records) {
    const parts = record.map((cell, i) => wrapCell(cell, sizes[i]))
    if (parts.includes(undefined)) break
    const height = Math.max(...parts.map(part => part.length))
    for (let row = 0; row < height; row++) {
      let left = 0
      const cells = []
      rows.push(parts.map((part, i) => {
        const value = part[row] ?? ''
        const { padding, line } = align(value, sizes[i], markers[i])
        if (value) cells.push({ left: left + padding, text: value })
        left += sizes[i] + 3
        return line
      }).join(' │ '))
      content?.push(cells)
    }
    if (record === header) {
      rows.push(sizes.map(size => '─'.repeat(size)).join('─┼─'))
      content?.push([])
    }
    end++
  }
  if (rows.length) return { end, rows }
}
