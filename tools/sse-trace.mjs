/**
 * Trace the SSE item frames for one fresh prompt: creates a session, watches it,
 * sends a prompt, and prints every item frame in arrival order with role/seq.
 * Used to diagnose transcript ordering between the gateway and the mobile UI.
 *
 * Usage: node tools/sse-trace.mjs [--keep] [--text="只回复 OK"]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const BASE = process.env.DSH_REMOTE_BASE ?? 'http://127.0.0.1:8765'
const token = JSON.parse(fs.readFileSync(path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'dsh-remote', 'state.json'), 'utf8')).token
const keep = process.argv.includes('--keep')
const textArg = process.argv.find((arg) => arg.startsWith('--text='))
const text = textArg === undefined ? '只回复 OK' : textArg.slice('--text='.length)

/**
 * Call one gateway API.
 * @param {string} method method.
 * @param {string} pathname path under /api/v1.
 * @param {unknown} [body] JSON body.
 * @returns {Promise<any>} JSON result.
 */
async function api(method, pathname, body) {
  const response = await fetch(`${BASE}/api/v1${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await response.text()
  if (!response.ok) throw new Error(`${method} ${pathname} ${response.status} ${raw.slice(0, 200)}`)
  return raw === '' ? {} : JSON.parse(raw)
}

const created = await api('POST', '/sessions', { title: `sse-trace-${randomUUID().slice(0, 8)}` })
const sessionId = created.session.id
console.log('session:', sessionId)

const abort = new AbortController()
;(async () => {
  const response = await fetch(`${BASE}/api/v1/events?token=${encodeURIComponent(token)}`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const eventLine = frame.split('\n').find((line) => line.startsWith('event: '))
      const dataLine = frame.split('\n').find((line) => line.startsWith('data: '))
      if (eventLine === undefined || dataLine === undefined) continue
      const type = eventLine.slice(7)
      let data
      try {
        data = JSON.parse(dataLine.slice(6))
      } catch {
        continue
      }
      if (data.sessionId !== undefined && data.sessionId !== sessionId && (data.item?.id ?? '').indexOf(sessionId) < 0) continue
      if (type === 'item') {
        const item = data.item ?? data
        console.log(`ITEM op=${data.op} rev=${data.revision} seq=${item.seq} role=${item.role} status=${item.status} id=${item.id} blocks=${(item.blocks ?? []).map((b) => b.type).join(',')}`)
      } else if (type === 'turn') {
        console.log(`TURN ${data.state}`)
      }
    }
  }
})().catch((error) => {
  if (error.name !== 'AbortError') console.error('stream:', String(error))
})

await new Promise((resolve) => setTimeout(resolve, 400))
await api('POST', '/watch', { sessionIds: [sessionId] })
await new Promise((resolve) => setTimeout(resolve, 300))
console.log('prompt:', JSON.stringify(await api('POST', `/sessions/${sessionId}/messages`, { text, mode: 'queue', clientRequestId: randomUUID() })))
await new Promise((resolve) => setTimeout(resolve, 20000))
abort.abort()
if (!keep) {
  await api('POST', `/sessions/${sessionId}/archived`, { archived: true })
  console.log('archived', sessionId)
}
