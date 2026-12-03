/**
 * Real ask_user end-to-end probe: create a session, ask the model to call
 * `ask_user_question`, answer it through the gateway, and verify the turn
 * continues. Also proves whether the phone-side answerer took over.
 *
 * Usage: node tools/e2e-question.mjs [--keep]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const BASE = process.env.DSH_REMOTE_BASE ?? 'http://127.0.0.1:8765'
const token = JSON.parse(fs.readFileSync(path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'dsh-remote', 'state.json'), 'utf8')).token
const keep = process.argv.includes('--keep')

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
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await response.text()
  return { status: response.status, body: raw === '' ? {} : JSON.parse(raw) }
}

const created = await api('POST', '/sessions', { title: `e2e-question-${randomUUID().slice(0, 6)}` })
const sessionId = created.body.session?.id
if (typeof sessionId !== 'string') throw new Error(`create failed: ${JSON.stringify(created)}`)
console.log('session:', sessionId)

const abort = new AbortController()
/** @type {Array<{type: string, data: any}>} */
const events = []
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
      if (type === 'ping') continue
      events.push({ type, data })
      if (type === 'question' && data.question?.sessionId === sessionId) {
        const question = data.question
        console.log('QUESTION received:', JSON.stringify(question.questions?.[0]?.question ?? '').slice(0, 80))
        const first = question.questions?.[0]
        const selected = first?.options?.[0]?.id
        const answer = { answers: [{ questionId: first?.id, selected: selected === undefined ? [] : [selected], custom: '' }] }
        const result = await api('POST', `/questions/${encodeURIComponent(question.id)}`, answer)
        console.log('ANSWER ->', result.status, JSON.stringify(result.body).slice(0, 160))
      } else if (type === 'turn') {
        console.log('TURN', data.state)
      } else if (type === 'approval') {
        console.log('APPROVAL (unexpected here)')
      }
    }
  }
})().catch((error) => {
  if (error.name !== 'AbortError') console.error('stream:', String(error))
})

await new Promise((resolve) => setTimeout(resolve, 500))
await api('POST', '/watch', { sessionIds: [sessionId] })
await new Promise((resolve) => setTimeout(resolve, 300))
const prompt = '请调用 ask_user_question 工具，问我一个问题「继续吗？」两个选项「继续」「停止」，然后根据我的选择只回复最终答案（一个字）。'
console.log('prompt:', JSON.stringify((await api('POST', `/sessions/${sessionId}/messages`, { text: prompt, mode: 'queue', clientRequestId: randomUUID() })).body))
const deadline = Date.now() + 120000
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  if (events.some((event) => event.type === 'turn' && event.data.state === 'ended')) break
}
const counts = events.reduce((accumulator, event) => {
  accumulator[event.type] = (accumulator[event.type] ?? 0) + 1
  return accumulator
}, {})
console.log('event counts:', JSON.stringify(counts))
const messages = await api('GET', `/sessions/${sessionId}/messages?limit=20`)
for (const item of messages.body.items ?? []) {
  const text = (item.blocks ?? []).filter((block) => block.type === 'text').map((block) => block.text).join(' ').replace(/\s+/g, ' ').slice(0, 120)
  console.log(`  ${item.seq} ${item.role}/${item.status}: ${text}`)
}
abort.abort()
if (!keep) {
  await api('POST', `/sessions/${sessionId}/archived`, { archived: true })
  console.log('archived', sessionId)
}
