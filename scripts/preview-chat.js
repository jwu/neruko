// Always run the terminal code bundled with the selected Host snapshot.
import { connect } from '../src/local.js'
import { terminalTheme } from '../src/terminal-settings.js'
import { runTerminal } from '../src/terminal.js'

export async function chat(dir, expected) {
  const client = await connect(dir, { signal: AbortSignal.timeout(5000) })
  try {
    const info = await client.call('previewInfo')
    if (info.preview !== expected.preview || info.pid !== expected.pid) throw Error('预览已切换，请重新运行 neruko preview')
    await runTerminal(client, 'chat', [], () => terminalTheme(dir), expected.label)
  } catch (error) {
    if (client.status === 'disconnected') throw Error('预览连接已结束，请在启动预览后重新运行 neruko preview')
    throw error
  } finally { client.close() }
}
