/**
 * Attach to an Android WebView over CDP and run one diagnostic scenario:
 * enable Network/Runtime/Log, reload the page, capture failed requests and
 * console errors, then evaluate expressions in the page and optionally click
 * one selector and dump the resulting DOM.
 *
 * Usage:
 *   node tools/phone-probe.mjs <wsUrl> [--eval="expr"] [--click="selector"] [--wait=4000] [--reload] [--out=path.png]
 *
 * The phone side is exposed by `adb forward tcp:<port> localabstract:webview_devtools_remote_<pid>`;
 * the ws URL comes from http://127.0.0.1:<port>/json/list. This is the device
 * companion of tools/cdp-probe.mjs (which drives headless desktop Chrome).
 */
import fs from 'node:fs'

const wsUrl = process.argv[2]
if (wsUrl === undefined || wsUrl.startsWith('--')) {
  console.error('usage: node tools/phone-probe.mjs <wsUrl> [--eval=expr] [--click=sel] [--wait=ms] [--reload] [--out=file.png]')
  process.exit(2)
}
const options = { evals: [], click: undefined, wait: 4000, reload: false, out: undefined }
for (const arg of process.argv.slice(3)) {
  const eq = arg.indexOf('=')
  const key = eq === -1 ? arg.replace(/^--/, '') : arg.slice(2, eq)
  const value = eq === -1 ? '' : arg.slice(eq + 1)
  if (key === 'eval') options.evals.push(value)
  else if (key === 'click') options.click = value
  else if (key === 'wait') options.wait = Number(value) || options.wait
  else if (key === 'reload') options.reload = true
  else if (key === 'out') options.out = value
}

const socket = new WebSocket(wsUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve)
  socket.addEventListener('error', reject)
})
let nextId = 1
const pending = new Map()
const failures = []
const consoleErrors = []
const logEntries = []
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
  const { method, params } = message
  if (method === 'Network.loadingFailed') failures.push(params)
  else if (method === 'Network.responseReceived') {
    const status = params?.response?.status
    if (typeof status === 'number' && status >= 400) failures.push({ url: params.response.url, status, errorText: `HTTP ${status}` })
  } else if (method === 'Runtime.consoleAPICalled') {
    const text = (params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
    if (params.type === 'error') consoleErrors.push(text)
    else logEntries.push(`${params.type}: ${text}`)
  } else if (method === 'Runtime.exceptionThrown') {
    consoleErrors.push(params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text ?? 'exception')
  } else if (method === 'Log.entryAdded') {
    const entry = params?.entry ?? {}
    if (entry.level === 'error') consoleErrors.push(`${entry.source} ${entry.text} ${entry.url ?? ''}`)
  }
})
function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout ${method}`))
    }, 20000)
  })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await send('Page.enable')
await send('Runtime.enable')
await send('Network.enable')
await send('Log.enable')
if (options.reload) {
  await send('Page.reload', { ignoreCache: false })
}
await sleep(options.wait)
for (const expression of options.evals) {
  try {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails !== undefined) {
      console.log('EVAL_ERROR:', JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text))
    } else {
      console.log('EVAL:', JSON.stringify(result.result?.value ?? result.result?.unserializableValue ?? null))
    }
  } catch (error) {
    console.log('EVAL_THROW:', String(error))
  }
}
if (options.click !== undefined) {
  const clickExpr = `(() => { const el = document.querySelector(${JSON.stringify(options.click)}); if (el === null) return 'not-found'; el.click(); return 'clicked'; })()`
  const result = await send('Runtime.evaluate', { expression: clickExpr, awaitPromise: true, returnByValue: true })
  console.log('CLICK:', JSON.stringify(result.result?.value ?? null))
  await sleep(1500)
}
if (options.out !== undefined) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(options.out, Buffer.from(shot.data, 'base64'))
  console.log('SCREENSHOT:', options.out)
}
console.log('CONSOLE_ERRORS:', consoleErrors.length)
for (const text of consoleErrors.slice(0, 20)) console.log('  -', text.slice(0, 300))
console.log('NET_FAILURES:', failures.length)
for (const failure of failures.slice(0, 20)) {
  console.log('  -', JSON.stringify({ url: failure.url ?? '', status: failure.status ?? '', error: failure.errorText ?? failure.blockedReason ?? failure.corsErrorStatus ?? '' }))
}
socket.close()
