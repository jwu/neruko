import { createServer } from 'node:http'

export function webhook(emit, token) {
  if (!token || token.length < 24) throw Error('请设置至少 24 字符的 NERUKO_TOKEN')
  return createServer(async (req, res) => {
    const end = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    if (req.method !== 'POST' || req.url !== '/events') return end(404, 'not found')
    if (req.headers.authorization !== `Bearer ${token}`) return end(401, 'unauthorized')
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return end(413, 'too large')
        chunks.push(chunk)
      }
      end(200, emit(JSON.parse(Buffer.concat(chunks).toString()), 'hook'))
    } catch (error) {
      if (error.code === 'inbox_busy') {
        res.setHeader('Retry-After', '1')
        return end(503, { code: 'inbox_busy', retryable: true })
      }
      if (error.code === 'ERR_SQLITE_ERROR') return end(503, 'storage error')
      end(400, 'invalid event')
    }
  })
}
