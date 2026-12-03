/**
 * Attach to an existing CDP target (Android WebView / Chrome) over its
 * DevTools WebSocket, evaluate expressions, capture console errors and a
 * screenshot. Used to debug the Android WebView against the real gateway.
 *
 * Usage:
 *   node tools/cdp-attach.mjs <wsUrl> [--eval="document.body.innerText"] [--out=path.png] [--wait=3000]
 */
import fs from 'node:fs'
import path from 'node:path'

const wsUrl = process.argv[2]
if (!wsUrl) {
  console.error('usage: node tools/cdp-attach.mjs <wsUrl> [--eval=...] [--out=...] [--wait=ms]')
  process.exit(2)
}
const options = { evalExpr: 'document.body.innerText', out: undefined, wait: 2000 }
for (const arg of process.argv.slice(3)) {
  const [key, ...rest] = arg.replace(/^--/, '').split('=')
  const value = rest.join('=')
  if (key === 'eval') options.evalExpr = value
  else if (key === 'out') options.out = value
  else if (key === 'wait') options.wait = Number(value) || options.wait
}

const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve)
  socket.addEventListener('error', reject)
})
let nextId = 1
const pending = new Map()
const events = []
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id !== undefined) {
    const entry = pending.get(message.id)
    if (entry !== undefined) {
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    }
    return
  }
  events.push(message)
})
/**
 * Send one CDP command.
 * @param {string} method CDP method.
 * @param {object} [params] parameters.
 * @returns {Promise<any>} result.
 */
function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout ${method}`))
    }, 15000)
  })
}
await send('Runtime.enable')
await send('Log.enable')
await send('Page.enable')
await new Promise((resolve) => setTimeout(resolve, options.wait))
const result = await send('Runtime.evaluate', { expression: options.evalExpr, returnByValue: true, awaitPromise: true })
console.log('EVAL:', JSON.stringify(result.result?.value ?? null).slice(0, 4000))
const exceptions = events.filter((event) => event.method === 'Runtime.exceptionThrown' || (event.method === 'Log.entryAdded' && event.params?.entry?.level === 'error'))
console.log('ERRORS:', JSON.stringify(exceptions.slice(-10), null, 1).slice(0, 4000))
if (options.out !== undefined) {
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: false })
  fs.mkdirSync(path.dirname(options.out), { recursive: true })
  fs.writeFileSync(options.out, Buffer.from(shot.data, 'base64'))
  console.log('SCREENSHOT:', options.out)
}
socket.close()
