/**
 * Minimal HTTP helpers for the LAN gateway (zero runtime dependencies).
 * @module dsh-remote/http
 */
import fs from 'node:fs'
import path from 'node:path'

/** Extension → content type. */
const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
})

/**
 * Content type for one file path.
 * @param {string} filePath file path.
 * @returns {string} content type.
 */
export function contentTypeOf(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Send a JSON response.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {unknown} body JSON body.
 * @returns {void}
 */
export function sendJson(res, status, body) {
  if (res.headersSent) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * Send a protocol error envelope.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {string} code stable error code.
 * @param {string} message human readable message.
 * @returns {void}
 */
export function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message, details: null } })
}

/**
 * Send a plain text response.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {string} text body text.
 * @param {Record<string, string>} [headers] extra headers.
 * @returns {void}
 */
export function sendText(res, status, text, headers = {}) {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(text)
}

/**
 * Read a request body into one buffer, rejecting oversized bodies.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {number} maxBytes maximum accepted size.
 * @returns {Promise<Buffer>} body bytes.
 */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('request body too large'), { code: 'too_large' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
    req.on('aborted', () => reject(Object.assign(new Error('request aborted'), { code: 'aborted' })))
  })
}

/**
 * Read and parse a JSON body.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {number} [maxBytes] maximum accepted size.
 * @returns {Promise<unknown>} parsed JSON.
 */
export async function readJson(req, maxBytes = 2 * 1024 * 1024) {
  const buffer = await readBody(req, maxBytes)
  if (buffer.length === 0) return {}
  try {
    return JSON.parse(buffer.toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { code: 'invalid_json' })
  }
}

/**
 * Resolve a URL path inside a static root, rejecting traversal.
 * @param {string} root absolute root directory.
 * @param {string} urlPath pathname such as `/m/assets/app.js`.
 * @param {string} [prefix] path prefix to strip (e.g. `/m/`).
 * @returns {string | undefined} absolute file path when safe.
 */
export function resolveStaticPath(root, urlPath, prefix = '/m/') {
  let relative = urlPath.startsWith(prefix) ? urlPath.slice(prefix.length) : urlPath.replace(/^\//, '')
  try {
    relative = decodeURIComponent(relative)
  } catch {
    return undefined
  }
  if (relative === '' || relative.endsWith('/')) relative += 'index.html'
  const rootResolved = path.resolve(root)
  const candidate = path.resolve(rootResolved, relative)
  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) return undefined
  return candidate
}

/**
 * Serve one file from disk.
 * @param {import('node:http').IncomingMessage} req request (for range-less handling).
 * @param {import('node:http').ServerResponse} res response.
 * @param {string} filePath absolute file path.
 * @param {{ cacheSeconds?: number, spaFallback?: string }} [options] serving options.
 * @returns {boolean} whether a response was sent.
 */
export function serveFile(req, res, filePath, options = {}) {
  let stat
  try {
    stat = fs.statSync(filePath)
  } catch {
    stat = undefined
  }
  if (stat === undefined || !stat.isFile()) {
    if (options.spaFallback !== undefined) {
      try {
        const html = fs.readFileSync(options.spaFallback)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': html.length,
          'cache-control': 'no-cache',
        })
        res.end(html)
        return true
      } catch {
        return false
      }
    }
    return false
  }
  const cacheSeconds = options.cacheSeconds ?? 0
  res.writeHead(200, {
    'content-type': contentTypeOf(filePath),
    'content-length': stat.size,
    'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') {
    res.end()
    return true
  }
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res)
  return true
}

/**
 * Whether a request originates from the loopback interface.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean} true for loopback peers.
 */
export function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Remote peer address without the IPv4-mapped IPv6 prefix.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {string} peer address.
 */
export function peerAddress(req) {
  return (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '')
}

/**
 * Set one cookie header.
 * @param {import('node:http').ServerResponse} res response.
 * @param {string} name cookie name.
 * @param {string} value cookie value.
 * @param {{ maxAgeSeconds?: number, httpOnly?: boolean, sameSite?: string }} [options] cookie options.
 * @returns {void}
 */
export function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `SameSite=${options.sameSite ?? 'Lax'}`]
  if (options.httpOnly !== false) parts.push('HttpOnly')
  if (Number.isFinite(options.maxAgeSeconds)) parts.push(`Max-Age=${Math.floor(options.maxAgeSeconds)}`)
  const existing = res.getHeader('set-cookie')
  const next = existing === undefined ? [parts.join('; ')] : [...(Array.isArray(existing) ? existing : [String(existing)]), parts.join('; ')]
  res.setHeader('set-cookie', next)
}

/**
 * Read one cookie value.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {string} name cookie name.
 * @returns {string | undefined} decoded value.
 */
export function readCookie(req, name) {
  const header = req.headers.cookie
  if (typeof header !== 'string' || header === '') return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      return undefined
    }
  }
  return undefined
}
