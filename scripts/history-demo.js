import { runTerminal } from '../src/terminal.js'
import { terminalTheme } from '../src/terminal-settings.js'
import { root } from '../src/paths.js'
import { join } from 'node:path'

// Only the subscription and transport are simulated. The terminal reads the
// same moving window, earlier pages and live updates as a connected client.
if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM === 'dumb') {
  console.error('请在支持全屏的交互终端里运行 just history-demo。')
  process.exit(1)
}
const entries = []
function turn(question, answer) {
  entries.push({ id: entries.length + 1, role: 'user', text: question })
  entries.push({ id: entries.length + 1, role: 'assistant', text: answer })
}
const sites = ['旧车站', '海边栈道', '山顶公园', '河畔书店', '码头', '北门花市']
const themes = ['清晨的光', '街角的猫', '风里的树', '雨后倒影', '窗边的人']
for (let day = 1; day <= 140; day++) {
  const site = sites[day % sites.length]
  const subject = themes[day % themes.length]
  const note = `今天的主题是「${subject}」。带上相机去${site}走走吧。`
  turn(`摄影日记 · 第 ${day} 天\n今天拍什么？`, note)
}
turn('之前的摄影日记还在吗？', '在，向上滚动或按 PgUp 就能翻看。按 Ctrl+End 回到这里。\n这是离线体验，输入不会保存或发给模型。输入 /quit 退出。')
function page(end, limit) {
  const start = Math.max(0, end - limit)
  return { entries: entries.slice(start, end), before: start ? String(start) : null }
}
let update
const watch = { closed: new Promise(() => {}), stop() {} }
await runTerminal({
  watchConversation: () => ({ ...watch, value: page(entries.length, 100), start(fn) { update = fn } }),
  watchInbox: () => ({ ...watch, value: [], start() {} }),
  history: ({ before }) => page(Number(before), 50),
  submit({ text }) {
    turn(text, '这条消息只在本次离线体验中可见。')
    update(page(entries.length, 100))
    return {}
  },
  call() { throw Error('离线体验仅支持聊天和翻阅。输入 /quit 退出。') },
}, 'chat', [], () => terminalTheme(join(root, 'examples/bubbles/mist')))
