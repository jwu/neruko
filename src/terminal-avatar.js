import { deflateSync } from 'node:zlib'
import { painter } from './terminal-colors.js'
import sprite from '../assets/neruko-perch.json' with { type: 'json' }

export const glance = sprite.timeline
// Eye movements continue independently of streamed text and pauses.
export const thinking = [
  [1150, 'upLeft:up'], [980, 'upRight:up'], [160, 'closed:up'],
  [1250, 'upRight:closed'], [820, 'upLeft:up'], [170, 'closed:up'],
]
export const speaking = [
  [800, 'upLeft:up'], [180, 'upLeft:closed'], [690, 'upLeft:up'],
  [170, 'closed:up'], [440, 'upLeft:up'],
]

// Keep one opening and one rest on the clock, regardless of packet frequency.
// New text can request the next movement but cannot keep postponing it.
export function speechMotion(refresh) {
  let recent = [], shape = '', timer, pending = false, pauseUntil = 0, small = false

  function stop() {
    clearTimeout(timer)
    timer = undefined
    recent = []
    shape = ''
    pending = small = false
    pauseUntil = 0
  }

  function open() {
    const fast = recent.length >= 6
    pending = false
    shape = fast && small ? 'small' : 'open'
    small = !small
    timer = setTimeout(() => rest(fast ? 100 : 150), fast ? 120 : 180)
  }

  function rest(duration) {
    shape = ''
    if (!recent.length && !pauseUntil) {
      stop()
      refresh()
      return
    }
    const delay = Math.max(duration, pauseUntil - Date.now())
    timer = setTimeout(() => {
      timer = undefined
      pauseUntil = 0
      if (pending && Date.now() - recent.at(-1) <= 180) {
        open()
        refresh()
      } else pending = false
    }, delay)
    refresh()
  }

  function update(before, after) {
    if (!after || !after.startsWith(before)) return stop()
    const delta = after.slice(before.length)
    if (!delta) return
    const now = Date.now()
    recent = recent.filter(time => now - time < 400)
    if (!recent.length) small = false
    let letters = 0, boundary = 0
    for (const char of delta) {
      if (/[\p{L}\p{N}]/u.test(char)) letters = Math.min(8, letters + 1)
      else if (/[。！？.!?…\n]/u.test(char)) boundary = 320
      else if (/[，、,；;：:]/u.test(char)) boundary ||= 180
    }
    recent.push(...Array(letters).fill(now))
    recent = recent.slice(-8)
    // A punctuation mark sets one deadline. A stream of comma-terminated
    // chunks must not extend the same pause indefinitely.
    if (boundary && !pauseUntil && (shape || !timer)) pauseUntil = now + boundary
    if (!timer) {
      if (letters) open()
      else if (boundary) rest(boundary)
    } else if (!shape && letters) pending = true
  }

  // Completion can arrive before the first paint. Finish only the current
  // opening and discard all pending movement, without delaying the transcript.
  function finish() {
    if (!shape) return stop()
    pending = false
    recent = []
    pauseUntil = 0
    small = false
  }

  return { update, finish, stop, get shape() { return shape } }
}
export const graphicsQuery = '\x1b_Ga=q,i=52418,t=d,f=24,s=1,v=1;AAAA\x1b\\'
const encoded = new Map()

// Measure from the screen column of each face, not the UTF-16 draft offset.
// The cat tracks immediately. Sample the latest target when Neruko catches up,
// so continuous typing cannot indefinitely postpone her first glance.
export function followDraft(refresh) {
  let current = 'idle', target, timer
  // Stagger the two blinks. Only the lids change, so the gaze can still track
  // cursor movement during a blink and reopen at the latest target.
  const blinks = [
    [1700], [180, 'cat'], [1240], [160, 'neruko'],
    [2670], [160, 'neruko'], [940], [220, 'cat'], [2280], [160, 'neruko'],
  ]
  let lidTimer, phase = 0
  function blink() {
    lidTimer = setTimeout(() => {
      phase = (phase + 1) % blinks.length
      blink()
      refresh()
    }, blinks[phase][0])
  }
  function stop() {
    clearTimeout(lidTimer)
    lidTimer = undefined
    phase = 0
    clearTimeout(timer)
    timer = undefined
    current = 'idle'
  }
  function look(column, graphics) {
    const direction = center => column < center - 2 ? 'left' : column > center + 2 ? 'right' : 'down'
    target = direction(graphics ? 9 : 11)
    if (current !== target && !timer) {
      timer = setTimeout(() => {
        timer = undefined
        current = target
        refresh()
      }, current === 'idle' ? 260 : 100)
    }
    if (!lidTimer) blink()
    const closed = blinks[phase][1]
    const cat = direction(graphics ? 16 : 24)
    return `${closed === 'neruko' ? 'closed' : current}:${closed === 'cat' ? 'closed' : cat}`
  }
  return { look, stop }
}

// Keep the same half-lowered lids. Move the irises down one pixel and leave
// the whites visible above them. The cat perks up and peers over the ledge.
function watching(key) {
  const [neruko, cat, mouth] = key.split(':')
  const rows = [...sprite.base]
  function stamp(x, y, text) {
    rows[y] = rows[y].slice(0, x) + text + rows[y].slice(x + text.length)
  }
  if (mouth) {
    stamp(27, 26, 'aaaa')
    stamp(27, 27, mouth === 'open' ? 'akka' : 'arra')
    if (mouth === 'open') stamp(27, 28, 'arra')
  }
  if (neruko === 'closed') {
    // Reuse just the closed eyelids from the idle portrait, not the cat's eyes.
    for (let y = 18; y <= 23; y++) stamp(15, y, sprite.variants[5][y].slice(15, 43))
  } else if (neruko === 'upLeft' || neruko === 'upRight') {
    for (const x of [17, 32]) {
      const iris = x + (neruko === 'upLeft' ? 1 : 4)
      for (const y of [20, 21, 22]) stamp(x, y, 'wwwwwwwww')
      stamp(iris, 20, 'vkkv')
      stamp(iris, 21, 'veew')
    }
    stamp(17, 20, 'k')
    stamp(40, 20, 'k')
  } else if (neruko !== 'idle') {
    const offset = { left: 0, down: 2, right: 4 }[neruko]
    for (const x of [17, 32]) {
      // Lower both lids and irises without opening the eyes into a stare.
      stamp(x, 18, 'ppppppppp')
      stamp(x, 20, 'kkkkkkkkk')
      stamp(x, 21, 'wwwwwwwww')
      stamp(x, 22, 'wwwwwwwww')
      stamp(x, 23, 'wwwwwwwww')
      stamp(x, 24, 'aaaaaaarf')
      stamp(x + offset, 21, 'tkkw')
      stamp(x + offset, 22, 'vkkw')
      stamp(x + offset, 23, 'veev')
    }
    stamp(17, 21, 'k')
    stamp(40, 21, 'k')
  }
  stamp(50, 15, 'b')
  stamp(65, 15, 'b')
  if (cat === 'closed') return rows
  for (const x of [52, 59]) {
    const pupil = x + { left: 0, down: 1, right: 2, up: 1 }[cat]
    stamp(x, 24, 'jjjj')
    stamp(x, 25, 'jjjj')
    stamp(x, 26, 'jjjj')
    stamp(pupil, 25, 'kk')
    stamp(pupil, cat === 'up' ? 24 : 26, 'kk')
  }
  return rows
}

// Nearest-neighbour expansion keeps the tiny eyes sharp when the terminal scales the image.
function pixels(index) {
  if (encoded.has(index)) return encoded.get(index)
  const colors = Object.fromEntries(Object.entries(sprite.colors).map(([key, rgb]) => [key, parseInt(rgb.slice(1) + 'ff', 16)]))
  const rows = typeof index === 'string' ? watching(index) : Object.assign([...sprite.base], sprite.variants[index])
  const data = Buffer.alloc(272 * 136 * 4)
  for (let y = 0; y < 136; y++) {
    const row = rows[y >> 2]
    for (let x = 0; x < 272; x++) data.writeUInt32BE(colors[row[x >> 2]] ?? 0, (y * 272 + x) * 4)
  }
  const payload = deflateSync(data).toString('base64')
  encoded.set(index, payload)
  return payload
}

// Ghostty can retain the old texture when replacing a placement with the same ID.
export function portrait() {
  let id = 52001, previous
  function remove() {
    if (!previous) return ''
    previous = undefined
    return `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`
  }
  function place(index, row, force) {
    if (!force && previous?.row === row && previous.index === index) return ''
    let result = remove()
    id = id === 52001 ? 52002 : 52001
    previous = { row, index }
    result += `\x1b[${row};4H`
    const data = pixels(index)
    for (let i = 0; i < data.length; i += 4096) {
      const head = i ? '' : `a=T,t=d,f=32,o=z,i=${id},p=1,s=272,v=136,c=16,r=4,C=1,`
      result += `\x1b_G${head}q=2,m=${Number(i + 4096 < data.length)};${data.slice(i, i + 4096)}\x1b\\`
    }
    return result
  }
  return { place, remove }
}

// Foreground-only alternative for multiplexers that don't pass graphics through.
export function characterPortrait(depth) {
  const color = painter({ hair: '#d3d5e5', shade: '#9294ad', pupil: '#ff4565', cat: '#f7bf81', paw: '#ffd4c2' }, depth)
  return index => {
    const [neruko, kitten, mouth] = typeof index === 'string' ? index.split(':') : []
    const up = neruko === 'upLeft' || neruko === 'upRight'
    const x = neruko ? { idle: 1, left: 0, down: 1, right: 3, upLeft: 0, upRight: 3 }[neruko] : index < 2 ? 1 : index === 2 ? 2 : 3
    const iris = up || index === 4 ? '▔▔' : neruko && neruko !== 'idle' ? '▄▄' : '▀▀'
    const lips = mouth === 'open' ? '  o  ' : mouth === 'small' ? '  ▪  ' : '  ─  '
    const eye = index === 5 || neruko === 'closed' ? color('shade', '╰───╯')
      : color('shade', '▀'.repeat(x)) + color('pupil', iris) + color('shade', '▀'.repeat(3 - x))
    const gaze = { left: '▖  ▖', down: '▄  ▄', right: '▗  ▗' }
    const cat = index && kitten !== 'closed' ? color('cat', gaze[kitten] ?? '▀  ▀') : color('shade', '─  ─')
    return [
      color('hair', '  ▄▆███▛▜███▙▄  '),
      color('hair', ' ▟▛▂▂▂▂▂▘▂▂▂▂▂▜▙ ') + color('shade', '  ◢◣  ◢◣'),
      color('hair', ' █▏') + eye + ' ' + eye + color('hair', '▕█ ') + color('shade', '  ▌') + cat + color('shade', '▐'),
      color('hair', '▟█▎') + color('paw', '╭╥╮') + lips + color('paw', '╭╥╮') + color('hair', '▕█▙') + color('shade', '──╰╥ω─╥╯'),
    ]
  }
}
