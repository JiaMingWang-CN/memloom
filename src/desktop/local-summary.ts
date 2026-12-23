import { request } from 'node:http'
import type { SummaryDispatchPayload } from '../shared/summary-worker.ts'

/** Send only two messages to a fixed direct loopback server. No redirects or ambient credentials. */
export async function dispatchLocalSummary(input: SummaryDispatchPayload): Promise<string | null> {
  const { title, body, instruction, route, signal } = input
  const url = new URL(route.destination)
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/v1/chat/completions' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return null
  const content = JSON.stringify({ title, body })
  if (Buffer.byteLength(content) > 8192) return null
  return new Promise((resolve, reject) => {
    const req = request(
      {
        agent: false,
        host: '127.0.0.1',
        port: Number(url.port),
        method: 'POST',
        path: url.pathname,
        signal,
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        res.on('error', reject)
        if (res.statusCode !== 200) {
          res.destroy()
          resolve(null)
          return
        }
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          data += chunk
          if (data.length > 16384) {
            res.destroy()
            resolve(null)
          }
        })
        res.on('end', () => {
          try {
            const result = JSON.parse(data) as { choices?: { message?: { content?: unknown } }[] }
            const value = result.choices?.[0]?.message?.content
            resolve(typeof value === 'string' ? value : null)
          } catch {
            resolve(null)
          }
        })
      },
    )
    req.on('error', reject)
    req.end(
      JSON.stringify({
        model: route.model,
        stream: false,
        max_tokens: 256,
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content },
        ],
      }),
    )
  })
}
