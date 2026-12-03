/**
 * Capture a screenshot from a CDP page target (Android WebView or Chrome).
 *
 * Usage: node tools/cdp-shot.mjs <wsUrl> <outPath> [--surface=1|0] [--quality=80]
 */
import fs from 'node:fs'

const wsUrl = process.argv[2]
const outPath = process.argv[3]
if (wsUrl === undefined || outPath === undefined) {
  console.error('usage: node tools/cdp-shot.mjs <wsUrl> <outPath> [--surface=1|0]')
  process.exit(2)
}
let fromSurface = true
for (const arg of process.argv.slice(4)) {
  const match = /^--surface=([01])$/.exec(arg)
  if (match !== null) fromSurface = match[1] === '1'
}

const socket = new WebSocket(wsUrl)
let nextId = 1
const pending = new Map()

/**
 * Send one CDP command.
 * @param {string} method method name.
 * @param {object} [params] parameters.
 * @returns {Promise<any>} result.
 */
function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

socket.addEventListener('message', (event) => {
  const payload = JSON.parse(event.data)
  if (payload.id === undefined) return
  const waiter = pending.get(payload.id)
  if (waiter === undefined) return
  pending.delete(payload.id)
  if (payload.error !== undefined) waiter.reject(new Error(`${payload.error.code}: ${payload.error.message}`))
  else waiter.resolve(payload.result)
})

socket.addEventListener('open', async () => {
  try {
    await send('Page.enable')
    const metrics = await send('Page.getLayoutMetrics').catch(() => null)
    const size = metrics?.cssContentSize ?? null
    console.log('layout:', JSON.stringify(size))
    const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface, captureBeyondViewport: false })
    const bytes = Buffer.from(shot.data, 'base64')
    fs.writeFileSync(outPath, bytes)
    console.log('saved', outPath, bytes.length, 'bytes')
  } catch (error) {
    console.error('failed:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    socket.close()
  }
})
socket.addEventListener('error', (event) => {
  console.error('socket error:', event?.message ?? String(event))
  process.exitCode = 1
})
