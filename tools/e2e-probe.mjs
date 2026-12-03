/**
 * Manual end-to-end probe against the running LAN gateway: create a real
 * session, send one prompt, observe the SSE stream (turn/items/approvals/
 * questions), then clean up. Used by the Lead for live verification.
 *
 * Usage:
 *   node tools/e2e-probe.mjs --prompt="请用 pwsh 执行 Get-Date 并只回复输出" [--wait=45000] [--keep]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const BASE = process.env.DSH_REMOTE_BASE ?? 'http://127.0.0.1:8765'

/**
 * Read the pairing token from the plugin state file.
 * @returns {string} token.
 */
function readToken() {
  const fromEnv = process.env.DSH_REMOTE_TOKEN
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  const file = path.join(home, 'dsh-remote', 'state.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')).token
}

const token = readToken()
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=')
  return [key, rest.join('=') || true]
}))
const prompt = typeof args.prompt === 'string' && args.prompt !== '' ? args.prompt : '请只回复 OK 两个字。'
const waitMs = Number(args.wait ?? 60000)
const keep = args.keep === true

/**
 * Call one gateway API.
 * @param {string} method HTTP method.
 * @param {string} pathname path under /api/v1.
 * @param {unknown} [body] JSON body.
 * @returns {Promise<any>} parsed JSON.
 */
async function api(method, pathname, body) {
  const response = await fetch(`${BASE}/api/v1${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${pathname} -> ${response.status} ${text.slice(0, 300)}`)
  return text === '' ? {} : JSON.parse(text)
}

const startedAt = Date.now()
const stamp = (event) => `[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${event.type ?? event.event} ${event.sessionId ?? ''} ${JSON.stringify(event.event ?? event.item?.status ?? event.approval ?? event.question ?? '').slice(0, 240)}`

console.log('server:', JSON.stringify(await api('GET', '/server')))
const created = await api('POST', '/sessions', {})
const sessionId = created.session?.id
if (typeof sessionId !== 'string') throw new Error('session creation returned no id')
console.log('created session:', sessionId, 'title:', created.session.title)

const abort = new AbortController()
const events = []
const streamPromise = (async () => {
  const response = await fetch(`${BASE}/api/v1/events?token=${encodeURIComponent(token)}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal,
  })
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
      if (type === 'ping') continue
      events.push({ at: Date.now() - startedAt, type, data })
      console.log(stamp({ type, ...data }))
    }
  }
})().catch((error) => {
  if (error.name !== 'AbortError') console.error('stream error:', String(error))
})

await new Promise((resolve) => setTimeout(resolve, 500))
await api('POST', '/watch', { sessionIds: [sessionId] })
await new Promise((resolve) => setTimeout(resolve, 300))
const sent = await api('POST', `/sessions/${sessionId}/messages`, { text: prompt, mode: 'queue', clientRequestId: randomUUID() })
console.log('prompt accepted:', JSON.stringify(sent))

const deadline = Date.now() + waitMs
let sawApproval = false
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const finished = events.some((event) => event.type === 'turn' && event.data.state === 'ended')
  if (events.some((event) => event.type === 'approval')) sawApproval = true
  if (finished) break
}

const summary = await api('GET', `/sessions/${sessionId}`)
console.log('final status:', summary.session?.status)
const counts = events.reduce((accumulator, event) => {
  accumulator[event.type] = (accumulator[event.type] ?? 0) + 1
  return accumulator
}, {})
console.log('event counts:', JSON.stringify(counts))
const items = await api('GET', `/sessions/${sessionId}/messages?limit=50`)
for (const item of items.items) {
  const preview = (item.blocks ?? []).map((block) => block.type === 'text' ? block.text : `[${block.type}]`).join(' ').replace(/\s+/g, ' ').slice(0, 160)
  console.log(`  ${item.role}/${item.status}: ${preview}`)
}
console.log('approval seen:', sawApproval)
abort.abort()
await streamPromise

if (!keep) {
  try {
    await api('POST', `/sessions/${sessionId}/archived`, { archived: true })
    console.log('cleaned up (archived):', sessionId)
  } catch (error) {
    console.error('cleanup failed:', String(error))
  }
}
