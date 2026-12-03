/**
 * Evaluate expressions inside a live Android WebView over CDP.
 *
 * Lighter than tools/phone-probe.mjs: no domain enabling and no page reload,
 * just `Runtime.evaluate` round-trips with a hard timeout, so it works while
 * the WebView is throttled in the background. Use it to inspect the phone's
 * real DOM/state when reproducing a rendering bug on device.
 *
 * Usage:
 *   node tools/phone-eval.mjs <wsUrl> ["expr1" "expr2" ...]
 *   node tools/phone-eval.mjs <wsUrl> --file=expr.js
 *
 * The ws URL comes from http://127.0.0.1:<port>/json/list after
 * `adb forward tcp:<port> localabstract:webview_devtools_remote_<pid>`.
 */
import fs from 'node:fs'

const wsUrl = process.argv[2]
const rawArgs = process.argv.slice(3)
const fileArg = rawArgs.find((value) => value.startsWith('--file='))
const expressions = fileArg === undefined
  ? rawArgs.filter((value) => !value.startsWith('--'))
  : [fs.readFileSync(fileArg.slice('--file='.length), 'utf8')]
if (wsUrl === undefined || expressions.length === 0) {
  console.error('usage: node tools/phone-eval.mjs <wsUrl> "<expr1>" [--file=expr.js]')
  process.exit(2)
}

const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('websocket open timeout')), 10000)
  socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
  socket.addEventListener('error', (event) => { clearTimeout(timer); reject(new Error(`websocket error: ${String(event?.message ?? '')}`)) }, { once: true })
})
let nextId = 1
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id === undefined) return
  const entry = pending.get(message.id)
  if (entry === undefined) return
  pending.delete(message.id)
  if (message.error !== undefined) entry.reject(new Error(message.error.message))
  else entry.resolve(message.result)
})
/**
 * Send one CDP command with a hard timeout.
 * @param {string} method CDP method.
 * @param {object} params command params.
 * @param {number} timeoutMs timeout.
 * @returns {Promise<any>} result.
 */
function send(method, params, timeoutMs = 8000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout ${method}`))
    }, timeoutMs)
  })
}
for (const expression of expressions) {
  try {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: 8000,
    })
    if (result.exceptionDetails !== undefined) {
      console.log('EVAL_ERROR:', String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '').slice(0, 500))
    } else if (result.result?.subtype === 'error') {
      console.log('EVAL_ERROR:', String(result.result.description ?? '').slice(0, 500))
    } else {
      console.log('EVAL:', JSON.stringify(result.result?.value ?? result.result?.unserializableValue ?? null).slice(0, 4000))
    }
  } catch (error) {
    console.log('EVAL_THROW:', String(error))
  }
}
socket.close()
