import { readFileSync, unwatchFile, watchFile } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { isColor, painter, themes } from './terminal-colors.js'
import { defaultBubbles } from './terminal-screen.js'

const defaults = { avatar: true, logo: true, mouse: true, highlight: true, theme: 'system', colors: {}, bubbles: defaultBubbles }
const roles = [...Object.keys(themes['one-dark']), 'code']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function terminalSettings(file, colorsOnly = false) {
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      if (colorsOnly) return
      console.warn('无法读取或解析 terminal.json，已使用默认终端设置。')
    }
    data = {}
  }
  if (!object(data)) {
    if (colorsOnly) return
    console.warn('terminal.json 须为 JSON 对象，已使用默认终端设置。')
    data = {}
  }
  const invalid = []
  function option(key, value, fallback, valid) {
    if (value === undefined) return fallback
    if (valid(value)) return value
    invalid.push(key)
    return fallback
  }
  const theme = option('theme', data.theme, defaults.theme, value => typeof value === 'string' && Object.hasOwn(themes, value))
  const colors = option('colors', data.colors, {}, object)
  const resolved = {}
  for (const role of roles) {
    resolved[role] = option(`colors.${role}`, colors[role], themes[theme][role] ?? 'default', isColor)
  }
  if (colorsOnly) return invalid.length ? undefined : { theme, colors: resolved }
  const avatar = option('avatar', data.avatar, defaults.avatar, value => typeof value === 'boolean')
  const logo = option('logo', data.logo, defaults.logo, value => typeof value === 'boolean')
  const mouse = option('mouse', data.mouse, defaults.mouse, value => typeof value === 'boolean')
  const highlight = option('highlight', data.highlight, defaults.highlight, value => typeof value === 'boolean')
  const bubbles = option('bubbles', data.bubbles, {}, object)
  const style = value => ['plain', 'rounded', 'square', 'powerline', 'rail'].includes(value)
  const user = option('bubbles.user', bubbles.user, defaults.bubbles.user, style)
  const neruko = option('bubbles.neruko', bubbles.neruko, defaults.bubbles.neruko, style)
  const namePosition = option('bubbles.namePosition', bubbles.namePosition, defaults.bubbles.namePosition,
    value => ['inline', 'border', 'above'].includes(value))
  const layout = { user, neruko, namePosition }
  if (bubbles.userRail !== undefined) {
    layout.userRail = option('bubbles.userRail', bubbles.userRail, '▐', value => ['▐', '▌', '>'].includes(value))
  }
  if (bubbles.userAlign !== undefined) {
    layout.userAlign = option('bubbles.userAlign', bubbles.userAlign, 'right',
      value => value === 'left' || value === 'right')
  }
  if (namePosition === 'above' || (namePosition === 'inline' && bubbles.heading !== undefined)) {
    layout.heading = option('bubbles.heading', bubbles.heading, namePosition === 'above' ? 'Neruko' : 'Neruko:',
      value => typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(value))
  }
  if (invalid.length) console.warn(`terminal.json 中的 ${invalid.join('、')} 无效，已对这些项使用默认值。`)
  return { avatar, logo, theme, mouse, highlight, colors: resolved, bubbles: layout }
}

export function terminalTheme(dir) {
  const file = join(dir, 'terminal.json')
  const settings = terminalSettings(file)
  const disabled = process.env.NO_COLOR || process.env.TERM === 'dumb'
  const colorDepth = disabled ? 1 : process.stdout.getColorDepth?.() ?? 1
  const depth = settings.theme === 'mono' ? 1 : colorDepth
  let current = painter(settings.colors, depth)
  const paint = (key, text) => current(key, text)

  function watchColors(refresh) {
    function reload() {
      const next = terminalSettings(file, true)
      if (!next || (next.theme === settings.theme && isDeepStrictEqual(next.colors, settings.colors))) return
      Object.assign(settings, next)
      current = painter(next.colors, next.theme === 'mono' ? 1 : colorDepth)
      refresh()
    }
    watchFile(file, { persistent: false, interval: 200 }, reload)
    reload()
    return () => unwatchFile(file, reload)
  }

  function scrollbarColor() {
    const fg = settings.colors.fg
    if (colorDepth >= 24 && settings.theme !== 'mono' && fg.startsWith('#')) return fg
  }

  return { paint, watchColors, scrollbarColor, avatarDepth: settings.avatar && depth >= 4 ? depth : 0, logo: settings.logo, bubbles: settings.bubbles, mouse: settings.mouse, highlight: settings.highlight && depth >= 4 }
}
