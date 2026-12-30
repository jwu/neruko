// Only framed user messages have a background. Reset each style within its row.
// Palette adapted from https://github.com/atom/one-dark-syntax/blob/master/styles/colors.less
export const themes = {
  system: {
    userText: '#E6E6E6', userBackground: '#303030',
    heading: 'magenta', strong: 'blue', inlineCode: 'green', link: 'blue', quote: 'green',
    keyword: 'magenta', string: 'green', number: 'yellow', function: 'blue', type: 'yellow',
    operator: 'cyan', added: 'green', removed: 'red', fence: 'cyan', comment: 'cyan',
  },
  mono: {},
  'one-dark': {
    userText: '#D7DAE0', userBackground: '#303B4B',
    logo: '#C678DD', neruko: '#C678DD', user: '#61AFEF',
    info: '#56B6C2', warning: '#E5C07B', error: '#E06C75',
    heading: '#C678DD', strong: '#61AFEF', inlineCode: '#98C379', link: '#61AFEF',
    quote: '#98C379', fence: '#848B98', keyword: '#C678DD', string: '#98C379',
    number: '#D19A66', comment: '#848B98', function: '#61AFEF', type: '#E5C07B',
    operator: '#56B6C2', added: '#98C379', removed: '#E06C75',
  },
}

const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const hex = /^#[0-9a-f]{6}$/i
export function isColor(value) {
  return typeof value === 'string' && (value === 'default' || ansi.includes(value) || hex.test(value))
}

// Avoid programmable slots 0–15 when quantizing to the xterm cube and gray ramp.
function indexed(rgb) {
  const levels = [0, 95, 135, 175, 215, 255]
  let best, distance = Infinity
  for (let i = 16; i < 256; i++) {
    const n = i - 16
    const gray = 8 + 10 * (i - 232)
    const sample = i < 232
      ? [levels[Math.floor(n / 36)], levels[Math.floor(n / 6) % 6], levels[n % 6]]
      : [gray, gray, gray]
    const d = sample.reduce((sum, channel, j) => sum + (channel - rgb[j]) ** 2, 0)
    if (d < distance) { best = i; distance = d }
  }
  return best
}

function colorCode(color, depth, base) {
  if (depth < 4 || color === 'default') return ''
  if (ansi.includes(color)) return base + ansi.indexOf(color)
  const rgb = color.slice(1).match(/../g).map(byte => parseInt(byte, 16))
  if (depth >= 24) return `${base + 8};2;${rgb.join(';')}`
  if (depth >= 8) return `${base + 8};5;${indexed(rgb)}`
  // Use the dominant channels for the terminal's eight basic colors.
  const high = Math.max(...rgb), low = Math.min(...rgb)
  const threshold = high - low < 24 ? 128 : low + (high - low) * 0.6
  return base + rgb.reduce((index, channel, i) => index + (channel >= threshold ? 2 ** i : 0), 0)
}

const attributes = new Map([
  ['heading', [1, 22]], ['strong', [1, 22]], ['italic', [3, 23]], ['strike', [9, 29]],
])
const fallback = { italic: 'quote', strike: 'comment', bullet: 'operator', attribute: 'strong' }

export function painter(colors, depth) {
  const codes = new Map(Object.entries(colors).map(([key, color]) =>
    [key, colorCode(color, depth, key === 'userBackground' ? 40 : 30)]))
  return (key, text) => {
    const code = codes.get(key) ?? codes.get(fallback[key])
    const style = depth >= 4 && attributes.get(key)
    if (style) text = `\x1b[${style[0]}m${text}\x1b[${style[1]}m`
    if (!code) return text
    const reset = key === 'userBackground' ? 49 : 39
    return `\x1b[${code}m${text}\x1b[${reset}m`
  }
}
