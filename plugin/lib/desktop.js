/**
 * Desktop settings-panel endpoints with CORS.
 *
 * The DSH desktop shell may load the settings page from a `file://` document
 * (Electron static + IPC), where a same-origin `fetch('/dsh-remote/panel.json')`
 * cannot reach the Web GUI server. The panel therefore talks to this gateway's
 * own loopback HTTP server instead; these routes answer with an explicit CORS
 * policy and never expose the full pairing token on GET.
 *
 * Security posture:
 * - loopback peers only (checked by the gateway before dispatch);
 * - an attached `Origin` must be `null` (file://), or an http loopback origin;
 * - mutations additionally require `X-Dsh-Panel: 1` (a non-simple header, so a
 *   cross-site browser form cannot send it without a preflight).
 * @module dsh-remote/desktop
 */

/** Origins that may read the panel from a browser document. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * Custom schemes the DSH desktop shell serves its renderer from.
 *
 * The Electron shell loads plugin bundles over `dsh-app://app/...`, so a panel
 * document may run at that origin instead of an http loopback one. The request
 * still has to arrive over loopback and every mutation still needs the
 * non-simple `X-Dsh-Panel: 1` header, so admitting the shell's own scheme does
 * not widen the security boundary (a local process can call loopback directly
 * regardless of CORS).
 */
const DESKTOP_SCHEMES = new Set(['dsh-app:'])

/** CORS allow-list headers echoed on every panel response. */
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'content-type,x-dsh-panel,x-requested-with',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
})

/**
 * Whether one `Origin` header value is an allowed panel document origin.
 * @param {string | undefined} origin request origin.
 * @returns {boolean} allowed state.
 */
export function isAllowedPanelOrigin(origin) {
  if (origin === undefined || origin === '') return true
  if (origin === 'null') return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (DESKTOP_SCHEMES.has(parsed.protocol)) return parsed.hostname !== ''
  // URL.protocol keeps its trailing colon ('http:'), not 'http'.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return LOOPBACK_HOSTS.has(parsed.hostname)
}

/**
 * Panel data + mutation endpoints.
 */
export class DesktopPanelService {
  /**
   * @param {object} options wiring.
   * @param {object} options.state gateway persistent state.
   * @param {() => object} options.snapshot builds the shared panel snapshot (tokenShort only).
   * @param {() => Promise<object>} options.regenerateToken rotates the pairing token.
   * @param {(deviceId: string) => boolean} options.removeDevice drops one paired device.
   * @param {(enabled: boolean) => Promise<object>} options.setEnabled persists the enabled flag.
   * @param {(level: string, message: string) => void} options.logger log sink.
   */
  constructor(options) {
    this.state = options.state
    this.snapshot = options.snapshot
    this.regenerateToken = options.regenerateToken
    this.removeDevice = options.removeDevice
    this.setEnabled = options.setEnabled
    this.log = options.logger
  }

  /**
   * Write the CORS headers for one request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string | undefined} origin request origin.
   * @returns {void}
   */
  applyCors(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin === undefined || origin === '' ? '*' : origin)
    res.setHeader('Vary', 'Origin')
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value)
  }

  /**
   * Send one JSON panel response with CORS.
   * @param {import('node:http').ServerResponse} res response.
   * @param {string | undefined} origin request origin.
   * @param {number} status HTTP status.
   * @param {unknown} body JSON payload.
   * @returns {void}
   */
  send(res, origin, status, body) {
    const payload = JSON.stringify(body)
    this.applyCors(res, origin)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
    })
    res.end(payload)
  }

  /**
   * Dispatch one `/api/v1/desktop/panel` request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {() => Promise<unknown>} readJson body reader.
   * @returns {Promise<boolean>} whether the request was handled.
   */
  async handle(req, res, readJson) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    if (!isAllowedPanelOrigin(origin)) {
      this.send(res, undefined, 403, { error: { code: 'unauthorized', message: 'origin is not allowed', details: null } })
      return true
    }
    if (req.method === 'OPTIONS') {
      this.applyCors(res, origin)
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return true
    }
    if (req.method === 'GET') {
      this.send(res, origin, 200, this.snapshot())
      return true
    }
    if (req.method !== 'POST') {
      this.send(res, origin, 405, { error: { code: 'invalid_request', message: 'method not allowed', details: null } })
      return true
    }
    if (String(req.headers['x-dsh-panel'] ?? '') !== '1') {
      this.send(res, origin, 403, { error: { code: 'unauthorized', message: 'missing X-Dsh-Panel header', details: null } })
      return true
    }
    let body
    try {
      body = await readJson()
    } catch {
      this.send(res, origin, 400, { error: { code: 'invalid_request', message: 'invalid JSON body', details: null } })
      return true
    }
    const action = body !== null && typeof body === 'object' ? body.action : undefined
    if (action === 'regenerateToken') {
      const result = await this.regenerateToken()
      this.send(res, origin, 200, { ok: true, tokenShort: result.tokenShort, qrPayload: result.qrPayload })
      return true
    }
    if (action === 'revealToken') {
      this.send(res, origin, 200, { ok: true, token: this.state.token })
      return true
    }
    if (action === 'removeDevice') {
      const removed = this.removeDevice(String(body.deviceId ?? ''))
      this.send(res, origin, 200, { ok: removed })
      return true
    }
    if (action === 'setEnabled') {
      const result = await this.setEnabled(body.enabled === true)
      this.send(res, origin, 200, { ok: true, ...result })
      return true
    }
    this.send(res, origin, 400, { error: { code: 'invalid_request', message: `unknown action: ${String(action)}`, details: null } })
    return true
  }
}
