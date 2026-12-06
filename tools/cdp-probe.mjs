/**
 * Headless Chrome probe: open a URL, wait, then report console errors, the
 * rendered text, and a screenshot. Dependency-free (Node >= 22: global
 * WebSocket/fetch), so the team can verify the mobile UI without a device.
 *
 * Usage:
 *   node tools/cdp-probe.mjs <url> [--out=docs/preview/shot.png] [--wait=3000]
 *                            [--width=390] [--height=880] [--scale=2]
 *                            [--eval="document.querySelectorAll('.session').length"]
 *                            [--click="<css selector>"] [--full-page] [--touch-scroll] [--anchor-test] [--preview-test] [--subagent-test]
 *                            [--context-test] [--composer-test] [--composer-degrade-test]
 *                            [--download-pill-test] [--spinner-test] [--dark]
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
]

/**
 * Parse CLI arguments.
 * @param {string[]} argv process arguments after node/script.
 * @returns {{ url: string, out: string, wait: number, width: number, height: number, scale: number, evalExpr: string | undefined, click: string | undefined, fullPage: boolean, touchScroll: boolean, anchorTest: boolean, previewTest: boolean, subagentTest: boolean, contextTest: boolean, composerTest: boolean, composerDegradeTest: boolean, downloadPillTest: boolean, spinnerTest: boolean, dark: boolean }} options.
 */
function parseArgs(argv) {
  const options = {
    url: argv[0] ?? 'http://127.0.0.1:8788/m/?token=mock-token',
    out: 'docs/preview/probe.png',
    wait: 3000,
    width: 390,
    height: 880,
    scale: 2,
    evalExpr: undefined,
    click: undefined,
    fullPage: false,
    touchScroll: false,
    anchorTest: false,
    previewTest: false,
    subagentTest: false,
    contextTest: false,
    composerTest: false,
    composerDegradeTest: false,
    downloadPillTest: false,
    spinnerTest: false,
    dark: false,
  }
  for (const arg of argv.slice(1)) {
    const [key, ...rest] = arg.split('=')
    const value = rest.join('=')
    if (key === '--out') options.out = value
    else if (key === '--wait') options.wait = Number(value) || options.wait
    else if (key === '--width') options.width = Number(value) || options.width
    else if (key === '--height') options.height = Number(value) || options.height
    else if (key === '--scale') options.scale = Number(value) || options.scale
    else if (key === '--eval') options.evalExpr = value
    else if (key === '--click') options.click = value
    else if (key === '--full-page') options.fullPage = true
    else if (key === '--touch-scroll') options.touchScroll = true
    else if (key === '--anchor-test') options.anchorTest = true
    else if (key === '--preview-test') options.previewTest = true
    else if (key === '--subagent-test') options.subagentTest = true
    else if (key === '--context-test') options.contextTest = true
    else if (key === '--composer-test') options.composerTest = true
    else if (key === '--composer-degrade-test') options.composerDegradeTest = true
    else if (key === '--download-pill-test') options.downloadPillTest = true
    else if (key === '--spinner-test') options.spinnerTest = true
    else if (key === '--dark') options.dark = true
  }
  return options
}

// 静态回归：真机 Android WebView 的 vh/dvh/svh/lvh 会解析成 0，布局尺寸必须走 --app-height。
// 允许 `var(--app-height, 100dvh)` 里的 fallback，其余裸视口单位一律报错。
try {
  const css = fs.readFileSync(path.resolve('plugin/mobile/app.css'), 'utf8')
  const stripped = css.replace(/var\(--app-height,\s*[^)]*\)/g, 'VAR')
  const rawUnits = [...stripped.matchAll(/(\d*\.?\d+)(vh|dvh|svh|lvh)\b/g)].map((match) => match[0])
  console.log('CSS-VIEWPORT-UNITS:', JSON.stringify({ count: rawUnits.length, units: rawUnits.slice(0, 10) }))
  if (rawUnits.length > 0) {
    console.error(`CSS FAILED: app.css 存在裸视口单位 ${rawUnits.join(', ')}（真机会解析成 0，请用 var(--app-height, 100dvh)）`)
    process.exitCode = 1
  }
} catch (error) {
  console.error('CSS FAILED: 读取 plugin/mobile/app.css 失败', String(error?.message ?? error))
  process.exitCode = 1
}

/** 模拟 Android 原生桥：boot 时 window.DshRemote 提供 download，事件走 window.DshRemoteNative.emit。 */
const FAKE_NATIVE_SCRIPT = `(() => {
  if (!window.DshRemote) {
    window.DshRemote = {
      getEnvironment() {
        return JSON.stringify({ app: 'android', platform: 'android', appVersion: '1.0', sdkInt: 34, deviceName: 'Xiaomi 25060RK16C', deviceId: 'fake-device', baseUrl: location.origin, paired: true, dark: true, notifications: false })
      },
      getPairing() {
        return JSON.stringify({ baseUrl: location.origin, token: 'mock-token', deviceId: 'fake-device', deviceName: 'Xiaomi 25060RK16C' })
      },
      isNotificationWatchRunning() { return false },
      hasPdfRenderer() { return true },
      download(requestId, payloadJson) {
        const args = JSON.parse(payloadJson || '{}')
        window.__fakeDownloadCalls = (window.__fakeDownloadCalls || 0) + 1
        const emit = (phase, percent) => {
          try {
            window.DshRemoteNative.emit('download', JSON.stringify({ requestId, ok: true, phase, percent, filename: args.filename }))
          } catch (error) {}
        }
        setTimeout(() => emit('start', 0), 120)
        setTimeout(() => emit('progress', 15), 450)
        setTimeout(() => emit('progress', 45), 950)
        setTimeout(() => emit('done', 100), 1750)
      },
    }
  }
  if (!window.DshRemoteNative) {
    window.DshRemoteNative = {
      emit(type, payloadJson) {
        let payload = {}
        try { payload = JSON.parse(payloadJson || '{}') } catch (error) {}
        window.dispatchEvent(new CustomEvent('dsh-native', { detail: { type, payload } }))
      },
    }
  }
  window.__fakeDownloadCalls = 0
})()`

/**
 * Wait for a condition with timeout.
 * @param {() => boolean} predicate tested synchronously.
 * @param {number} timeoutMs maximum wait.
 * @returns {Promise<void>} resolves when true.
 */
function waitFor(predicate, timeoutMs) {
  const started = Date.now()
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (predicate() || Date.now() - started > timeoutMs) {
        clearInterval(timer)
        resolve()
      }
    }, 100)
  })
}

/**
 * A minimal CDP client over a browser page WebSocket.
 */
class CdpClient {
  /**
   * @param {WebSocket} socket connected WebSocket.
   */
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
    this.pending = new Map()
    /** @type {Array<{ method: string, params: any }>} */
    this.events = []
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id)
        if (entry !== undefined) {
          this.pending.delete(message.id)
          if (message.error !== undefined) entry.reject(new Error(message.error.message))
          else entry.resolve(message.result)
        }
        return
      }
      this.events.push(message)
    })
  }

  /**
   * Send one CDP command.
   * @param {string} method CDP method.
   * @param {Record<string, unknown>} [params] parameters.
   * @returns {Promise<any>} command result.
   */
  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`))
      }, 30000)
    })
  }

  /** Close the socket. @returns {void} */
  close() {
    try {
      this.socket.close()
    } catch {
      // Already closed.
    }
  }
}

const options = parseArgs(process.argv.slice(2))
const chromePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate))
if (chromePath === undefined) {
  console.error('No Chrome/Edge found')
  process.exit(2)
}
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cdp-'))
const chrome = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=0',
  `--user-data-dir=${profileDir}`,
  '--allow-file-access-from-files',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] })

let wsEndpoint = ''
chrome.stderr.on('data', (chunk) => {
  const text = chunk.toString()
  const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/)
  if (match !== null && wsEndpoint === '') wsEndpoint = match[1]
})

const exitHandler = () => {
  try {
    chrome.kill()
  } catch {
    // Already gone.
  }
  try {
    fs.rmSync(profileDir, { recursive: true, force: true })
  } catch {
    // Windows may hold files briefly.
  }
}
process.on('exit', exitHandler)

try {
  await waitFor(() => wsEndpoint !== '', 15000)
  if (wsEndpoint === '') throw new Error('Chrome did not expose DevTools endpoint')
  const port = Number(new URL(wsEndpoint).port)

  const initialUrl = options.downloadPillTest ? 'about:blank' : options.url
  const createResponse = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(initialUrl)}`, { method: 'PUT' })
  const target = await createResponse.json()
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve)
    socket.addEventListener('error', reject)
  })
  const cdp = new CdpClient(socket)
  const errors = []
  cdp.events = []
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Log.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: options.width,
    height: options.height,
    deviceScaleFactor: options.scale,
    mobile: true,
  })
  if (options.dark) {
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  }
  if (options.downloadPillTest) {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_NATIVE_SCRIPT })
    cdp.events.length = 0
  }
  await cdp.send('Page.navigate', { url: options.url })
  await waitFor(() => cdp.events.some((event) => event.method === 'Page.loadEventFired'), 15000)
  await new Promise((resolve) => setTimeout(resolve, options.wait))
  // 布局断言：真机 WebView 曾把 html/body 高度解析成 0（整页被裁剪成黑屏），这里必须非 0。
  const layoutResult = await cdp.send('Runtime.evaluate', {
    expression: `(() => ({
      htmlHeight: getComputedStyle(document.documentElement).height,
      bodyHeight: getComputedStyle(document.body).height,
      appHeight: getComputedStyle(document.documentElement).getPropertyValue('--app-height').trim(),
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      appBox: (() => { const el = document.getElementById('app'); return el ? el.getBoundingClientRect().height : null })()
    }))()`,
    returnByValue: true,
  })
  const layout = layoutResult.result?.value ?? {}
  console.log('LAYOUT:', JSON.stringify(layout))
  if (layout.bodyHeight === '0px' || layout.htmlHeight === '0px' || layout.appBox === 0) {
    console.error('LAYOUT FAILED: html/body/#app 高度为 0（WebView 视口单位 / 百分比高度 bug）')
    process.exitCode = 1
  }
  if (typeof layout.scrollWidth === 'number' && typeof layout.innerWidth === 'number' && layout.scrollWidth > layout.innerWidth + 1) {
    console.error(`LAYOUT FAILED: 出现横向滚动 scrollWidth=${layout.scrollWidth} innerWidth=${layout.innerWidth}`)
    process.exitCode = 1
  }
  // 启动诊断：boot 结束必须置 __dshRemoteReady，原生页面看门狗/现场诊断依赖它。
  const bootResult = await cdp.send('Runtime.evaluate', {
    expression: `(() => ({
      ready: window.__dshRemoteReady === true,
      phase: window.__dshRemoteBoot?.phase ?? null,
      bootEl: document.querySelector('#app .boot') !== null
    }))()`,
    returnByValue: true,
  })
  const bootInfo = bootResult.result?.value ?? {}
  console.log('BOOT:', JSON.stringify(bootInfo))
  if (bootInfo.ready !== true || bootInfo.phase !== 'ready' || bootInfo.bootEl === true) {
    console.error('BOOT FAILED: 页面启动没有完成（window.__dshRemoteReady / __dshRemoteBoot 未置位）')
    process.exitCode = 1
  }
  const capture = async (name) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const outPath = path.join('docs/preview', name)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'))
    console.log('SHOT:', outPath)
  }
  if (options.contextTest) {
    // 上下文圆环 + 面板（PROTOCOL §2.9 / §7.10）。
    const readMeter = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: `(() => ({
          meter: document.querySelector('.ctx-meter') !== null,
          percent: document.querySelector('.ctx-percent')?.textContent?.trim() ?? null,
          slot: document.getElementById('context-meter-slot') !== null,
          sheetOpen: document.querySelector('.ctx-sheet') !== null
        }))()`,
        returnByValue: true,
      })
      return result.result?.value ?? null
    }
    const meter = await readMeter()
    console.log('CONTEXT-METER:', JSON.stringify(meter))
    if (meter === null || meter.meter !== true || /^\d+%$/.test(String(meter.percent)) === false) {
      console.error('CONTEXT FAILED: 顶栏没有上下文圆环或百分比')
      process.exitCode = 1
    }
    await capture('context-meter.png')
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.ctx-meter')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 450))
    const sheetResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const sheet = document.querySelector('.ctx-sheet')
        if (!sheet) return { open: false }
        const track = sheet.querySelector('.ctx-bar')
        const segs = [...sheet.querySelectorAll('.ctx-bar-seg')]
        const trackWidth = track ? track.getBoundingClientRect().width : 0
        const coloredWidth = segs.reduce((sum, node) => sum + node.getBoundingClientRect().width, 0)
        const percentText = sheet.querySelector('.ctx-headline-percent')?.textContent?.trim() ?? ''
        const percentValue = Number(percentText.replace('%', ''))
        return {
          open: true,
          title: sheet.querySelector('.sheet-title')?.textContent?.trim() ?? '',
          headline: sheet.querySelector('.ctx-headline')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
          percentText,
          figures: sheet.querySelector('.ctx-figures')?.textContent?.trim() ?? '',
          capacity: sheet.querySelector('.ctx-capacity')?.textContent?.trim() ?? '',
          segments: segs.length,
          coloredRatio: trackWidth > 0 ? coloredWidth / trackWidth : null,
          expectedWidth: trackWidth > 0 && Number.isFinite(percentValue) ? (trackWidth * percentValue) / 100 : null,
          widthDelta: trackWidth > 0 && Number.isFinite(percentValue) ? Math.abs(coloredWidth - (trackWidth * percentValue) / 100) : null,
          rows: [...sheet.querySelectorAll('.ctx-row')].map((node) => node.textContent?.replace(/\\s+/g, ' ').trim() ?? ''),
          note: sheet.querySelector('.ctx-note')?.textContent?.trim() ?? ''
        }
      })()`,
      returnByValue: true,
    })
    const sheet = sheetResult.result?.value ?? null
    console.log('CONTEXT-SHEET:', JSON.stringify(sheet))
    if (sheet === null || sheet.open !== true) {
      console.error('CONTEXT FAILED: 点圆环没有打开上下文面板')
      process.exitCode = 1
    } else {
      if (sheet.title !== '上下文用量') {
        console.error(`CONTEXT FAILED: 面板标题不对（${String(sheet.title)}）`)
        process.exitCode = 1
      }
      if (String(sheet.headline).includes('%') === false || String(sheet.figures).includes('/') === false) {
        console.error('CONTEXT FAILED: 面板缺少百分比或 ~已用 / 容量')
        process.exitCode = 1
      }
      if (sheet.segments !== 3) {
        console.error(`CONTEXT FAILED: breakdown 分段条应为 3 段，实际 ${sheet.segments}`)
        process.exitCode = 1
      }
      if (String(sheet.capacity).includes('上限') === false) {
        console.error('CONTEXT FAILED: 面板缺少「上限 <容量>」提示')
        process.exitCode = 1
      }
      if (typeof sheet.coloredRatio !== 'number' || Math.abs(sheet.coloredRatio - Number(String(sheet.percentText).replace('%', '')) / 100) > 0.02) {
        console.error(`CONTEXT FAILED: 彩色段总宽应等于 headline 百分比，实际 ${String(sheet.coloredRatio)}（${String(sheet.percentText)}）`)
        process.exitCode = 1
      }
      if (typeof sheet.widthDelta !== 'number' || sheet.widthDelta > 1.5) {
        console.error(`CONTEXT FAILED: 彩色段总宽与 trackWidth*percent/100 误差过大（${String(sheet.widthDelta)}px）`)
        process.exitCode = 1
      }
      if (sheet.rows.length !== 3) {
        console.error(`CONTEXT FAILED: 面板应有 系统提示词/工具/对话 三行，实际 ${sheet.rows.length}`)
        process.exitCode = 1
      }
      if (String(sheet.note).includes('估算') === false) {
        console.error('CONTEXT FAILED: 面板缺少「估算值」说明')
        process.exitCode = 1
      }
    }
    await capture('context-sheet.png')
    // 面板打开期间收到 session 帧（compact 改变 context）应实时刷新。
    const liveBefore = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        percent: document.querySelector('.ctx-headline-percent')?.textContent?.trim() ?? null,
        figures: document.querySelector('.ctx-figures')?.textContent?.trim() ?? null
      }))()`,
      returnByValue: true,
    })
    await cdp.send('Runtime.evaluate', {
      expression: `fetch('/api/v1/sessions/s_1/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer mock-token' },
        body: JSON.stringify({ line: '/compact' })
      }).then((response) => response.status)`,
      returnByValue: true,
      awaitPromise: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 2400))
    const liveAfter = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        open: document.querySelector('.ctx-sheet') !== null,
        percent: document.querySelector('.ctx-headline-percent')?.textContent?.trim() ?? null,
        figures: document.querySelector('.ctx-figures')?.textContent?.trim() ?? null
      }))()`,
      returnByValue: true,
    })
    const live = liveAfter.result?.value ?? null
    console.log('CONTEXT-LIVE:', JSON.stringify({ before: liveBefore.result?.value ?? null, after: live }))
    if (live === null || live.open !== true || live.percent === (liveBefore.result?.value?.percent ?? null)) {
      console.error('CONTEXT FAILED: 面板打开期间收到 session 帧后没有实时更新')
      process.exitCode = 1
    }
    await capture('context-sheet-live.png')
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.ctx-sheet .sheet-cancel')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    // 无 breakdown（s_2，45%）：长条应只有一个强调色段，宽度按容量百分比，而不是占满整条。
    await cdp.send('Runtime.evaluate', { expression: `(location.hash = '#/session/s_2', true)`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 4200))
    const meterNoBreakdown = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        percent: document.querySelector('.ctx-percent')?.textContent?.trim() ?? null,
        meter: document.querySelector('.ctx-meter') !== null
      }))()`,
      returnByValue: true,
    })
    console.log('CONTEXT-METER-NO-BREAKDOWN:', JSON.stringify(meterNoBreakdown.result?.value ?? null))
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.ctx-meter')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 450))
    const noBreakdownSheet = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const sheet = document.querySelector('.ctx-sheet')
        if (!sheet) return { open: false }
        const track = sheet.querySelector('.ctx-bar')
        const segs = [...sheet.querySelectorAll('.ctx-bar-seg')]
        const trackWidth = track ? track.getBoundingClientRect().width : 0
        const coloredWidth = segs.reduce((sum, node) => sum + node.getBoundingClientRect().width, 0)
        return {
          open: true,
          segments: segs.length,
          segmentClasses: segs.map((node) => node.className),
          coloredRatio: trackWidth > 0 ? coloredWidth / trackWidth : null,
          widthDelta: trackWidth > 0 ? Math.abs(coloredWidth - trackWidth * 0.45) : null,
          capacity: sheet.querySelector('.ctx-capacity')?.textContent?.trim() ?? '',
          figures: sheet.querySelector('.ctx-figures')?.textContent?.trim() ?? ''
        }
      })()`,
      returnByValue: true,
    })
    const noBreakdown = noBreakdownSheet.result?.value ?? null
    console.log('CONTEXT-SHEET-NO-BREAKDOWN:', JSON.stringify(noBreakdown))
    if (noBreakdown === null || noBreakdown.open !== true || noBreakdown.segments !== 1) {
      console.error('CONTEXT FAILED: 无 breakdown 时应只有一段按 percent 的强调色段')
      process.exitCode = 1
    } else {
      if (noBreakdown.segmentClasses.some((name) => name.includes('is-accent')) === false) {
        console.error('CONTEXT FAILED: 无 breakdown 的段不是强调色')
        process.exitCode = 1
      }
      if (typeof noBreakdown.coloredRatio !== 'number' || Math.abs(noBreakdown.coloredRatio - 0.45) > 0.02) {
        console.error(`CONTEXT FAILED: 无 breakdown 的长条宽度应约 45%，实际 ${String(noBreakdown.coloredRatio)}`)
        process.exitCode = 1
      }
      if (typeof noBreakdown.widthDelta !== 'number' || noBreakdown.widthDelta > 1.5) {
        console.error(`CONTEXT FAILED: 无 breakdown 的长条宽度误差过大（${String(noBreakdown.widthDelta)}px）`)
        process.exitCode = 1
      }
    }
    await capture('context-sheet-no-breakdown.png')
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.ctx-sheet .sheet-cancel')?.click()`, returnByValue: true })
    await cdp.send('Runtime.evaluate', { expression: `(location.hash = '#/session/s_1', true)`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 2500))
  }
  if (options.composerTest) {
    // 输入区指令/技能入口（PROTOCOL §2.10 / §2.11 / §7.11）。
    const readButton = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const tools = document.querySelector('.composer-tools-btn')
          const attach = document.querySelector('.attach-btn')
          if (!(tools instanceof HTMLElement) || !(attach instanceof HTMLElement)) return { tools: false }
          const toolsRect = tools.getBoundingClientRect()
          const attachRect = attach.getBoundingClientRect()
          return {
            tools: true,
            label: tools.getAttribute('aria-label'),
            aboveAttach: toolsRect.bottom <= attachRect.top + 2,
            meterPercent: document.querySelector('.ctx-percent')?.textContent?.trim() ?? null
          }
        })()`,
        returnByValue: true,
      })
      return result.result?.value ?? null
    }
    const button = await readButton()
    console.log('COMPOSER-BUTTON:', JSON.stringify(button))
    if (button === null || button.tools !== true || button.aboveAttach !== true) {
      console.error('COMPOSER FAILED: 输入区没有「指令与技能」入口或没有位于附件按钮上方')
      process.exitCode = 1
    }
    await capture('composer-button.png')
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.composer-tools-btn')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const pickerResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const panel = document.querySelector('.tools-sheet-panel')
        if (!panel) return { open: false }
        return {
          open: true,
          title: panel.querySelector('.sheet-title')?.textContent?.trim() ?? '',
          loading: panel.querySelectorAll('.tools-skeleton').length,
          sections: [...panel.querySelectorAll('.tools-section')].map((section) => ({
            title: section.querySelector('.tools-section-title')?.textContent?.trim() ?? '',
            names: [...section.querySelectorAll('.tool-row')].map((row) => ({
              name: row.querySelector('.tool-row-name')?.textContent ?? '',
              trailing: row.querySelector('.tool-row-plus')?.textContent?.trim() ?? '',
              isRun: row.querySelector('.tool-row-plus')?.classList.contains('is-run') === true
            }))
          })),
          subtitles: [...panel.querySelectorAll('.tools-subtitle')].map((node) => node.textContent?.trim() ?? '')
        }
      })()`,
      returnByValue: true,
    })
    const picker = pickerResult.result?.value ?? null
    console.log('COMPOSER-PICKER:', JSON.stringify(picker))
    if (picker === null || picker.open !== true) {
      console.error('COMPOSER FAILED: 点入口没有打开指令/技能弹层')
      process.exitCode = 1
    } else {
      if (picker.title !== '指令与技能') {
        console.error(`COMPOSER FAILED: 弹层标题不对（${String(picker.title)}）`)
        process.exitCode = 1
      }
      const titles = picker.sections.map((section) => section.title)
      if (titles.length !== 3 || titles[0] !== '指令' || titles[1] !== '插件' || titles[2] !== '技能') {
        console.error(`COMPOSER FAILED: 分组顺序应为 指令/插件/技能，实际 ${JSON.stringify(titles)}`)
        process.exitCode = 1
      }
      const names = picker.sections.flatMap((section) => section.names.map((row) => row.name))
      for (const expected of ['/compact', '/goal', '/deploy', '/release', '/office-xlsx', '/office-docx']) {
        if (names.includes(expected) === false) {
          console.error(`COMPOSER FAILED: 弹层缺少 ${expected}`)
          process.exitCode = 1
        }
      }
      const rowsByName = new Map(picker.sections.flatMap((section) => section.names).map((row) => [row.name, row]))
      const compactRow = rowsByName.get('/compact')
      const goalRow = rowsByName.get('/goal')
      if (compactRow === undefined || compactRow.trailing !== '▶' || compactRow.isRun !== true) {
        console.error('COMPOSER FAILED: 直接执行的指令行尾应是 ▶（执行），不能是 ＋（插入）')
        process.exitCode = 1
      }
      if (goalRow === undefined || goalRow.trailing !== '＋' || goalRow.isRun !== false) {
        console.error('COMPOSER FAILED: 需要参数的指令行尾应是 ＋（插入）')
        process.exitCode = 1
      }
      const skillRow = rowsByName.get('/office-xlsx')
      if (skillRow === undefined || skillRow.trailing !== '＋') {
        console.error('COMPOSER FAILED: 技能行尾应是 ＋（插入）')
        process.exitCode = 1
      }
      if (picker.subtitles.includes('部署插件') === false || picker.subtitles.includes('发布插件') === false) {
        console.error('COMPOSER FAILED: 插件指令没有按插件显示名分组')
        process.exitCode = 1
      }
      if (picker.loading !== 0) {
        console.error('COMPOSER FAILED: 目录已加载完仍显示加载骨架')
        process.exitCode = 1
      }
    }
    // 真机 WebView 的 vh 会解析成 0：用 --app-height:600px 覆盖后，弹层主体仍必须有高度。
    const appHeightResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const body = document.querySelector('.tools-sheet-panel .sheet-body')
        if (!body) return { ok: false }
        const previous = document.documentElement.style.getPropertyValue('--app-height')
        document.documentElement.style.setProperty('--app-height', '600px')
        const height = Math.round(body.getBoundingClientRect().height)
        const maxHeight = getComputedStyle(body).maxHeight
        if (previous === '') document.documentElement.style.removeProperty('--app-height')
        else document.documentElement.style.setProperty('--app-height', previous)
        return { ok: true, height, maxHeight }
      })()`,
      returnByValue: true,
    })
    const appHeight = appHeightResult.result?.value ?? null
    console.log('COMPOSER-APPHEIGHT:', JSON.stringify(appHeight))
    if (appHeight === null || appHeight.ok !== true || typeof appHeight.height !== 'number' || appHeight.height <= 40) {
      console.error('COMPOSER FAILED: --app-height:600px 时指令/技能弹层主体高度不足（vh=0 真机会空）')
      process.exitCode = 1
    }
    await capture('composer-picker.png')
    // 技能在弹层底部：滚动到底部应可达，点选后插入 `/name `（带尾空格、光标置尾）。
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const body = document.querySelector('.tools-sheet-panel .sheet-body'); if (body) body.scrollTop = body.scrollHeight; return true })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const skillVisible = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const body = document.querySelector('.tools-sheet-panel .sheet-body')
        const row = [...document.querySelectorAll('.tool-row')].find((node) => node.getAttribute('data-name') === 'office-xlsx')
        if (!body || !row) return { ok: false }
        const bodyRect = body.getBoundingClientRect()
        const rowRect = row.getBoundingClientRect()
        return {
          ok: true,
          scrollable: body.scrollHeight > body.clientHeight,
          scrollTop: body.scrollTop,
          visible: rowRect.top >= bodyRect.top - 1 && rowRect.bottom <= bodyRect.bottom + 1
        }
      })()`,
      returnByValue: true,
    })
    const skillInfo = skillVisible.result?.value ?? null
    console.log('COMPOSER-SKILLS:', JSON.stringify(skillInfo))
    await capture('composer-skills.png')
    if (skillInfo === null || skillInfo.ok !== true || skillInfo.visible !== true) {
      console.error('COMPOSER FAILED: 技能区滚不到底或技能行不可见')
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.tool-row')].find((row) => row.getAttribute('data-name') === 'office-xlsx')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const skillInsert = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const input = document.getElementById('composer-input')
        return { sheetOpen: document.querySelector('.tools-sheet-panel') !== null, value: input?.value ?? null, caret: input?.selectionStart ?? null, length: input?.value.length ?? null }
      })()`,
      returnByValue: true,
    })
    const skillInserted = skillInsert.result?.value ?? null
    console.log('COMPOSER-SKILL-INSERT:', JSON.stringify(skillInserted))
    if (skillInserted === null || skillInserted.sheetOpen !== false || skillInserted.value !== '/office-xlsx ' || skillInserted.caret !== skillInserted.length) {
      console.error('COMPOSER FAILED: 点技能没有把 `/name ` 插入输入框（尾空格/光标置尾）')
      process.exitCode = 1
    }
    await capture('composer-skills-inserted.png')
    await cdp.send('Runtime.evaluate', { expression: `(() => { const input = document.getElementById('composer-input'); if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })) } return true })()`, returnByValue: true })
    // needsInput 指令：重新打开弹层，插入输入框、保留草稿、光标置尾。
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.composer-tools-btn')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 700))
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#composer-input') && (document.getElementById('composer-input').value = '已有草稿', true)`, returnByValue: true })
    await cdp.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.tool-row')].find((row) => row.getAttribute('data-name') === 'goal')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const afterInput = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const input = document.getElementById('composer-input')
        return {
          sheetOpen: document.querySelector('.tools-sheet-panel') !== null,
          value: input?.value ?? null,
          caret: input?.selectionStart ?? null,
          length: input?.value.length ?? null
        }
      })()`,
      returnByValue: true,
    })
    const inserted = afterInput.result?.value ?? null
    console.log('COMPOSER-INSERT:', JSON.stringify(inserted))
    if (inserted === null || inserted.sheetOpen !== false || String(inserted.value).includes('/goal ') === false || String(inserted.value).startsWith('已有草稿') === false) {
      console.error('COMPOSER FAILED: needsInput 指令没有正确插入输入框（或没保留草稿/关闭弹层）')
      process.exitCode = 1
    }
    if (inserted !== null && inserted.caret !== inserted.length) {
      console.error('COMPOSER FAILED: 插入后光标没有在末尾')
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', { expression: `(() => { const input = document.getElementById('composer-input'); if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur() } return true })()`, returnByValue: true })
    // 无参数指令：直接执行，靠 notice 反馈；context 圆环应随 session 帧更新。
    const meterBefore = await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('.ctx-percent')?.textContent?.trim() ?? null`,
      returnByValue: true,
    })
    const percentBefore = meterBefore.result?.value ?? null
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.composer-tools-btn')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await cdp.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.tool-row')].find((row) => row.getAttribute('data-name') === 'compact')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const toast = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const node = document.querySelector('.toast')
        if (!node) return { text: '', found: false }
        const rect = node.getBoundingClientRect()
        return {
          found: true,
          text: (document.getElementById('toast-root')?.textContent ?? '').trim(),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          whiteSpace: getComputedStyle(node).whiteSpace
        }
      })()`,
      returnByValue: true,
    })
    const toastInfo = toast.result?.value ?? null
    console.log('COMPOSER-TOAST:', JSON.stringify(toastInfo))
    await capture('composer-command.png')
    if (toastInfo === null || toastInfo.found !== true || String(toastInfo.text).includes('已提交') === false) {
      console.error('COMPOSER FAILED: 执行指令后没有出现「已提交」toast')
      process.exitCode = 1
    } else if (toastInfo.height > 40 || toastInfo.width < 60) {
      console.error(`COMPOSER FAILED: 短 toast 被压成窄条（width=${toastInfo.width} height=${toastInfo.height}）`)
      process.exitCode = 1
    }
    await new Promise((resolve) => setTimeout(resolve, 2400))
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const scroll = document.getElementById('doc-scroll'); if (scroll) scroll.scrollTop = scroll.scrollHeight; return true })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const afterCommand = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const summaries = [...document.querySelectorAll('#messages .sys-msg .sys-summary')].map((node) => node.textContent?.trim() ?? '')
        return {
          transcript: document.getElementById('messages')?.textContent ?? '',
          summaries,
          noticeDone: summaries.some((text) => text.includes('/compact 已完成')),
          percent: document.querySelector('.ctx-percent')?.textContent?.trim() ?? null
        }
      })()`,
      returnByValue: true,
    })
    const commandResult = afterCommand.result?.value ?? null
    console.log('COMPOSER-COMMAND:', JSON.stringify({ toast: toastInfo?.text ?? '', percentBefore, result: commandResult }))
    if (commandResult === null || commandResult.noticeDone !== true) {
      console.error('COMPOSER FAILED: 转录里没有出现「/compact 已完成」系统 notice')
      process.exitCode = 1
    }
    if (commandResult !== null && percentBefore !== null && commandResult.percent === percentBefore) {
      console.error('COMPOSER FAILED: 指令执行后上下文圆环没有随 session 帧更新')
      process.exitCode = 1
    }
    await capture('composer-command-notice.png')
  }
  if (options.composerDegradeTest) {
    // 降级：features.composer=false 时不渲染/隐藏入口；GET /composer 失败时静默隐藏入口。
    const origin = new URL(options.url).origin
    const setMockFeatures = async (patch) => {
      await fetch(`${origin}/api/v1/mock/features`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
    }
    await setMockFeatures({ composer: false })
    const featureOffUrl = new URL(options.url)
    featureOffUrl.hash = '#/session/s_1'
    await cdp.send('Page.navigate', { url: featureOffUrl.toString() })
    await new Promise((resolve) => setTimeout(resolve, 5200))
    const featureOff = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const button = document.querySelector('.composer-tools-btn')
        return {
          toolsPresent: button !== null,
          toolsHidden: button === null || button.hidden === true,
          sheet: document.querySelector('.tools-sheet-panel') !== null,
          attach: document.querySelector('.attach-btn') !== null,
          composer: document.getElementById('composer') !== null
        }
      })()`,
      returnByValue: true,
    })
    const featureOffInfo = featureOff.result?.value ?? null
    console.log('COMPOSER-DEGRADE-FEATURE-OFF:', JSON.stringify(featureOffInfo))
    if (featureOffInfo === null || featureOffInfo.toolsHidden !== true || featureOffInfo.sheet !== false || featureOffInfo.attach !== true) {
      console.error('COMPOSER FAILED: features.composer=false 时入口没有隐藏（或损坏了附件按钮）')
      process.exitCode = 1
    }
    await capture('composer-degrade-feature-off.png')
    await setMockFeatures({ composer: true })
    const failUrl = new URL(options.url)
    failUrl.hash = '#/session/s_6'
    await cdp.send('Page.navigate', { url: failUrl.toString() })
    await new Promise((resolve) => setTimeout(resolve, 5200))
    const failButton = await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('.composer-tools-btn') !== null`,
      returnByValue: true,
    })
    if (failButton.result?.value !== true) {
      console.error('COMPOSER FAILED: GET /composer 失败用例页面没有入口按钮（无法验证失败后隐藏）')
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.composer-tools-btn')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 1800))
    const afterFail = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const button = document.querySelector('.composer-tools-btn')
        return {
          tools: button !== null,
          hidden: button?.hidden === true || button === null,
          sheet: document.querySelector('.tools-sheet-panel') !== null,
          toast: (document.getElementById('toast-root')?.textContent ?? '').trim()
        }
      })()`,
      returnByValue: true,
    })
    const failInfo = afterFail.result?.value ?? null
    console.log('COMPOSER-DEGRADE-FETCH-FAIL:', JSON.stringify(failInfo))
    if (failInfo === null || failInfo.hidden !== true || failInfo.sheet !== false) {
      console.error('COMPOSER FAILED: GET /composer 失败后入口没有静默隐藏/弹层没有关闭')
      process.exitCode = 1
    }
    await capture('composer-degrade-fetch-fail.png')
  }
  if (options.spinnerTest) {
    // 运行中指示器：turn started 立即出现 spinner；turn ended 消失；思考默认收起。
    const triggerResult = await cdp.send('Runtime.evaluate', {
      expression: `fetch('/api/v1/mock/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer mock-token' },
        body: JSON.stringify({ sessionId: 's_3' })
      }).then((response) => response.status)`,
      returnByValue: true,
      awaitPromise: true,
    })
    const triggerStatus = triggerResult.result?.value ?? null
    if (triggerStatus !== 202) {
      console.error(`SPINNER FAILED: mock 直接流式回合启动失败（status=${String(triggerStatus)}）`)
      process.exitCode = 1
    } else {
      await new Promise((resolve) => setTimeout(resolve, 800))
      const runningState = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const indicator = document.getElementById('running-indicator')
          const spinner = document.querySelector('.running-indicator .running-spinner')
          return {
            indicator: indicator !== null,
            label: indicator?.querySelector('.running-label')?.textContent?.trim() ?? '',
            spinner: spinner !== null,
            legacyMeta: document.querySelectorAll('.msg-meta.is-streaming').length,
            reasoningCount: document.querySelectorAll('details.reasoning').length,
            reasoningOpen: document.querySelectorAll('details.reasoning[open]').length,
            stopVisible: document.getElementById('stop-btn')?.hidden === false
          }
        })()`,
        returnByValue: true,
      })
      const running = runningState.result?.value ?? null
      console.log('SPINNER-RUNNING:', JSON.stringify(running))
      if (running === null || running.indicator !== true || running.spinner !== true || String(running.label).includes('正在处理') === false) {
        console.error('SPINNER FAILED: 回合运行中，最新消息位置没有 spinner + 正在处理…')
        process.exitCode = 1
      }
      if (running !== null && running.legacyMeta !== 0) {
        console.error(`SPINNER FAILED: 仍然存在旧的「生成中」小字（${running.legacyMeta} 处）`)
        process.exitCode = 1
      }
      await capture('running-spinner.png')
      await cdp.send('Runtime.evaluate', { expression: `document.getElementById('stop-btn')?.click()`, returnByValue: true })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const idleState = await cdp.send('Runtime.evaluate', {
        expression: `(() => ({
          indicator: document.getElementById('running-indicator') !== null,
          status: document.getElementById('session-sub')?.textContent?.trim() ?? '',
          stopVisible: document.getElementById('stop-btn')?.hidden === false
        }))()`,
        returnByValue: true,
      })
      const idle = idleState.result?.value ?? null
      console.log('SPINNER-IDLE:', JSON.stringify(idle))
      if (idle === null || idle.indicator !== false) {
        console.error('SPINNER FAILED: turn 结束后运行指示器没有消失')
        process.exitCode = 1
      }
      await capture('running-idle.png')
      // 历史里的 reasoning 默认收起且不显示内容。
      await cdp.send('Runtime.evaluate', { expression: `(location.hash = '#/session/s_1', true)`, returnByValue: true })
      await new Promise((resolve) => setTimeout(resolve, 3200))
      const reasoningState = await cdp.send('Runtime.evaluate', {
        expression: `(() => ({
          count: document.querySelectorAll('details.reasoning').length,
          open: document.querySelectorAll('details.reasoning[open]').length,
          summary: document.querySelector('details.reasoning summary')?.textContent?.trim() ?? ''
        }))()`,
        returnByValue: true,
      })
      const reasoning = reasoningState.result?.value ?? null
      console.log('REASONING-COLLAPSED:', JSON.stringify(reasoning))
      if (reasoning === null || reasoning.count < 1 || reasoning.open !== 0) {
        console.error('SPINNER FAILED: 思考块没有默认收起')
        process.exitCode = 1
      }
      await capture('reasoning-collapsed.png')
    }
  }
  if (options.downloadPillTest) {
    // 下载提示浮标：模拟原生桥 emit start/progress/done，断言开始 → 下载中 45% → 已下载。
    const readPill = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const root = document.getElementById('download-pill-root')
          if (!root || root.hidden) return { visible: false }
          const pill = root.querySelector('.download-pill')
          return {
            visible: true,
            status: (pill?.className ?? '').replace('download-pill', '').trim(),
            text: pill?.querySelector('.download-pill-text')?.textContent?.trim() ?? '',
            percent: pill?.querySelector('.download-pill-percent')?.textContent?.trim() ?? '',
            note: pill?.querySelector('.download-pill-note')?.textContent?.trim() ?? '',
            count: pill?.querySelector('.download-pill-count')?.textContent?.trim() ?? '',
            barWidth: pill?.querySelector('.download-pill-bar i')?.getBoundingClientRect().width ?? 0
          }
        })()`,
        returnByValue: true,
      })
      return result.result?.value ?? null
    }
    // 打开 mock 会话里的文件预览，点预览页下载图标（preview.js 路径）。
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.file-card')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 2200))
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-preview-action="download"]')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 260))
    const pillStart = await readPill()
    console.log('DOWNLOAD-PILL-START:', JSON.stringify(pillStart))
    await capture('download-pill-start.png')
    if (pillStart === null || pillStart.visible !== true || (String(pillStart.text).includes('开始下载') === false && String(pillStart.text).includes('下载中') === false)) {
      console.error('DOWNLOAD FAILED: 点击下载后没有出现「开始下载/下载中」浮标')
      process.exitCode = 1
    }
    await new Promise((resolve) => setTimeout(resolve, 900))
    const pillProgress = await readPill()
    console.log('DOWNLOAD-PILL-PROGRESS:', JSON.stringify(pillProgress))
    await capture('download-pill-progress.png')
    if (pillProgress === null || pillProgress.visible !== true || String(pillProgress.text).includes('下载中') === false || String(pillProgress.percent).includes('%') === false) {
      console.error('DOWNLOAD FAILED: 下载进度阶段没有显示「下载中 …%」')
      process.exitCode = 1
    }
    await new Promise((resolve) => setTimeout(resolve, 2200))
    const pillDone = await readPill()
    console.log('DOWNLOAD-PILL-DONE:', JSON.stringify(pillDone))
    await capture('download-pill-done.png')
    if (pillDone === null || pillDone.visible !== true || String(pillDone.text).includes('已下载') === false || String(pillDone.note).includes('下载') === false) {
      console.error('DOWNLOAD FAILED: 下载完成后没有显示「已下载…已保存到手机下载目录」')
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-preview-action="close"]')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 700))
    // 浏览器降级：移除原生 download 后走 <a download>，浮标提示浏览器下载。
    await cdp.send('Runtime.evaluate', { expression: `(window.DshRemote && (delete window.DshRemote.download), true)`, returnByValue: true })
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.file-card')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 2000))
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-preview-action="download"]')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 500))
    const pillBrowser = await readPill()
    console.log('DOWNLOAD-PILL-BROWSER:', JSON.stringify(pillBrowser))
    await capture('download-pill-browser.png')
    if (pillBrowser === null || pillBrowser.visible !== true || String(pillBrowser.text).includes('浏览器已开始下载') === false) {
      console.error('DOWNLOAD FAILED: 浏览器降级没有提示「浏览器已开始下载」')
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-preview-action="close"]')?.click()`, returnByValue: true })
    await new Promise((resolve) => setTimeout(resolve, 500))
    // app.js onDownload 路径（图片大图「保存」）也使用同一浮标。
    const lightboxOpen = await cdp.send('Runtime.evaluate', {
      expression: `(() => { const image = document.querySelector('[data-action="open-image"]'); if (!image) return false; image.click(); return true })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 700))
    if (lightboxOpen.result?.value === true) {
      await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-lightbox-action="save"]')?.click()`, returnByValue: true })
      await new Promise((resolve) => setTimeout(resolve, 500))
      const pillLightbox = await readPill()
      console.log('DOWNLOAD-PILL-LIGHTBOX:', JSON.stringify(pillLightbox))
      await capture('download-pill-lightbox.png')
      if (pillLightbox === null || pillLightbox.visible !== true || String(pillLightbox.text).includes('下载') === false) {
        console.error('DOWNLOAD FAILED: 大图「保存」没有使用下载浮标')
        process.exitCode = 1
      }
      // 并发：再点一次保存，浮标应显示「N 个下载」。
      await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-lightbox-action="save"]')?.click()`, returnByValue: true })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const pillConcurrent = await readPill()
      console.log('DOWNLOAD-PILL-CONCURRENT:', JSON.stringify(pillConcurrent))
      if (pillConcurrent === null || pillConcurrent.visible !== true || String(pillConcurrent.count).includes('个下载') === false) {
        console.error('DOWNLOAD FAILED: 并发下载时浮标没有显示「N 个下载」')
        process.exitCode = 1
      }
    } else {
      console.error('DOWNLOAD FAILED: mock 页面没有可点开的图片（无法验证大图保存路径）')
      process.exitCode = 1
    }
  }
  if (options.anchorTest) {
    // 链接回归：同源文件链接必须 preventDefault 后打开应用内预览（[data-preview]），
    // 打开预览时不能下载；只有点预览页右上角下载图标才允许下载 1 次。
    // 外链必须 preventDefault 后交给系统浏览器；DOM 里不允许出现 target="_blank"。
    const readNav = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: `({
          href: location.href,
          hash: location.hash,
          navCount: performance.getEntriesByType('navigation').length,
          route: window.__dshUiState ? window.__dshUiState().route : null
        })`,
        returnByValue: true,
      })
      return result.result?.value ?? null
    }
    const readPreview = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const panel = document.querySelector('[data-preview]')
          if (!panel) return { open: false }
          const title = panel.querySelector('[data-preview-title]')
          return {
            open: true,
            title: (title?.textContent ?? '').trim(),
            markdown: panel.querySelectorAll('.preview-md').length,
            code: panel.querySelectorAll('.preview-code-block').length,
            image: panel.querySelectorAll('.preview-image').length,
            pdf: panel.querySelectorAll('.preview-pdf-page').length,
            info: panel.querySelectorAll('.preview-info').length,
            error: panel.querySelectorAll('.preview-error').length
          }
        })()`,
        returnByValue: true,
      })
      return result.result?.value ?? null
    }
    const readDownloads = async () => {
      const result = await cdp.send('Runtime.evaluate', {
        expression: '({ list: window.__probeDownloads ?? [], count: (window.__probeDownloads ?? []).length })',
        returnByValue: true,
      })
      return result.result?.value ?? { list: [], count: 0 }
    }
    const before = await readNav()
    const targetBlankResult = await cdp.send('Runtime.evaluate', {
      expression: 'document.querySelectorAll(\'a[target="_blank"]\').length',
      returnByValue: true,
    })
    const targetBlankCount = targetBlankResult.result?.value ?? 0
    console.log('ANCHOR-TARGET-BLANK:', targetBlankCount)
    if (targetBlankCount > 0) {
      console.error(`ANCHOR FAILED: 还有 ${targetBlankCount} 个 target="_blank" 链接（WebView 会整页导航）`)
      process.exitCode = 1
    }
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        window.__probeDownloads = []
        const proto = HTMLAnchorElement.prototype
        if (!proto.__probePatched) {
          proto.__probePatched = true
          const original = proto.click
          proto.__probeOriginalClick = original
          proto.click = function () {
            try { window.__probeDownloads.push({ href: this.href, download: this.download }) } catch {}
            return original.call(this)
          }
        }
        return true
      })()`,
      returnByValue: true,
    })
    const clickResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const host = document.getElementById('messages') ?? document.body
        const anchor = document.createElement('a')
        anchor.id = 'probe-file-anchor'
        anchor.href = '/m/docs/VERIFICATION.md'
        anchor.textContent = 'docs/VERIFICATION.md'
        host.appendChild(anchor)
        const event = new MouseEvent('click', { cancelable: true, bubbles: true })
        anchor.dispatchEvent(event)
        return { defaultPrevented: event.defaultPrevented, href: anchor.href }
      })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 2200))
    const after = await readNav()
    const click = clickResult.result?.value ?? null
    const preview = await readPreview()
    const downloadsOpened = await readDownloads()
    console.log('ANCHOR-FILE:', JSON.stringify({ before, click, after, preview, downloads: downloadsOpened.count }))
    if (before === null || after === null || click === null) {
      console.error('ANCHOR FAILED: 无法读取导航状态')
      process.exitCode = 1
    } else {
      if (click.defaultPrevented !== true) {
        console.error('ANCHOR FAILED: 同源文件链接没有被 preventDefault（会整页导航）')
        process.exitCode = 1
      }
      if (after.href !== before.href || after.hash !== before.hash) {
        console.error(`ANCHOR FAILED: 点击文件链接后页面地址变了 (${before.href} -> ${after.href})`)
        process.exitCode = 1
      }
      if (after.navCount !== before.navCount) {
        console.error('ANCHOR FAILED: 点击文件链接后发生了整页导航')
        process.exitCode = 1
      }
      if (before.route !== null && after.route !== before.route) {
        console.error(`ANCHOR FAILED: 路由从 ${String(before.route)} 变成了 ${String(after.route)}`)
        process.exitCode = 1
      }
      if (preview === null || preview.open !== true) {
        console.error('ANCHOR FAILED: 点击文件链接后没有打开应用内预览页（[data-preview]）')
        process.exitCode = 1
      }
      if (downloadsOpened.count !== 0) {
        console.error(`ANCHOR FAILED: 打开预览时自动触发了 ${downloadsOpened.count} 次下载（应只在点下载图标时下载）`)
        process.exitCode = 1
      }
    }
    if (preview !== null && preview.open === true) {
      await cdp.send('Runtime.evaluate', {
        expression: 'document.querySelector(\'[data-preview-action="download"]\')?.click()',
        returnByValue: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const downloadsAfter = await readDownloads()
      console.log('ANCHOR-DOWNLOAD:', JSON.stringify({ count: downloadsAfter.count, first: downloadsAfter.list[0] ?? null }))
      if (downloadsAfter.count !== 1) {
        console.error(`ANCHOR FAILED: 点预览页下载图标后应下载 1 次，实际 ${downloadsAfter.count} 次`)
        process.exitCode = 1
      }
      await cdp.send('Runtime.evaluate', {
        expression: 'document.querySelector(\'[data-preview-action="close"]\')?.click()',
        returnByValue: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const afterClose = await readNav()
      const previewGone = await readPreview()
      if (previewGone !== null && previewGone.open === true) {
        console.error('ANCHOR FAILED: 预览页返回按钮没有关闭预览')
        process.exitCode = 1
      }
      if (before !== null && afterClose !== null && afterClose.href !== before.href) {
        console.error('ANCHOR FAILED: 关闭预览后地址变了（应保留原会话路由）')
        process.exitCode = 1
      }
    }
    const externalResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const opened = []
        const original = window.open
        window.open = (url) => { opened.push(String(url)); return null }
        const anchor = document.createElement('a')
        anchor.href = 'https://example.com/'
        anchor.textContent = 'external'
        document.body.appendChild(anchor)
        const event = new MouseEvent('click', { cancelable: true, bubbles: true })
        anchor.dispatchEvent(event)
        window.open = original
        return { defaultPrevented: event.defaultPrevented, opened }
      })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const external = externalResult.result?.value ?? null
    const afterExternal = await readNav()
    console.log('ANCHOR-EXTERNAL:', JSON.stringify({ external, afterExternal }))
    if (external === null || external.defaultPrevented !== true) {
      console.error('ANCHOR FAILED: 外链没有被 preventDefault（WebView 会整页导航）')
      process.exitCode = 1
    }
    if (external !== null && Array.isArray(external.opened) && external.opened.length === 0) {
      console.error('ANCHOR FAILED: 外链没有交给系统浏览器（bridge.openUrl 未被调用）')
      process.exitCode = 1
    }
    if (before !== null && afterExternal !== null && afterExternal.href !== before.href) {
      console.error('ANCHOR FAILED: 点击外链后本页地址被导航')
      process.exitCode = 1
    }
  }
  if (options.previewTest) {
    // 附件文件卡回归：点击卡片打开预览（不下载），点下载图标才下载 1 次。
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        window.__probeDownloads = []
        const proto = HTMLAnchorElement.prototype
        if (!proto.__probePatched) {
          proto.__probePatched = true
          const original = proto.click
          proto.__probeOriginalClick = original
          proto.click = function () {
            try { window.__probeDownloads.push({ href: this.href, download: this.download }) } catch {}
            return original.call(this)
          }
        }
        return true
      })()`,
      returnByValue: true,
    })
    const cardResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const card = document.querySelector('.file-card')
        if (!card) return { found: false }
        card.click()
        return { found: true, name: card.getAttribute('data-name') ?? '' }
      })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 2200))
    const previewResult = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const panel = document.querySelector('[data-preview]')
        if (!panel) return { open: false, downloads: (window.__probeDownloads ?? []).length }
        return {
          open: true,
          title: (panel.querySelector('[data-preview-title]')?.textContent ?? '').trim(),
          downloads: (window.__probeDownloads ?? []).length
        }
      })()`,
      returnByValue: true,
    })
    const card = cardResult.result?.value ?? { found: false }
    const preview = previewResult.result?.value ?? { open: false }
    console.log('PREVIEW-FILE-CARD:', JSON.stringify({ card, preview }))
    if (card.found !== true) {
      console.error('PREVIEW FAILED: 页面上没有 .file-card（无法验证附件文件卡预览）')
      process.exitCode = 1
    } else if (preview.open !== true) {
      console.error('PREVIEW FAILED: 点击文件卡后没有打开应用内预览页')
      process.exitCode = 1
    } else {
      if (preview.downloads !== 0) {
        console.error(`PREVIEW FAILED: 打开预览时自动触发了 ${preview.downloads} 次下载`)
        process.exitCode = 1
      }
      await cdp.send('Runtime.evaluate', {
        expression: 'document.querySelector(\'[data-preview-action="download"]\')?.click()',
        returnByValue: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const afterDownload = await cdp.send('Runtime.evaluate', {
        expression: '({ count: (window.__probeDownloads ?? []).length, first: (window.__probeDownloads ?? [])[0] ?? null })',
        returnByValue: true,
      })
      const downloads = afterDownload.result?.value ?? { count: 0 }
      console.log('PREVIEW-FILE-CARD-DOWNLOAD:', JSON.stringify(downloads))
      if (downloads.count !== 1) {
        console.error(`PREVIEW FAILED: 点预览页下载图标后应下载 1 次，实际 ${downloads.count} 次`)
        process.exitCode = 1
      }
      await cdp.send('Runtime.evaluate', {
        expression: 'document.querySelector(\'[data-preview-action="close"]\')?.click()',
        returnByValue: true,
      })
    }
  }
  if (options.subagentTest) {
    // 子代理（subagent）会话回归：列表显示「子代理」标记；打开后只读（无 composer、无写操作入口）；
    // 普通会话不受影响。
    const evalValue = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
      return result.result?.value ?? null
    }
    const listInfo = await evalValue(`(() => {
      const subGroups = [...document.querySelectorAll('.sub-group')].map((node) => ({
        ws: node.getAttribute('data-sub-workspace') ?? '',
        open: node.open === true,
        title: node.querySelector('.sub-group-title')?.textContent ?? '',
        renderedRows: node.querySelectorAll('.session-row').length
      }))
      const headings = [...document.querySelectorAll('.ws-title')].map((node) => node.textContent ?? '')
      const designRow = document.querySelector('.session-row[data-id="s_thome_design"]')
      return {
        renderedSubRows: document.querySelectorAll('.session-row[data-subagent="1"]').length,
        subGroups,
        openGroups: subGroups.filter((group) => group.open).length,
        ws1Group: subGroups.find((group) => group.ws === 'ws_1') ?? null,
        thomeHeading: headings.find((text) => text.includes('Thomemoria')) ?? null,
        thomeGroup: subGroups.some((group) => group.ws === 'ws_thome'),
        thomeSubTitle: subGroups.find((group) => group.ws === 'ws_thome')?.title ?? null,
        designFlat: designRow !== null && designRow.closest('.sub-group') === null,
        designHasBadge: designRow !== null && designRow.querySelector('.row-sub') !== null,
        mathHeadingShown: headings.some((text) => text.includes('数学一轮复习')),
        mathGroupShown: subGroups.some((group) => group.ws.includes('math')),
        mathRowShown: document.querySelector('.session-row[data-id="s_sub_math_1"]') !== null,
        mixNormal: document.querySelector('.session-row[data-id="s_mix_1"]') !== null,
        mixGroup: subGroups.some((group) => group.ws.includes('mixed')),
        composerOnList: document.getElementById('composer') !== null,
        storedOpen: (() => { try { return JSON.parse(localStorage.getItem('dsh.subagentOpen') ?? '[]') } catch { return null } })()
      }
    })()`)
    console.log('SUBAGENT-LIST:', JSON.stringify(listInfo))
    if (listInfo === null) {
      console.error('SUBAGENT FAILED: 无法读取会话列表状态')
      process.exitCode = 1
    } else {
      if (listInfo.subGroups.length < 3) {
        console.error(`SUBAGENT FAILED: 「子代理 N」折叠行数量不足（${listInfo.subGroups.length}，期望 ≥3）`)
        process.exitCode = 1
      }
      if (listInfo.openGroups !== 0 || listInfo.renderedSubRows !== 0) {
        console.error('SUBAGENT FAILED: 子代理会话默认没有收起（或收起时仍渲染了行）')
        process.exitCode = 1
      }
      if (listInfo.ws1Group === null || String(listInfo.ws1Group.title).includes('子代理') === false) {
        console.error('SUBAGENT FAILED: 工作区末尾没有「子代理 N」折叠行')
        process.exitCode = 1
      }
      if (String(listInfo.thomeHeading ?? '').includes('Thomemoria') === false || listInfo.thomeGroup !== true) {
        console.error('SUBAGENT FAILED: 只有子代理的真实工作区（Thomemoria）没有显示')
        process.exitCode = 1
      }
      if (String(listInfo.thomeSubTitle ?? '').includes('子代理 1') === false) {
        console.error(`SUBAGENT FAILED: Thomemoria 的折叠组标题不对（${String(listInfo.thomeSubTitle)}）`)
        process.exitCode = 1
      }
      if (listInfo.designFlat !== true || listInfo.designHasBadge !== false) {
        console.error('SUBAGENT FAILED: 只有 parentSessionId 的「设计agent」被错误收进子代理组（应平铺、无子代理徽标）')
        process.exitCode = 1
      }
      if (listInfo.mathHeadingShown !== false || listInfo.mathGroupShown !== false || listInfo.mathRowShown !== false) {
        console.error('SUBAGENT FAILED: 只有子代理的 dir: 兜底工作区没有被隐藏')
        process.exitCode = 1
      }
      if (listInfo.mixNormal !== true || listInfo.mixGroup !== true) {
        console.error('SUBAGENT FAILED: 含普通会话的 dir: 兜底工作区被误伤')
        process.exitCode = 1
      }
      if (listInfo.composerOnList !== false) {
        console.error('SUBAGENT FAILED: 列表页出现了 composer')
        process.exitCode = 1
      }
    }
    await evalValue(`(() => { document.querySelector('.session-row[data-id="s_thome_design"]')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const designInfo = await evalValue(`(() => ({
      hash: location.hash,
      title: document.getElementById('session-title')?.textContent ?? null,
      sub: document.getElementById('session-sub')?.textContent ?? null,
      composer: document.getElementById('composer') !== null,
      composerInput: document.getElementById('composer-input') !== null,
      readonlyNote: document.getElementById('readonly-note') !== null
    }))()`)
    console.log('SUBAGENT-PARENT-ONLY-SESSION:', JSON.stringify(designInfo))
    if (designInfo === null) {
      console.error('SUBAGENT FAILED: 无法读取「设计agent」会话页')
      process.exitCode = 1
    } else {
      if (String(designInfo.hash).includes('s_thome_design') === false) {
        console.error(`SUBAGENT FAILED: 打开「设计agent」后路由不对（${designInfo.hash}）`)
        process.exitCode = 1
      }
      if (designInfo.title !== '设计agent') {
        console.error(`SUBAGENT FAILED: 「设计agent」标题异常（${String(designInfo.title)}）`)
        process.exitCode = 1
      }
      if (String(designInfo.sub ?? '').includes('子代理')) {
        console.error('SUBAGENT FAILED: 只有 parentSessionId 的普通会话头部仍显示「子代理」')
        process.exitCode = 1
      }
      if (designInfo.composer !== true || designInfo.composerInput !== true || designInfo.readonlyNote !== false) {
        console.error('SUBAGENT FAILED: 只有 parentSessionId 的普通会话被当成只读（应显示 composer 且可输入）')
        process.exitCode = 1
      }
    }
    await evalValue(`(location.hash = '#/', true)`)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    await evalValue(`(() => { document.querySelector('.sub-group[data-sub-workspace="ws_1"] > summary')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const expanded = await evalValue(`(() => {
      const group = document.querySelector('.sub-group[data-sub-workspace="ws_1"]')
      const row = document.querySelector('.session-row[data-id="s_sub_1"]')
      return {
        open: group?.open === true,
        rowVisible: row !== null && row.getClientRects().length > 0,
        rowTitle: row?.querySelector('.row-title')?.textContent ?? null,
        rowBadge: row?.querySelector('.row-sub')?.textContent ?? null,
        stored: (() => { try { return JSON.parse(localStorage.getItem('dsh.subagentOpen') ?? '[]') } catch { return null } })()
      }
    })()`)
    console.log('SUBAGENT-EXPAND:', JSON.stringify(expanded))
    if (expanded === null || expanded.open !== true || expanded.rowVisible !== true) {
      console.error('SUBAGENT FAILED: 点开「子代理 N」后没有显示子代理行')
      process.exitCode = 1
    }
    if (expanded !== null && (expanded.rowBadge !== '子代理' || String(expanded.rowTitle).includes('设计agent') === false)) {
      console.error('SUBAGENT FAILED: 展开后的子代理行缺少「子代理」标记或标题异常')
      process.exitCode = 1
    }
    if (expanded !== null && Array.isArray(expanded.stored) && expanded.stored.includes('ws_1') === false) {
      console.error('SUBAGENT FAILED: 子代理折叠组的展开状态没有写入 localStorage')
      process.exitCode = 1
    }
    await evalValue(`(() => { document.querySelector('.sub-group[data-sub-workspace="ws_2"] > summary')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const fallbackInfo = await evalValue(`(() => ({
      sub2Visible: (document.querySelector('.session-row[data-id="s_sub_2"]')?.getClientRects().length ?? 0) > 0
    }))()`)
    console.log('SUBAGENT-FALLBACK:', JSON.stringify(fallbackInfo))
    if (fallbackInfo === null || fallbackInfo.sub2Visible !== true) {
      console.error('SUBAGENT FAILED: 未出现在 workspace.sessionIds 里的子代理会话没有被兜底显示')
      process.exitCode = 1
    }
    await evalValue(`(() => { document.querySelector('.session-row[data-id="s_sub_1"]')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const sessionInfo = await evalValue(`(() => ({
      hash: location.hash,
      title: document.getElementById('session-title')?.textContent ?? null,
      sub: document.getElementById('session-sub')?.textContent ?? null,
      composer: document.getElementById('composer') !== null,
      composerInput: document.getElementById('composer-input') !== null,
      meter: document.querySelector('.ctx-meter') !== null,
      toolsButton: document.querySelector('.composer-tools-btn') !== null,
      readonlyNote: document.getElementById('readonly-note')?.textContent ?? null,
      parentLink: document.querySelector('.readonly-parent')?.getAttribute('href') ?? null,
      msgs: document.querySelectorAll('#messages .msg').length,
      route: window.__dshUiState ? window.__dshUiState().route : null
    }))()`)
    console.log('SUBAGENT-SESSION:', JSON.stringify(sessionInfo))
    if (sessionInfo === null) {
      console.error('SUBAGENT FAILED: 无法读取子代理会话页状态')
      process.exitCode = 1
    } else {
      if (String(sessionInfo.hash).includes('s_sub_1') === false) {
        console.error(`SUBAGENT FAILED: 打开子代理会话后路由不对（${sessionInfo.hash}）`)
        process.exitCode = 1
      }
      if (sessionInfo.composer !== false || sessionInfo.composerInput !== false) {
        console.error('SUBAGENT FAILED: 子代理会话仍然显示 composer（应只读）')
        process.exitCode = 1
      }
      if (sessionInfo.meter !== false || sessionInfo.toolsButton !== false) {
        console.error('SUBAGENT FAILED: 只读子代理会话不应显示上下文圆环/指令入口')
        process.exitCode = 1
      }
      if (String(sessionInfo.readonlyNote ?? '').includes('子代理会话') === false) {
        console.error('SUBAGENT FAILED: 子代理会话没有显示「子代理会话，只能查看」提示')
        process.exitCode = 1
      }
      if (sessionInfo.title !== '设计agent') {
        console.error(`SUBAGENT FAILED: 子代理会话标题异常（${String(sessionInfo.title)}）`)
        process.exitCode = 1
      }
      if (String(sessionInfo.sub ?? '').includes('子代理') === false) {
        console.error('SUBAGENT FAILED: 会话页头部没有「子代理」标识')
        process.exitCode = 1
      }
      if (sessionInfo.msgs < 3) {
        console.error(`SUBAGENT FAILED: 子代理历史消息没有渲染（${sessionInfo.msgs} 条）`)
        process.exitCode = 1
      }
      if (sessionInfo.parentLink === null || String(sessionInfo.parentLink).includes('s_1') === false) {
        console.error('SUBAGENT FAILED: 只读提示里没有「回到父会话」链接')
        process.exitCode = 1
      }
    }
    await evalValue(`(() => { document.querySelector('[data-action="session-menu"]')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const menuInfo = await evalValue(`(() => ({
      labels: [...document.querySelectorAll('.sheet-item-label')].map((node) => node.textContent),
      hasReadonlyItem: [...document.querySelectorAll('.sheet-item')].some((node) => node.textContent.includes('只读'))
    }))()`)
    console.log('SUBAGENT-MENU:', JSON.stringify(menuInfo))
    const forbidden = ['重命名', '置顶', '切换模型', '归档', '停止当前回合']
    if (menuInfo === null) {
      console.error('SUBAGENT FAILED: 无法读取会话菜单')
      process.exitCode = 1
    } else {
      for (const label of forbidden) {
        if (menuInfo.labels.some((text) => String(text).includes(label))) {
          console.error(`SUBAGENT FAILED: 子代理会话菜单仍包含写操作「${label}」`)
          process.exitCode = 1
        }
      }
      if (menuInfo.hasReadonlyItem !== true) {
        console.error('SUBAGENT FAILED: 子代理会话菜单没有只读说明项')
        process.exitCode = 1
      }
    }
    await evalValue(`(() => { const item = [...document.querySelectorAll('.sheet-item')].find((node) => node.textContent.includes('只读')); item?.click(); return item !== undefined })()`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const toastText = await evalValue(`(document.getElementById('toast-root')?.textContent ?? '').trim()`)
    console.log('SUBAGENT-TOAST:', JSON.stringify(toastText))
    if (String(toastText).includes('子代理会话只能查看') === false) {
      console.error('SUBAGENT FAILED: 点击只读项没有出现中文提示「子代理会话只能查看」')
      process.exitCode = 1
    }
    await evalValue(`(location.hash = '#/', true)`)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const backInfo = await evalValue(`(() => ({
      ws1Open: document.querySelector('.sub-group[data-sub-workspace="ws_1"]')?.open === true,
      sub1Visible: (document.querySelector('.session-row[data-id="s_sub_1"]')?.getClientRects().length ?? 0) > 0
    }))()`)
    console.log('SUBAGENT-BACK:', JSON.stringify(backInfo))
    if (backInfo === null || backInfo.ws1Open !== true) {
      console.error('SUBAGENT FAILED: 返回列表后子代理折叠组的展开状态没有保留')
      process.exitCode = 1
    }
    await evalValue(`(() => { document.querySelector('.session-row[data-id="s_3"]')?.click(); return true })()`)
    await new Promise((resolve) => setTimeout(resolve, 2200))
    const normalInfo = await evalValue(`(() => ({
      composer: document.getElementById('composer') !== null,
      readonlyNote: document.getElementById('readonly-note') !== null,
      title: document.getElementById('session-title')?.textContent ?? null
    }))()`)
    console.log('SUBAGENT-NORMAL:', JSON.stringify(normalInfo))
    if (normalInfo === null || normalInfo.composer !== true || normalInfo.readonlyNote !== false) {
      console.error('SUBAGENT FAILED: 普通会话的 composer 被误伤')
      process.exitCode = 1
    }
  }
  if (options.touchScroll) {
    // 触摸回归：① DOM touch 手势会打开/关闭 userScrolling；② 用户滚动离开底部后不能仍处于吸底；
    // ③ 滚回底部后吸底恢复。滚动本身用 synthesizeScrollGesture（原始 touch 事件在无头模式下不驱动合成滚动）。
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    const readState = async () => {
      const result = await cdp.send('Runtime.evaluate', { expression: 'window.__dshUiState ? window.__dshUiState() : null', returnByValue: true })
      return result.result?.value ?? null
    }
    const before = await readState()
    if (before === null) {
      console.log('TOUCH: skipped (not a session page)')
    } else {
      const centerX = Math.round(options.width / 2)
      const fromY = Math.round(options.height * 0.72)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: centerX, y: fromY, id: 1 }] })
      for (let step = 1; step <= 6; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: centerX, y: fromY - step * 30, id: 1 }] })
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
      const during = await readState()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await new Promise((resolve) => setTimeout(resolve, 120))
      console.log('TOUCH-GESTURE:', JSON.stringify({ during }))
      if (during === null || during.userScrolling !== true) {
        console.error('TOUCH FAILED: touchstart 未开启 userScrolling（流式期间会与用户手势抢滚动）')
        process.exitCode = 1
      }
      // 无头模式下合成滚动手势偶尔不驱动滚动；依次尝试 wheel / synthesizeScrollGesture / 直接改 scrollTop，
      // 三者都会触发浏览器原生 scroll 事件，足够覆盖「用户滚离底部 → 关闭吸底」的逻辑。
      const scrollUp = async () => {
        const scrollTo = async (top) => {
          await cdp.send('Runtime.evaluate', {
            expression: `(() => { const el = document.getElementById('doc-scroll'); if (el) el.scrollTop = ${top}; })()`,
            returnByValue: true,
          })
        }
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: centerX,
          y: Math.round(options.height * 0.6),
          deltaX: 0,
          deltaY: -420,
        })
        await new Promise((resolve) => setTimeout(resolve, 450))
        let state = await readState()
        if (typeof state?.scrollTop === 'number' && state.scrollTop <= before.scrollTop + 20) {
          await cdp.send('Input.synthesizeScrollGesture', {
            x: centerX,
            y: Math.round(options.height * 0.6),
            xDistance: 0,
            yDistance: 420,
            speed: 800,
            gestureSourceType: 'touch',
          })
          await new Promise((resolve) => setTimeout(resolve, 500))
          state = await readState()
        }
        if (typeof state?.scrollTop === 'number' && state.scrollTop >= before.scrollTop - 20) {
          console.log('TOUCH-SCROLL: 合成滚动手势不可用，改用直接设置 scrollTop（仍会触发原生 scroll 事件）')
          await scrollTo(Math.max(0, before.scrollTop - 420))
          await new Promise((resolve) => setTimeout(resolve, 300))
          state = await readState()
        }
        return state
      }
      const after = await scrollUp()
      console.log('TOUCH-SCROLL:', JSON.stringify({ before, after }))
      if (after === null) {
        console.error('TOUCH FAILED: 无法读取滚动状态（window.__dshUiState 缺失）')
        process.exitCode = 1
      } else {
        if (after.userScrolling !== false) {
          console.error('TOUCH FAILED: 手势结束后 userScrolling 未复位')
          process.exitCode = 1
        }
        if (typeof before.scrollTop === 'number' && (after.scrollTop ?? before.scrollTop) >= before.scrollTop - 20) {
          console.error(`TOUCH FAILED: 回看历史没有产生滚动 (before=${before.scrollTop} after=${after.scrollTop})`)
          process.exitCode = 1
        }
        if (after.stickToBottom !== false) {
          console.error('TOUCH FAILED: 用户上滑后仍在吸底（流式期间会把页面拽回底部）')
          process.exitCode = 1
        }
        await cdp.send('Runtime.evaluate', {
          expression: '(() => { const el = document.getElementById("doc-scroll"); if (el) el.scrollTop = el.scrollHeight })()',
          returnByValue: true,
        })
        await new Promise((resolve) => setTimeout(resolve, 400))
        const end = await readState()
        console.log('TOUCH-RESTICK:', JSON.stringify(end))
        if (end !== null && end.stickToBottom !== true) {
          console.error('TOUCH FAILED: 回到底部后吸底未恢复')
          process.exitCode = 1
        }
      }
    }
  }
  if (options.click !== undefined) {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(options.click)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`,
      returnByValue: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
  const textResult = await cdp.send('Runtime.evaluate', {
    expression: 'document.body.innerText',
    returnByValue: true,
  })
  if (options.evalExpr !== undefined) {
    const evalResult = await cdp.send('Runtime.evaluate', {
      expression: options.evalExpr,
      returnByValue: true,
      awaitPromise: true,
    })
    console.log('EVAL:', JSON.stringify(evalResult.result?.value ?? null))
  }
  const metrics = await cdp.send('Page.getLayoutMetrics')
  const contentSize = metrics.cssContentSize ?? metrics.contentSize
  const screenshot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: options.fullPage,
    clip: options.fullPage === true
      ? { x: 0, y: 0, width: contentSize.width, height: contentSize.height, scale: 1 }
      : undefined,
  })
  fs.mkdirSync(path.dirname(options.out), { recursive: true })
  fs.writeFileSync(options.out, Buffer.from(screenshot.data, 'base64'))
  console.log('TEXT:', JSON.stringify(String(textResult.result?.value ?? '').slice(0, 1200)))
  console.log('SCREENSHOT:', options.out)
  if (options.contextTest || options.composerTest || options.spinnerTest || options.downloadPillTest) {
    const runtimeErrors = cdp.events.filter((event) => event.method === 'Runtime.exceptionThrown'
      || (event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error'))
    const logErrors = cdp.events.filter((event) => event.method === 'Log.entryAdded' && event.params?.entry?.level === 'error' && event.params?.entry?.source !== 'network')
    console.log('CONSOLE-ERRORS:', JSON.stringify({ runtime: runtimeErrors.length, log: logErrors.length }))
    if (runtimeErrors.length > 0 || logErrors.length > 0) {
      console.error('PROBE FAILED: 页面出现 console error', JSON.stringify({
        runtime: runtimeErrors.slice(0, 3).map((event) => event.params?.exceptionDetails?.text ?? event.params?.args?.map((arg) => arg.value ?? arg.description).join(' ')),
        log: logErrors.slice(0, 3).map((event) => event.params?.entry?.text),
      }))
      process.exitCode = 1
    }
  }
  cdp.close()
} catch (error) {
  console.error('PROBE FAILED:', String(error?.stack ?? error))
  process.exitCode = 1
} finally {
  exitHandler()
}
