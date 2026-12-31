import { spawn } from 'node:child_process'

type Options = { platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, timeoutMs?: number }
type Command = [string, string[]]

function commands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Command[] {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.MOSH_CONNECTION) return []
  if (platform === 'darwin') return [['pbcopy', []]]
  if (platform === 'win32') return [['clip', []]]
  const tools: Command[] = []
  if (env.WAYLAND_DISPLAY) tools.push(['wl-copy', ['-t', 'text/plain']])
  if (env.DISPLAY) tools.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']])
  return tools
}

async function run([name, args]: Command, input: Buffer, env: NodeJS.ProcessEnv, timeout: number) {
  const child = spawn(name, args, {
    env, timeout, killSignal: 'SIGKILL', windowsHide: true,
    // A selection owner may fork and retain its output descriptors after the writer exits.
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  return new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0 && child.stdin.writableFinished))
    child.stdin.on('error', () => resolve(false))
    child.stdin.end(input)
  })
}

/** `osc52` means the sequence was sent. The terminal may ignore it. */
export async function copyText(
  text: string,
  output: { write: (data: string) => unknown, isTTY?: boolean },
  { platform = process.platform, env = process.env, timeoutMs = 1500 }: Options = {},
): Promise<'local' | 'osc52'> {
  if (!text || text.includes('\0')) throw new Error('无法复制空文本或含有空字符的文本')
  for (const command of commands(platform, env)) {
    // clip interprets piped UTF-8 using the console code page.
    const input = Buffer.from(text, platform === 'win32' ? 'utf16le' : 'utf8')
    if (await run(command, input, env, timeoutMs).catch(() => false)) return 'local'
  }

  if (output.isTTY === false || ((output === process.stdout || output === process.stderr) && !output.isTTY)) {
    throw new Error('无法向重定向的输出发送剪贴板内容')
  }
  // 75,000 UTF-8 bytes encode to at most 100,000 Base64 characters.
  if (Buffer.byteLength(text) > 75_000) throw new RangeError('内容超过 OSC 52 长度限制')
  try {
    await output.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
  } catch {
    throw new Error('无法发送剪贴板内容')
  }
  return 'osc52'
}
