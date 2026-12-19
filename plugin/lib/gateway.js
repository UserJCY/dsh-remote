/**
 * LAN gateway: HTTP server, SSE hub, pairing/token handling, protocol routes
 * and the desktop panel data routes.
 *
 * Wiring: `lib/index.js` builds the service graph (bridge → store → sessions →
 * live → gateway) and calls {@link Gateway#start}. Every route funnels Host
 * failures through `toGatewayError` so the wire always sees the PROTOCOL error
 * envelope.
 * @module dsh-remote/gateway
 */
import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostName, listShareUrls } from './net.js'
import {
  isLoopback,
  peerAddress,
  readBody,
  readCookie,
  readJson,
  resolveStaticPath,
  sendError,
  sendJson,
  serveFile,
  setCookie,
} from './http.js'
import { SseHub } from './sse.js'
import { StateStore, resolveStateDir } from './state.js'
import { DshBridge } from './bridge.js'
import { GatewayStore } from './store.js'
import { SessionService } from './sessions.js'
import { InteractionService } from './interactions.js'
import { LiveService } from './live.js'
import { UploadStore, IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES, imageMediaTypeOf, looksLikeImage } from './uploads.js'
import { FileService } from './files.js'
import { DesktopPanelService } from './desktop.js'
import { DiscoveryService } from './discovery.js'
import { GatewayError, toGatewayError } from './errors.js'
import { guessMime, truncateText } from './transcript.js'

/** Whole-request receipt budget (big uploads on slow Wi-Fi included). */
export const GATEWAY_REQUEST_TIMEOUT_MS = 30 * 60_000

/** Time allowed to receive complete request headers (slowloris guard). */
export const GATEWAY_HEADERS_TIMEOUT_MS = 60_000

/** Idle keep-alive socket lifetime; Node closes these quietly without a timeout event. */
export const GATEWAY_KEEP_ALIVE_TIMEOUT_MS = 65_000

/**
 * Configure HTTP-level timeouts WITHOUT a socket idle timeout.
 *
 * `server.setTimeout(ms)` + a destroying `timeout` listener also applies to SSE
 * response sockets: after a >60s event-loop stall the heartbeat cannot be
 * written, Node queues the timeout, and the handler kills a healthy stream as
 * soon as the loop recovers. Ordinary requests keep Node's request/headers
 * budgets instead (slow header and slow body protection), which do not govern
 * response streaming, so downloads / uploads / long previews are unaffected.
 * `SseHub.attach` additionally clears any per-socket timeout explicitly.
 * @param {import('node:http').Server} server HTTP server.
 * @returns {void}
 */
export function configureGatewayTimeouts(server) {
  server.requestTimeout = GATEWAY_REQUEST_TIMEOUT_MS
  server.headersTimeout = GATEWAY_HEADERS_TIMEOUT_MS
  server.keepAliveTimeout = GATEWAY_KEEP_ALIVE_TIMEOUT_MS
  server.setTimeout(0)
}

/** Wire protocol version. */
export const PROTOCOL_VERSION = 1

/** Plugin version shown to clients (kept in sync with package.json). */
export const PLUGIN_VERSION = '0.2.5'

/** Cookie carrying the browser-session token for the mobile web UI. */
const TOKEN_COOKIE = 'dsh_remote_token'

/** One year, in seconds. */
const TOKEN_COOKIE_MAX_AGE = 365 * 24 * 60 * 60

/** Maximum accepted message text length from PROTOCOL §1.2. */
const MAX_MESSAGE_CHARS = 100_000

/**
 * Constant-time token comparison.
 * @param {unknown} provided candidate token.
 * @param {string} expected the real token.
 * @returns {boolean} true when equal.
 */
function tokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  if (provided.length !== expected.length || provided.length === 0) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Escape text for HTML embedding.
 * @param {string} text raw text.
 * @returns {string} escaped text.
 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]))
}

/**
 * Parse one positive integer query parameter.
 * @param {URL} url parsed URL.
 * @param {string} name parameter name.
 * @returns {number | undefined} integer value.
 */
function intParam(url, name) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * The LAN gateway plugin instance.
 */
export class Gateway {
  /**
   * @param {object} ctx Cordis plugin context.
   * @param {ReturnType<import('./config.js').resolveConfig>} config resolved settings.
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    this.mobileRoot = path.join(this.root, 'mobile')
    this.state = new StateStore().load()
    /** @type {number} */ this.port = config.port
    this.startedAt = Date.now()
    this.disposed = false
    /** @type {http.Server | undefined} */ this.server = undefined
    /** @type {(() => void) | undefined} */ this.disposePanelRoute = undefined
    this.liveStarted = false
    this.sse = new SseHub({ logger: (level, message) => this.log(level, message) })
    this.bridge = new DshBridge(ctx, { logger: (level, message) => this.log(level, message) })
    this.store = new GatewayStore({ emit: (type, data) => this.onStoreEvent(type, data) })
    this.interactions = new InteractionService({
      ctx,
      bridge: this.bridge,
      store: this.store,
      config,
      hasPhone: () => this.sse.size > 0,
      logger: (level, message) => this.log(level, message),
      publish: (type, data) => this.store.publish(type, data),
    })
    this.sessions = new SessionService({
      bridge: this.bridge,
      store: this.store,
      interactions: this.interactions,
      token: () => this.state.token,
      logger: (level, message) => this.log(level, message),
      notices: config.notices,
    })
    this.uploads = new UploadStore({
      dir: path.join(resolveStateDir(), 'uploads'),
      logger: (level, message) => this.log(level, message),
    })
    this.files = new FileService({
      bridge: this.bridge,
      store: this.store,
      uploads: this.uploads,
      sessions: this.sessions,
      logger: (level, message) => this.log(level, message),
    })
    this.live = new LiveService({
      ctx,
      bridge: this.bridge,
      store: this.store,
      sessions: this.sessions,
      logger: (level, message) => this.log(level, message),
    })
    this.desktop = new DesktopPanelService({
      state: this.state,
      snapshot: () => this.panelSnapshot(),
      regenerateToken: () => this.regenerateToken(),
      removeDevice: (deviceId) => this.state.removeDevice(deviceId),
      setEnabled: (enabled) => this.setEnabled(enabled),
      logger: (level, message) => this.log(level, message),
    })
    this.discovery = new DiscoveryService({
      port: config.discoveryPort,
      urls: () => this.urls,
      identity: () => ({ hostName: hostName(), version: PLUGIN_VERSION, protocol: PROTOCOL_VERSION }),
      logger: (level, message) => this.log(level, message),
    })
  }

  /**
   * Log through the Host logger when present, never throwing.
   * @param {'info' | 'warn' | 'error'} level log level.
   * @param {string} message message.
   * @returns {void}
   */
  log(level, message) {
    try {
      const logger = this.ctx?.logger
      if (logger !== null && typeof logger === 'object' && typeof logger[level] === 'function') {
        logger[level](message)
        return
      }
    } catch {
      // Fall through to the console.
    }
    if (level === 'warn') console.warn(message)
    else if (level === 'error') console.error(message)
    else console.log(message)
  }

  /**
   * Classify one request failure for the diagnostic log line.
   * @param {unknown} error thrown value.
   * @returns {string} stable failure kind.
   */
  classifyRequestFailure(error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (error?.name === 'AbortError' || code === 'ABORT_ERR') return 'aborted'
    if (error?.name === 'TimeoutError' || code === 'ETIMEDOUT') return 'timeout'
    if (code === 'ECONNRESET' || code === 'EPIPE') return 'peer-reset'
    if (code === 'gateway/bad-request') return 'bad-request'
    return 'internal'
  }

  /** Candidate base URLs for this machine, best first. @returns {string[]} URLs. */
  get urls() {
    return listShareUrls(this.port, this.config.bind)
  }

  /**
   * Start the HTTP server and every Host subscription.
   * @returns {Promise<void>} resolves once listening.
   */
  async start() {
    if (this.server !== undefined) return
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        this.log('warn', `[dsh-remote] request failed peer=${peerAddress(req)} method=${String(req.method)} path=${String(req.url ?? '')} type=${this.classifyRequestFailure(error)} detail=${String(error?.message ?? error)}`)
        if (!res.headersSent) sendError(res, 500, 'internal', 'internal gateway error')
      })
    })
    server.on('clientError', (error, socket) => {
      const code = String(error?.code ?? error?.message ?? error)
      // SSE clients disconnect normally by closing the socket; keep that out of
      // the warning channel so real connection failures stay visible.
      if (code === 'ECONNRESET') {
        this.log('info', `[dsh-remote] client closed connection peer=${socket?.remoteAddress ?? '?'}`)
      } else {
        this.log('warn', `[dsh-remote] client connection error peer=${socket?.remoteAddress ?? '?'} type=client-error detail=${code}`)
      }
      try {
        socket.destroy()
      } catch {
        // Already gone.
      }
    })
    // HTTP-level request budgets only; no socket idle timeout (see
    // configureGatewayTimeouts). SSE attaches also clear any socket timeout.
    configureGatewayTimeouts(server)
    this.server = server
    const hosts = this.config.bind === '127.0.0.1' ? ['127.0.0.1'] : ['0.0.0.0']
    let lastError
    const attempts = []
    // During a bundle reload the previous gateway may still be closing; retry
    // the configured port for a moment before falling back to the next ones.
    for (let retry = 0; retry < 8; retry += 1) attempts.push(this.config.port)
    for (let offset = 1; offset <= 5; offset += 1) attempts.push(this.config.port + offset)
    for (const port of attempts) {
      try {
        await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off('listening', onListening)
            reject(error)
          }
          const onListening = () => {
            server.off('error', onError)
            resolve()
          }
          server.once('error', onError)
          server.once('listening', onListening)
          server.listen({ port, host: hosts[0] })
        }))
        this.port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
        this.bridge.bind()
        this.bridge.onCapabilities(() => this.onCapabilities())
        this.onCapabilities()
        if (this.config.discovery === true) {
          this.discovery.start().then((result) => {
            if (result.started !== true) {
              this.log('warn', `[dsh-remote] UDP discovery is not running on port ${this.config.discoveryPort}; LAN auto-discovery is unavailable`)
            }
          }).catch((error) => {
            this.log('warn', `[dsh-remote] UDP discovery failed to start: ${String(error)}`)
          })
        }
        this.log('info', `[dsh-remote] LAN gateway listening on ${this.urls.join(', ')} (token stored in ${this.state.file})`)
        return
      } catch (error) {
        lastError = error
        if (port === this.config.port) await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    this.server = undefined
    try {
      server.close()
    } catch {
      // Nothing bound.
    }
    this.log('error', `[dsh-remote] failed to listen on port ${this.config.port}: ${String(lastError)}`)
    throw lastError
  }

  /**
   * React to Host capability changes: install interaction answerers and start
   * the live pump as soon as the core Session services exist.
   * @returns {void}
   */
  onCapabilities() {
    if (this.disposed) return
    try {
      this.interactions.install()
    } catch (error) {
      this.log('warn', `[dsh-remote] interaction answerer install failed: ${String(error)}`)
    }
    if (!this.liveStarted && this.bridge.has('sessionController') && this.bridge.has('workspaceController')) {
      this.liveStarted = true
      try {
        this.live.start()
        this.log('info', '[dsh-remote] Host event pump started')
      } catch (error) {
        this.log('warn', `[dsh-remote] Host event pump failed to start: ${String(error)}`)
      }
    }
  }

  /**
   * Stop the server and drop every connection.
   * @returns {Promise<void>} resolves when closed.
   */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    try {
      this.disposePanelRoute?.()
    } catch {
      // Router already gone.
    }
    try {
      this.interactions.dispose()
    } catch {
      // Answerers are best effort.
    }
    this.live.dispose()
    this.discovery.dispose()
    this.bridge.dispose()
    this.sse.dispose()
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise((resolve) => {
      server.close(() => resolve())
      try {
        server.closeAllConnections()
      } catch {
        // Older Node builds lack this helper.
      }
    })
  }

  // ---------------------------------------------------------------------------
  // SSE fan-out
  // ---------------------------------------------------------------------------

  /**
   * Write one SSE frame to one connection.
   * @param {import('./sse.js').SseConnection} connection connection.
   * @param {string} event event type.
   * @param {unknown} data payload.
   * @returns {void}
   */
  sendSse(connection, event, data) {
    connection.send(event, data, this.store.nextFrameId())
  }

  /**
   * Broadcast one event to matching connections.
   * @param {string} event event type.
   * @param {unknown} data payload.
   * @param {(connection: import('./sse.js').SseConnection) => boolean} [filter] connection filter.
   * @returns {void}
   */
  broadcast(event, data, filter) {
    for (const connection of this.sse.connections) {
      if (filter !== undefined && !filter(connection)) continue
      this.sendSse(connection, event, data)
    }
  }

  /**
   * Map one store event onto SSE frames.
   * @param {string} type store event type.
   * @param {unknown} data payload.
   * @returns {void}
   */
  onStoreEvent(type, data) {
    if (this.disposed) return
    switch (type) {
      case 'sessions':
        this.broadcast('sessions', data)
        break
      case 'session':
        this.broadcast('session', data)
        break
      case 'transcript':
        this.broadcast('transcript', data, (connection) => connection.watching.has(String(data?.sessionId)))
        break
      case 'item':
        this.broadcast('item', data, (connection) => connection.watching.has(String(data?.sessionId)))
        break
      case 'turn':
        this.broadcast('turn', data)
        break
      case 'approval':
        this.broadcast('approval', data)
        break
      case 'approval.resolved':
        this.broadcast('approval.resolved', data)
        break
      case 'question':
        this.broadcast('question', data)
        break
      case 'question.resolved':
        this.broadcast('question.resolved', data)
        break
      case 'notice':
        this.broadcast('notice', data)
        break
      case 'interaction-changed':
        if (typeof data?.sessionId === 'string') this.live.scheduleSession(data.sessionId)
        break
      default:
        break
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP routing
  // ---------------------------------------------------------------------------

  /**
   * Handle one HTTP request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves when dispatched.
   */
  async handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname
    // A client that drops mid-request is the signature of the "phone cannot
    // reach this address" failure mode; log it with the peer for diagnosis.
    if (pathname.startsWith('/api/v1/events') === false) {
      res.on('close', () => {
        if (this.disposed || res.writableFinished === true) return
        this.log('warn', `[dsh-remote] client disconnected peer=${peerAddress(req)} method=${String(req.method)} path=${pathname} type=aborted-before-response`)
      })
    }

    if (pathname === '/') {
      res.writeHead(302, { location: '/m/' })
      res.end()
      return
    }
    if (pathname === '/m' || pathname === '/m/') {
      this.serveMobileIndex(req, res, url)
      return
    }
    if (pathname.startsWith('/m/')) {
      if (this.authorize(req, url) === false) {
        this.serveUnauthorized(res)
        return
      }
      const filePath = resolveStaticPath(this.mobileRoot, pathname)
      if (filePath !== undefined && serveFile(req, res, filePath)) return
      if (serveFile(req, res, path.join(this.mobileRoot, 'index.html'), { spaFallback: undefined })) return
      sendError(res, 404, 'not_found', 'asset not found')
      return
    }
    if (pathname === '/pair' || pathname === '/pair/') {
      if (this.authorize(req, url) === false) {
        this.serveUnauthorized(res)
        return
      }
      this.servePairPage(req, res)
      return
    }
    if (pathname === '/dsh-remote' || pathname.startsWith('/dsh-remote/')) {
      await this.handlePanel(req, res)
      return
    }
    if (pathname === '/api/v1/desktop/panel') {
      if (!isLoopback(req)) {
        sendError(res, 403, 'unauthorized', 'panel endpoints are loopback only')
        return
      }
      await this.desktop.handle(req, res, () => readJson(req, 64 * 1024))
      return
    }
    if (!pathname.startsWith('/api/v1/')) {
      sendError(res, 404, 'not_found', 'no such route')
      return
    }
    await this.handleApi(req, res, url)
  }

  /**
   * Resolve the request token from header, query string or browser cookie.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {URL} url parsed URL.
   * @returns {string | undefined} presented token.
   */
  presentedToken(req, url) {
    const header = req.headers.authorization
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      return header.slice(7).trim()
    }
    const queryToken = url.searchParams.get('token')
    if (typeof queryToken === 'string' && queryToken !== '') return queryToken
    return readCookie(req, TOKEN_COOKIE)
  }

  /**
   * Whether the request carries the pairing token.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {URL} url parsed URL.
   * @returns {boolean} true when authorized.
   */
  authorize(req, url) {
    return tokenEquals(this.presentedToken(req, url), this.state.token)
  }

  /**
   * Refresh the activity instant of an already registered device.
   *
   * Per-request device headers never create rows: browser smoke tests send
   * arbitrary names, and a device may only be registered through the explicit
   * `POST /devices` phone handshake (see {@link Gateway#handleDevices}).
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {void}
   */
  touchDevice(req) {
    const id = req.headers['x-dsh-device-id']
    if (typeof id !== 'string' || id === '') return
    this.state.touchActivity(id, peerAddress(req))
  }

  /** Serve the mobile UI shell, promoting a query token into a cookie. @param {import('node:http').IncomingMessage} req request. @param {import('node:http').ServerResponse} res response. @param {URL} url parsed URL. @returns {void} */
  serveMobileIndex(req, res, url) {
    const queryToken = url.searchParams.get('token')
    if (tokenEquals(queryToken, this.state.token)) {
      setCookie(res, TOKEN_COOKIE, this.state.token, { maxAgeSeconds: TOKEN_COOKIE_MAX_AGE })
      this.touchDevice(req)
      res.writeHead(302, { location: '/m/', 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (this.authorize(req, url) === false) {
      this.serveUnauthorized(res)
      return
    }
    if (serveFile(req, res, path.join(this.mobileRoot, 'index.html'), { spaFallback: undefined })) return
    sendError(res, 500, 'internal', 'mobile UI is missing')
  }

  /** Minimal page shown when the browser has no valid token. @param {import('node:http').ServerResponse} res response. @returns {void} */
  serveUnauthorized(res) {
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 远程</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:32px;background:#111;color:#ddd}code{background:#222;padding:2px 6px;border-radius:4px}</style>
<h2>需要配对</h2><p>请在电脑 DSH 的「手机访问」面板扫码，或用配对链接打开本页。</p>`
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
  }

  /** Small pairing fallback page. @param {import('node:http').IncomingMessage} req request. @param {import('node:http').ServerResponse} res response. @returns {void} */
  servePairPage(_req, res) {
    const urls = this.urls
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 远程 · 配对</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e6e6}a{color:#6cb6ff}
code{background:#1b1f27;padding:2px 6px;border-radius:4px;word-break:break-all}</style>
<h2>DSH 远程</h2>
<p>在同一局域网的手机 App 中扫码，或手动添加：</p>
<p>地址：<code>${escapeHtml(urls[0] ?? '')}</code></p>
<p>令牌：<code>${escapeHtml(this.state.token.slice(0, 12))}…</code>（完整令牌请在桌面「手机访问」面板复制）</p>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
  }

  /**
   * The pairing payload encoded in the QR code.
   * @returns {string} `dshremote://pair?...` URL.
   */
  pairingPayload() {
    const urls = this.urls
    const url = urls[0] ?? `http://127.0.0.1:${this.port}`
    const params = new URLSearchParams({
      v: String(PROTOCOL_VERSION),
      u: url,
      // Backwards compatible multi-address hint: comma-separated after one
      // URLSearchParams decode. Old clients ignore the unknown parameter.
      urls: urls.join(','),
      t: this.state.token,
      n: hostName(),
    })
    return `dshremote://pair?${params.toString()}`
  }

  /**
   * Data shown by the desktop panel and the mobile pairing screen.
   * Never carries the full pairing token; the QR payload does (it must, for
   * pairing), so the route stays loopback-only.
   * @returns {object} panel snapshot.
   */
  panelSnapshot() {
    const urls = this.urls
    return {
      enabled: this.config.enabled,
      port: this.port,
      bind: this.config.bind,
      urls,
      preferredUrl: urls[0] ?? null,
      tokenShort: `••••${this.state.token.slice(-4)}`,
      qrPayload: this.pairingPayload(),
      devices: this.state.data.devices,
      activeConnections: this.sse.size,
      version: PLUGIN_VERSION,
      protocol: PROTOCOL_VERSION,
      hostName: hostName(),
      startedAt: this.startedAt,
      stateFile: this.state.file,
      discoveryEnabled: this.config.discovery === true && this.discovery?.active === true,
      discoveryPort: this.config.discoveryPort,
    }
  }

  /**
   * Rotate the pairing token and notify every phone.
   * @returns {{tokenShort: string, qrPayload: string}} new pairing material.
   */
  regenerateToken() {
    const token = this.state.regenerateToken()
    this.broadcast('notice', { level: 'warn', text: '桌面端已重新生成配对令牌，请重新扫码' })
    return { tokenShort: token.slice(-4), qrPayload: this.pairingPayload() }
  }

  /**
   * Persist the enabled flag through the config editor.
   * @param {boolean} enabled next value.
   * @returns {Promise<{restartRequired: boolean}>} write result.
   */
  async setEnabled(enabled) {
    try {
      const entry = this.ctx?.fiber?.entry
      const editor = this.ctx?.get?.('configEditor')
      if (entry === undefined || editor === undefined) {
        return { restartRequired: true, saved: false }
      }
      await editor.edit(entry, /** @param {Record<string, unknown>} current */ (current) => ({ ...current, enabled }))
      this.log('info', `[dsh-remote] enabled=${enabled} saved; restart DSH to apply`)
      return { restartRequired: true, saved: true }
    } catch (error) {
      this.log('warn', `[dsh-remote] failed to save enabled flag: ${String(error)}`)
      return { restartRequired: true, saved: false }
    }
  }

  /**
   * Handle a desktop panel request (loopback only, DSH web server route).
   *
   * The Electron shell may forward `dsh-app://app/dsh-remote/panel.json` to
   * this router in-process (no socket) or over loopback HTTP. Only code inside
   * the DSH process can present a socket-less request, so that case is trusted;
   * every socket-bearing request must still come from loopback.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves after responding.
   */
  async handlePanel(req, res) {
    const inProcess = req.socket === undefined || req.socket === null
    if (!inProcess && !isLoopback(req)) {
      sendError(res, 403, 'unauthorized', 'panel is loopback only')
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, this.panelSnapshot())
      return
    }
    if (req.method !== 'POST') {
      sendError(res, 405, 'invalid_request', 'method not allowed')
      return
    }
    let body
    try {
      body = await readJson(req, 64 * 1024)
    } catch {
      sendError(res, 400, 'invalid_request', 'invalid JSON body')
      return
    }
    const action = body !== null && typeof body === 'object' ? body.action : undefined
    if (action === 'regenerateToken') {
      sendJson(res, 200, { ok: true, ...this.regenerateToken() })
      return
    }
    if (action === 'revealToken') {
      sendJson(res, 200, { ok: true, token: this.state.token })
      return
    }
    if (action === 'removeDevice') {
      const removed = this.state.removeDevice(String(body.deviceId ?? ''))
      sendJson(res, 200, { ok: removed })
      return
    }
    if (action === 'setEnabled') {
      const result = await this.setEnabled(body.enabled === true)
      sendJson(res, 200, { ok: true, ...result })
      return
    }
    sendError(res, 400, 'invalid_request', `unknown action: ${String(action)}`)
  }

  // ---------------------------------------------------------------------------
  // /api/v1 routing
  // ---------------------------------------------------------------------------

  /**
   * Route one `/api/v1/*` request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleApi(req, res, url) {
    const route = url.pathname.slice('/api/v1'.length)
    if (route === '/health' && req.method === 'GET') {
      this.handleHealth(req, res)
      return
    }
    if (this.authorize(req, url) === false) {
      sendError(res, 401, 'unauthorized', 'invalid or missing pairing token')
      return
    }
    this.touchDevice(req)
    try {
      await this.dispatchApi(req, res, url, route)
    } catch (error) {
      const gatewayError = toGatewayError(error)
      if (!res.headersSent) sendError(res, gatewayError.status, gatewayError.code, gatewayError.message)
      else {
        try {
          res.destroy()
        } catch {
          // Already gone.
        }
      }
    }
  }

  /**
   * Dispatch one authenticated `/api/v1` request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @param {string} route path after the prefix.
   * @returns {Promise<void>} resolves after responding.
   */
  async dispatchApi(req, res, url, route) {
    if (route === '/server' && req.method === 'GET') return this.handleServer(req, res)
    if (route === '/pairing' && req.method === 'GET') {
      sendJson(res, 200, this.panelSnapshot())
      return
    }
    if (route === '/devices' && req.method === 'POST') return this.handleDevices(req, res)
    if (route === '/sessions' && req.method === 'GET') return this.handleSessionsList(req, res, url)
    if (route === '/sessions' && req.method === 'POST') return this.handleSessionCreate(req, res)
    if (route === '/models' && req.method === 'GET') {
      sendJson(res, 200, await this.sessions.models())
      return
    }
    if (route === '/watch' && req.method === 'POST') return this.handleWatch(req, res)
    if (route === '/events' && req.method === 'GET') return this.handleEvents(req, res, url)
    if (route === '/uploads' && req.method === 'POST') return this.handleUpload(req, res, url)
    if (route === '/files/resolve' && req.method === 'POST') return this.handleFilesResolve(req, res)
    if (route === '/files' && req.method === 'GET') return this.handleFilesDownload(req, res, url)
    const attachmentMatch = /^\/attachments\/([^/]+)$/.exec(route)
    if (attachmentMatch !== null && req.method === 'GET') return this.handleAttachment(req, res, decodeURIComponent(attachmentMatch[1]))
    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(route)
    if (sessionMatch !== null && req.method === 'GET') return this.handleSessionDetail(req, res, decodeURIComponent(sessionMatch[1]))
    const messagesMatch = /^\/sessions\/([^/]+)\/messages$/.exec(route)
    if (messagesMatch !== null) {
      const sessionId = decodeURIComponent(messagesMatch[1])
      if (req.method === 'GET') return this.handleMessagesGet(req, res, url, sessionId)
      if (req.method === 'POST') return this.handleMessagesPost(req, res, sessionId)
    }
    const contextMatch = /^\/sessions\/([^/]+)\/context$/.exec(route)
    if (contextMatch !== null && req.method === 'GET') return this.handleSessionContext(req, res, decodeURIComponent(contextMatch[1]))
    const composerMatch = /^\/sessions\/([^/]+)\/composer$/.exec(route)
    if (composerMatch !== null && req.method === 'GET') return this.handleComposer(req, res, decodeURIComponent(composerMatch[1]))
    const commandsMatch = /^\/sessions\/([^/]+)\/commands$/.exec(route)
    if (commandsMatch !== null && req.method === 'POST') return this.handleCommand(req, res, decodeURIComponent(commandsMatch[1]))
    const cancelMatch = /^\/sessions\/([^/]+)\/cancel$/.exec(route)
    if (cancelMatch !== null && req.method === 'POST') return this.handleCancel(req, res, decodeURIComponent(cancelMatch[1]))
    const titleMatch = /^\/sessions\/([^/]+)\/title$/.exec(route)
    if (titleMatch !== null && req.method === 'POST') return this.handleTitle(req, res, decodeURIComponent(titleMatch[1]))
    const pinnedMatch = /^\/sessions\/([^/]+)\/pinned$/.exec(route)
    if (pinnedMatch !== null && req.method === 'POST') return this.handlePinned(req, res, decodeURIComponent(pinnedMatch[1]))
    const archivedMatch = /^\/sessions\/([^/]+)\/archived$/.exec(route)
    if (archivedMatch !== null && req.method === 'POST') return this.handleArchived(req, res, decodeURIComponent(archivedMatch[1]))
    const modelMatch = /^\/sessions\/([^/]+)\/model$/.exec(route)
    if (modelMatch !== null && req.method === 'POST') return this.handleModel(req, res, decodeURIComponent(modelMatch[1]))
    const approvalMatch = /^\/approvals\/([^/]+)$/.exec(route)
    if (approvalMatch !== null && req.method === 'POST') return this.handleApproval(req, res, decodeURIComponent(approvalMatch[1]))
    const questionMatch = /^\/questions\/([^/]+)$/.exec(route)
    if (questionMatch !== null && req.method === 'POST') return this.handleQuestion(req, res, decodeURIComponent(questionMatch[1]))
    sendError(res, 404, 'not_found', `unknown endpoint: ${req.method} ${url.pathname}`)
  }

  /**
   * Guard one write route against the remote-control switch.
   * @returns {void}
   */
  requireRemoteControl() {
    if (this.config.allowRemoteControl !== true) {
      throw new GatewayError(403, 'unauthorized', 'remote control is disabled in the plugin configuration')
    }
  }

  /**
   * Read one JSON request body with the protocol's error mapping.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {number} [maxBytes] body bound.
   * @returns {Promise<any>} parsed body.
   */
  async jsonBody(req, maxBytes = 2 * 1024 * 1024) {
    try {
      return await readJson(req, maxBytes)
    } catch (error) {
      if (error?.code === 'too_large') throw new GatewayError(413, 'invalid_request', 'request body is too large')
      throw new GatewayError(400, 'invalid_request', 'invalid JSON body')
    }
  }

  /**
   * `GET /server` capability advertisement.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {void}
   */
  /**
   * `GET /health` connectivity self-check (no token).
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {void}
   */
  handleHealth(req, res) {
    const payload = {
      ok: true,
      name: 'dsh-remote',
      version: PLUGIN_VERSION,
      protocol: PROTOCOL_VERSION,
      requiresToken: true,
      hostName: hostName(),
      startedAt: this.startedAt,
    }
    const hints = this.buildHealthHints(req)
    if (Object.keys(hints).length > 0) payload.hints = hints
    sendJson(res, 200, payload)
  }

  /**
   * Normalize an IPv4-mapped address for comparison.
   * @param {unknown} address raw socket address.
   * @returns {string} plain address.
   */
  plainAddress(address) {
    return typeof address === 'string' ? address.replace(/^::ffff:/, '') : ''
  }

  /**
   * Diagnostic hints for a phone that cannot reach this gateway.
   *
   * These are heuristics only: the gateway cannot see the phone's Wi-Fi band or
   * the router's AP isolation, but "single LAN address" plus "different subnet"
   * cover the two common dual-band failure modes. Only facts the caller already
   * knows (its own peer address, the address it connected to) are exposed.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {Record<string, string>} hints (empty when nothing looks wrong).
   */
  buildHealthHints(req) {
    const local = this.plainAddress(req?.socket?.localAddress)
    const peer = this.plainAddress(req?.socket?.remoteAddress)
    const loopbackPeer = peer === '127.0.0.1' || peer === '::1' || peer === ''
    /** @type {Record<string, string>} */
    const hints = {}
    if (this.config.bind === '127.0.0.1') {
      hints.loopbackOnlyHint = '网关当前只绑定 127.0.0.1，手机无法连接；请把插件配置的 bind 改为 0.0.0.0。'
      return hints
    }
    const lanUrls = this.urls.filter((url) => url.includes('127.0.0.1') === false)
    if (lanUrls.length === 0) {
      hints.noLanAddressHint = '电脑没有可用的局域网 IPv4 地址，请检查 Wi-Fi/网线连接。'
      return hints
    }
    if (lanUrls.length === 1) {
      hints.lanIsolationHint = `电脑只有一个局域网地址（${lanUrls[0]}）。若手机切换 2.4G/5G 后无法连接，可能是路由器启用了双频/AP 隔离：请让手机与电脑连接同一频段，或打开手机热点让电脑连接。`
    }
    if (!loopbackPeer) {
      const peerPrefix = peer.split('.').slice(0, 3).join('.')
      const localPrefix = local.split('.').slice(0, 3).join('.')
      if (peerPrefix !== '' && localPrefix !== '' && peerPrefix !== localPrefix) {
        hints.subnetMismatchHint = `手机（${peer}）与电脑本次使用的网卡地址（${local}）不在同一子网；若路由器不同频段分配了不同子网，建议同频段连接或使用手机热点。`
      }
    }
    return hints
  }

  /**
   * `GET /server` capability advertisement.
   * @param {import('node:http').IncomingMessage} _req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {void}
   */
  handleServer(_req, res) {
    const identity = this.bridge.hostIdentity()
    const capabilities = this.bridge.capabilities()
    const approvalMode = this.config.approvals
    sendJson(res, 200, {
      name: 'DSH 远程',
      version: PLUGIN_VERSION,
      protocol: PROTOCOL_VERSION,
      hostName: identity.hostName,
      platform: identity.platform,
      startedAt: this.startedAt,
      approvalMode,
      features: {
        ...capabilities,
        // A `never` phone policy means approvals are answered only on the
        // desktop, so the phone must render them read-only.
        approvals: capabilities.approvals && approvalMode !== 'never',
      },
      limits: { maxUploadBytes: this.config.maxUploadBytes, maxMessageChars: MAX_MESSAGE_CHARS },
      defaults: this.bridge.defaultModel(),
    })
  }

  /**
   * `POST /devices` registration.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleDevices(req, res) {
    let body = {}
    try {
      body = await this.jsonBody(req, 16 * 1024)
    } catch {
      body = {}
    }
    const id = req.headers['x-dsh-device-id']
    let record
    if (typeof id === 'string' && id !== '') {
      // Strict phone registration: id + phone platform + phone-like name.
      // Desktop/browser smoke tests are silently ignored (200 for the client,
      // no row in the panel's paired-device list).
      record = this.state.touchDevice({
        id,
        name: typeof body?.name === 'string' ? body.name : undefined,
        platform: typeof body?.platform === 'string' ? body.platform : undefined,
        address: peerAddress(req),
      })
    }
    sendJson(res, 200, {
      ok: true,
      registered: record !== undefined,
      ...(record === undefined ? {} : { device: { id: record.id, name: record.name, platform: record.platform } }),
    })
  }

  /**
   * `GET /sessions` snapshot.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleSessionsList(_req, res, url) {
    const archived = ['1', 'true'].includes(String(url.searchParams.get('archived') ?? ''))
    sendJson(res, 200, await this.sessions.buildList({ archived }))
  }

  /**
   * `POST /sessions` create.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleSessionCreate(req, res) {
    this.requireRemoteControl()
    const body = await this.jsonBody(req, 64 * 1024)
    const request = {}
    if (typeof body?.workspaceId === 'string' && body.workspaceId !== '') {
      // A directory-fallback workspace id names the cwd it groups.
      if (body.workspaceId.startsWith('dir:')) request.cwd = body.workspaceId.slice('dir:'.length)
      else request.workspaceId = body.workspaceId
    }
    if (typeof body?.cwd === 'string' && body.cwd !== '') request.cwd = body.cwd
    const created = await this.bridge.createSession(request)
    const sessionId = String(created?.sessionId ?? '')
    if (sessionId === '') throw new GatewayError(500, 'internal', 'session creation returned no identity')
    if (typeof body?.title === 'string' && body.title.trim() !== '') {
      await this.bridge.rename(sessionId, body.title.trim())
    }
    if (typeof body?.provider === 'string' && typeof body?.model === 'string') {
      try {
        await this.bridge.selectModel({
          sessionId,
          provider: body.provider,
          model: body.model,
          ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
        })
      } catch (error) {
        this.log('warn', `[dsh-remote] initial model selection failed: ${String(error)}`)
      }
    }
    const workspace = this.store.workspaces.items.find((item) => String(item.workspaceId) === String(body?.workspaceId))
    const cwd = typeof request.cwd === 'string'
      ? request.cwd
      : typeof workspace?.path === 'string'
        ? workspace.path
        : undefined
    const now = Date.now()
    this.store.setCreatedAt(sessionId, now)
    const row = this.store.upsertSummary({
      sessionId,
      updatedAt: now,
      running: false,
      blank: true,
      ...(cwd === undefined ? {} : { cwd }),
    })
    if (typeof body?.title === 'string' && body.title.trim() !== '') this.store.setTitle(sessionId, body.title.trim())
    this.live.scheduleList()
    const workspaceId = typeof body?.workspaceId === 'string' && body.workspaceId !== ''
      ? body.workspaceId
      : null
    sendJson(res, 200, { session: this.sessions.summaryObject(row, workspaceId) })
  }

  /**
   * `GET /sessions/{id}` detail.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleSessionDetail(_req, res, sessionId) {
    sendJson(res, 200, await this.sessions.buildDetail(sessionId))
  }

  /**
   * `GET /sessions/{id}/messages` page.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleMessagesGet(_req, res, url, sessionId) {
    const limit = intParam(url, 'limit')
    const before = intParam(url, 'before')
    sendJson(res, 200, await this.sessions.messages(sessionId, {
      ...(limit === undefined ? {} : { limit }),
      ...(before === undefined ? {} : { before }),
    }))
  }

  /**
   * Reject write actions on subagent child sessions.
   *
   * The Host refuses prompts/cancels for subagent children (`session/agent-busy`
   * owned by subagent routing), and their rename/pin/archive/model state is
   * owned by the parent tree; the phone shows them read-only.
   * @param {string} sessionId Session identity.
   * @returns {void}
   * @throws {GatewayError} 409 `subagent_read_only` for subagent children.
   */
  ensureWritableSession(sessionId) {
    const row = this.store.session(sessionId)
    if (row !== undefined && row.origin === 'subagent') {
      throw new GatewayError(409, 'subagent_read_only', '子代理会话只能查看')
    }
  }

  /**
   * `GET /sessions/{id}/context` — live context usage (§2.9).
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleSessionContext(_req, res, sessionId) {
    sendJson(res, 200, { context: await this.sessions.contextOf(sessionId) })
  }

  /**
   * `GET /sessions/{id}/composer` — command and skill catalog (§2.10).
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleComposer(_req, res, sessionId) {
    sendJson(res, 200, await this.sessions.composerCatalog(sessionId))
  }

  /**
   * `POST /sessions/{id}/commands` — admit one slash-command line (§2.11).
   *
   * The Host execution is asynchronous (compaction can take minutes), so the
   * response only reports admission; outcome arrives through transcript notices.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleCommand(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 64 * 1024)
    const result = await this.sessions.executeCommandLine(sessionId, body?.line)
    sendJson(res, result.ok === true ? 202 : 200, result)
  }

  /**
   * `POST /sessions/{id}/messages` prompt admission.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleMessagesPost(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 32 * 1024 * 1024)
    const text = typeof body?.text === 'string' ? body.text : ''
    const attachmentIds = Array.isArray(body?.attachmentIds) ? body.attachmentIds.map(String) : []
    const mode = body?.mode === 'interrupt' ? 'interrupt' : 'queue'
    if (text.trim() === '' && attachmentIds.length === 0) {
      throw new GatewayError(400, 'invalid_request', 'a message needs text or an attachment')
    }
    if (text.length > MAX_MESSAGE_CHARS) {
      throw new GatewayError(400, 'invalid_request', `message text must be at most ${MAX_MESSAGE_CHARS} characters`)
    }
    const requestId = typeof body?.requestId === 'string' && body.requestId !== ''
      ? body.requestId
      : `r_${crypto.randomUUID()}`
    /** @type {object[]} */
    const content = []
    if (text.trim() !== '') content.push({ type: 'text', text })
    for (const attachmentId of attachmentIds) {
      const upload = this.uploads.get(attachmentId)
      const data = this.uploads.read(attachmentId)
      if (upload === undefined || data === undefined) {
        throw new GatewayError(400, 'invalid_request', `unknown attachment "${attachmentId}"`)
      }
      if (upload.kind === 'image') {
        const mediaType = IMAGE_MEDIA_TYPES.includes(upload.mime) ? upload.mime : imageMediaTypeOf(upload.name)
        if (mediaType === undefined) throw new GatewayError(400, 'invalid_request', 'unsupported image type')
        content.push({ type: 'image', mediaType, data: data.toString('base64'), name: upload.name })
      } else {
        const receipt = await this.bridge.uploadFileStream({
          sessionId,
          name: upload.name,
          data: (async function* stream() {
            yield data
          })(),
          signal: AbortSignal.timeout(60_000),
        })
        content.push({ type: 'file', receiptId: String(receipt?.receiptId ?? '') })
      }
    }
    if (mode === 'interrupt') {
      try {
        await this.bridge.cancel(sessionId, AbortSignal.timeout(15_000))
      } catch (error) {
        const code = String(error?.code ?? '')
        if (!code.includes('not-found')) this.log('warn', `[dsh-remote] interrupt cancel failed: ${String(error)}`)
      }
      await this.waitForIdle(sessionId, 8000)
    }
    await this.bridge.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content,
    }, AbortSignal.timeout(60_000))
    this.live.scheduleSession(sessionId)
    this.live.scheduleList()
    sendJson(res, 202, { ok: true, messageId: `m_${requestId}`, mode })
  }

  /**
   * Poll until one session reports no running turn, bounded by a deadline.
   * @param {string} sessionId Session identity.
   * @param {number} budgetMs maximum wait.
   * @returns {Promise<void>} resolves at idle or deadline.
   */
  async waitForIdle(sessionId, budgetMs) {
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline) {
      try {
        const state = await this.bridge.sessionState(sessionId, AbortSignal.timeout(2000))
        if (state?.running !== true) return
      } catch {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
  }

  /**
   * `POST /sessions/{id}/cancel`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleCancel(_req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    await this.bridge.cancel(sessionId, AbortSignal.timeout(15_000))
    this.live.scheduleSession(sessionId)
    sendJson(res, 200, { ok: true })
  }

  /**
   * `POST /sessions/{id}/title`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleTitle(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 16 * 1024)
    const title = typeof body?.title === 'string' ? body.title.trim() : ''
    if (title === '') throw new GatewayError(400, 'invalid_request', 'title must be a non-empty string')
    const renamed = await this.bridge.rename(sessionId, title)
    this.store.setTitle(sessionId, renamed?.title ?? title)
    this.live.scheduleList()
    this.live.scheduleSession(sessionId)
    sendJson(res, 200, { ok: true, title: renamed?.title ?? title })
  }

  /**
   * `POST /sessions/{id}/pinned`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handlePinned(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 8 * 1024)
    if (body?.pinned === true) await this.bridge.pinSession(sessionId)
    else await this.bridge.unpinSession(sessionId)
    this.live.scheduleList()
    sendJson(res, 200, { ok: true })
  }

  /**
   * `POST /sessions/{id}/archived`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleArchived(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 8 * 1024)
    if (body?.archived === true) await this.bridge.archiveSession(sessionId, { stopActivity: true })
    else await this.bridge.unarchiveSession(sessionId)
    this.live.scheduleList()
    this.live.scheduleSession(sessionId)
    sendJson(res, 200, { ok: true })
  }

  /**
   * `POST /sessions/{id}/model`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleModel(req, res, sessionId) {
    this.requireRemoteControl()
    this.ensureWritableSession(sessionId)
    const body = await this.jsonBody(req, 16 * 1024)
    if (typeof body?.provider !== 'string' || typeof body?.model !== 'string') {
      throw new GatewayError(400, 'invalid_request', 'provider and model are required')
    }
    const selected = await this.bridge.selectModel({
      sessionId,
      provider: body.provider,
      model: body.model,
      ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
    })
    this.store.setModel(sessionId, selected?.selected ?? {
      provider: body.provider,
      model: body.model,
      ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
    })
    this.live.scheduleList()
    this.live.scheduleSession(sessionId)
    sendJson(res, 200, { ok: true })
  }

  /**
   * `POST /watch` subscription.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleWatch(req, res) {
    const body = await this.jsonBody(req, 256 * 1024)
    const sessionIds = Array.isArray(body?.sessionIds) ? body.sessionIds.filter((id) => typeof id === 'string') : []
    const watching = this.live.setWatch(sessionIds)
    for (const connection of this.sse.connections) connection.watching = new Set(watching)
    sendJson(res, 200, { ok: true, watching })
    for (const connection of this.sse.connections) {
      for (const sessionId of watching) {
        void this.pushWatchBaseline(connection, sessionId)
      }
    }
  }

  /**
   * Push one watched session's snapshot to one connection as soon as it exists.
   * @param {import('./sse.js').SseConnection} connection connection.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after the push attempt.
   */
  async pushWatchBaseline(connection, sessionId) {
    const cache = this.store.transcript(sessionId)
    if (cache.loaded) {
      const folded = this.sessions.fold(sessionId, cache.events)
      this.sendSse(connection, 'transcript', {
        sessionId,
        items: folded.items,
        revision: cache.revision,
        hasMore: cache.hasMore,
        oldestSeq: folded.items.length > 0 ? Number(folded.items[0].seq) : 0,
      })
    }
    try {
      const detail = await this.sessions.buildDetail(sessionId)
      this.sendSse(connection, 'session', { rev: this.store.listRev, session: detail.session })
    } catch (error) {
      const code = String(error?.code ?? '')
      if (code !== 'not_found' && !code.includes('not-found')) {
        this.log('warn', `[dsh-remote] watch baseline for "${sessionId}" failed: ${String(error)}`)
      }
    }
  }

  /**
   * `GET /events` SSE stream.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @returns {void}
   */
  handleEvents(req, res, _url) {
    const deviceId = req.headers['x-dsh-device-id']
    const connection = this.sse.attach(req, res, {
      deviceId: typeof deviceId === 'string' ? deviceId : undefined,
      address: peerAddress(req),
    })
    connection.watching = new Set(this.live.watched)
    this.sendSse(connection, 'hello', {
      protocol: PROTOCOL_VERSION,
      rev: this.store.listRev,
      server: { name: 'DSH 远程', hostName: hostName(), version: PLUGIN_VERSION },
      startedAt: this.startedAt,
      connectionId: connection.id,
    })
    void (async () => {
      try {
        const snapshot = await this.sessions.buildList()
        this.sendSse(connection, 'sessions', snapshot)
      } catch (error) {
        this.log('warn', `[dsh-remote] opening session snapshot failed: ${String(error)}`)
      }
    })()
    res.on('close', () => {
      if (this.sse.size === 0) this.live.clearWatch()
    })
  }

  /**
   * `POST /uploads` raw-byte intake.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleUpload(req, res, url) {
    this.requireRemoteControl()
    const name = String(url.searchParams.get('name') ?? 'upload.bin').slice(0, 200)
    const kind = url.searchParams.get('kind') === 'image' ? 'image' : 'file'
    const declared = url.searchParams.get('mediaType')
    if (kind === 'image') {
      const mediaType = declared ?? imageMediaTypeOf(name)
      if (mediaType === undefined || IMAGE_MEDIA_TYPES.includes(mediaType) === false) {
        throw new GatewayError(400, 'invalid_request', 'unsupported image media type')
      }
    }
    const limit = kind === 'image' ? Math.min(MAX_IMAGE_BYTES, this.config.maxUploadBytes) : this.config.maxUploadBytes
    let buffer
    try {
      buffer = await readBody(req, limit)
    } catch (error) {
      if (error?.code === 'too_large') throw new GatewayError(413, 'invalid_request', 'upload exceeds the configured limit')
      throw new GatewayError(400, 'invalid_request', 'upload body could not be read')
    }
    if (buffer.length === 0) throw new GatewayError(400, 'invalid_request', 'upload body is empty')
    const mime = kind === 'image'
      ? String(declared ?? imageMediaTypeOf(name))
      : String(declared ?? guessMime(name))
    if (kind === 'image' && looksLikeImage(buffer, mime) === false) {
      throw new GatewayError(400, 'invalid_request', 'Unsupported or malformed image data.')
    }
    const entry = this.uploads.save({ kind, name, mime, data: buffer })
    const token = encodeURIComponent(this.state.token)
    sendJson(res, 200, {
      attachment: {
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
        ...(entry.width === undefined ? {} : { width: entry.width }),
        ...(entry.height === undefined ? {} : { height: entry.height }),
        url: `/api/v1/attachments/${entry.id}?token=${token}`,
      },
    })
  }

  /**
   * `GET /attachments/{id}`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} attachmentId attachment identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleAttachment(_req, res, attachmentId) {
    const upload = this.uploads.get(attachmentId)
    await this.files.serveAttachment(attachmentId, res, upload?.kind === 'image')
  }

  /**
   * `POST /files/resolve`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleFilesResolve(req, res) {
    const body = await this.jsonBody(req, 32 * 1024)
    const sessionId = String(body?.sessionId ?? '')
    const filePath = String(body?.path ?? '')
    if (sessionId === '' || filePath === '') throw new GatewayError(400, 'invalid_request', 'sessionId and path are required')
    sendJson(res, 200, { file: this.files.resolveFileObject(sessionId, filePath) })
  }

  /**
   * `GET /files` download.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {URL} url parsed URL.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleFilesDownload(_req, res, url) {
    const sessionId = String(url.searchParams.get('sessionId') ?? '')
    const filePath = String(url.searchParams.get('path') ?? '')
    if (sessionId === '' || filePath === '') throw new GatewayError(400, 'invalid_request', 'sessionId and path are required')
    this.files.streamWorkspaceFile(sessionId, filePath, res)
  }

  /**
   * `POST /approvals/{id}`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} approvalId protocol approval identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleApproval(req, res, approvalId) {
    this.requireRemoteControl()
    const body = await this.jsonBody(req, 8 * 1024)
    const decision = body?.decision === 'allow' ? 'allow' : body?.decision === 'deny' ? 'deny' : undefined
    if (decision === undefined) throw new GatewayError(400, 'invalid_request', 'decision must be "allow" or "deny"')
    sendJson(res, 200, this.interactions.answerApproval(approvalId, decision))
  }

  /**
   * `POST /questions/{id}`.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string} questionId protocol question identity.
   * @returns {Promise<void>} resolves after responding.
   */
  async handleQuestion(req, res, questionId) {
    this.requireRemoteControl()
    const body = await this.jsonBody(req, 128 * 1024)
    sendJson(res, 200, this.interactions.answerQuestion(questionId, body?.answers))
  }
}
