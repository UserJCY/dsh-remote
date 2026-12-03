/**
 * Attachment serving and workspace-file download.
 *
 * Two different byte sources share the protocol's `/attachments/{id}` route:
 * - phone uploads (kept by `lib/uploads.js`);
 * - durable DSH attachments referenced by a session transcript (images read
 *   through `sessionController.attachment`, files through the attachment
 *   store).
 *
 * `/files` must never read an arbitrary host path: DSH's `workspaceFiles`
 * service deliberately applies no containment check, so the gateway builds
 * its own allowlist (session cwd + registered workspace roots) and rejects
 * UNC/device paths and symlink escapes.
 * @module dsh-remote/files
 */
import fs from 'node:fs'
import path from 'node:path'
import { GatewayError } from './errors.js'
import { guessMime } from './transcript.js'

/** Refuse to stream anything larger than this through the phone download route. */
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

/**
 * Resolve one user-supplied path against a root and verify it stays inside.
 * @param {string} root absolute root directory.
 * @param {string} candidate absolute or root-relative path.
 * @returns {string} absolute resolved host path.
 */
function resolveInside(root, candidate) {
  const absoluteRoot = path.resolve(root)
  const resolved = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(absoluteRoot, candidate)
  let realRoot
  let realTarget
  try {
    realRoot = fs.realpathSync.native(absoluteRoot)
  } catch {
    throw new GatewayError(404, 'not_found', 'the session workspace directory is missing')
  }
  try {
    realTarget = fs.realpathSync.native(resolved)
  } catch {
    throw new GatewayError(404, 'not_found', 'file not found')
  }
  const relative = path.relative(realRoot, realTarget)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new GatewayError(403, 'unauthorized', 'path escapes the workspace root')
  }
  return realTarget
}

/**
 * Reject Windows device/UNC spellings that a path join could smuggle through.
 * @param {string} value user-supplied path.
 * @returns {void}
 */
function assertPathShape(value) {
  if (value.startsWith('\\\\') || value.startsWith('//')) {
    throw new GatewayError(403, 'unauthorized', 'UNC paths are not allowed')
  }
  if (/^[a-zA-Z]:[\\/]{2}/.test(value)) {
    throw new GatewayError(403, 'unauthorized', 'device paths are not allowed')
  }
  if (value.includes('\0')) throw new GatewayError(400, 'invalid_request', 'path must not contain NUL')
}

/**
 * Guess a content type for one served attachment.
 * @param {string} name file name.
 * @param {string | undefined} declared declared mime.
 * @returns {string} content type.
 */
function mimeOf(name, declared) {
  if (typeof declared === 'string' && declared !== '') return declared
  return guessMime(name)
}

/**
 * Build one Content-Disposition header value safe for non-ASCII names.
 * @param {'inline'|'attachment'} kind disposition kind.
 * @param {string} name file name.
 * @returns {string} header value.
 */
export function contentDisposition(kind, name) {
  const fallback = String(name ?? 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name ?? 'file')}`
}

/**
 * Attachment + workspace-file byte service.
 */
export class FileService {
  /**
   * @param {object} options wiring.
   * @param {import('./bridge.js').DshBridge} options.bridge Host bridge.
   * @param {import('./store.js').GatewayStore} options.store gateway state.
   * @param {import('./uploads.js').UploadStore} options.uploads upload store.
   * @param {import('./sessions.js').SessionService} options.sessions session composition.
   * @param {(level: string, message: string) => void} options.logger log sink.
   */
  constructor(options) {
    this.bridge = options.bridge
    this.store = options.store
    this.uploads = options.uploads
    this.sessions = options.sessions
    this.log = options.logger
  }

  /**
   * Read one attachment's bytes (upload first, then DSH durable attachment).
   * @param {string} id attachment identity.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{data: Buffer, mime: string, name: string}>} attachment bytes.
   */
  async attachmentBytes(id, signal) {
    const upload = this.uploads.get(id)
    if (upload !== undefined) {
      const data = this.uploads.read(id)
      if (data === undefined) throw new GatewayError(404, 'not_found', 'attachment bytes are missing')
      return { data, mime: mimeOf(upload.name, upload.mime), name: upload.name }
    }
    const descriptor = this.store.attachment(id)
    if (descriptor === undefined) throw new GatewayError(404, 'not_found', 'attachment not found')
    try {
      if (descriptor.kind === 'image') {
        const result = await this.bridge.attachmentImage(descriptor.sessionId, descriptor.ref)
        return {
          data: Buffer.from(String(result?.data ?? ''), 'base64'),
          mime: mimeOf(descriptor.ref?.name, descriptor.ref?.mediaType),
          name: String(descriptor.ref?.name ?? `${id}.png`),
        }
      }
      const data = await this.bridge.readFileAttachment(descriptor.ref, signal)
      return { data, mime: mimeOf(descriptor.ref?.name, undefined), name: String(descriptor.ref?.name ?? id) }
    } catch (error) {
      if (error instanceof GatewayError) throw error
      throw new GatewayError(404, 'not_found', `attachment bytes are unavailable: ${String(error)}`)
    }
  }

  /**
   * Resolve the allowlisted roots for one Session.
   * @param {string} sessionId Session identity.
   * @returns {{cwd: string | undefined, roots: string[]}} roots.
   */
  rootsFor(sessionId) {
    const row = this.store.session(sessionId)
    const cwd = typeof row?.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined
    const roots = []
    if (cwd !== undefined) roots.push(cwd)
    for (const workspace of this.store.workspaces.items) {
      if (typeof workspace.path === 'string' && workspace.path !== '') roots.push(workspace.path)
    }
    const sandbox = this.bridge.sandboxWorkspaceRoot()
    if (sandbox !== undefined) roots.push(sandbox)
    return { cwd, roots: [...new Set(roots)] }
  }

  /**
   * Validate one requested workspace path against the session allowlist.
   * @param {string} sessionId Session identity.
   * @param {string} requested user-supplied path.
   * @returns {{absolute: string, size: number, name: string, mime: string}} resolved file.
   */
  resolveWorkspaceFile(sessionId, requested) {
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new GatewayError(400, 'invalid_request', 'path is required')
    }
    const value = requested.trim()
    assertPathShape(value)
    const { cwd, roots } = this.rootsFor(sessionId)
    const searchRoots = cwd === undefined ? roots : [cwd, ...roots.filter((root) => root !== cwd)]
    if (searchRoots.length === 0) {
      throw new GatewayError(403, 'unauthorized', 'this session has no workspace root to read files from')
    }
    let lastError
    for (const root of searchRoots) {
      try {
        const absolute = resolveInside(root, value)
        const stat = fs.statSync(absolute)
        if (!stat.isFile()) throw new GatewayError(404, 'not_found', 'not a regular file')
        return {
          absolute,
          size: stat.size,
          name: path.win32.basename(absolute) || path.basename(absolute),
          mime: guessMime(absolute),
        }
      } catch (error) {
        lastError = error
      }
    }
    if (lastError instanceof GatewayError) throw lastError
    throw new GatewayError(404, 'not_found', 'file not found')
  }

  /**
   * Read one workspace file fully.
   * @param {string} sessionId Session identity.
   * @param {string} requested user-supplied path.
   * @returns {{data: Buffer, name: string, mime: string, absolute: string}} file bytes.
   */
  readWorkspaceFile(sessionId, requested) {
    const resolved = this.resolveWorkspaceFile(sessionId, requested)
    if (resolved.size > MAX_DOWNLOAD_BYTES) {
      throw new GatewayError(413, 'invalid_request', 'file is larger than the gateway download limit')
    }
    try {
      return { data: fs.readFileSync(resolved.absolute), name: resolved.name, mime: resolved.mime, absolute: resolved.absolute }
    } catch {
      throw new GatewayError(404, 'not_found', 'file could not be read')
    }
  }

  /**
   * Resolve one workspace path into the protocol `file` object.
   * @param {string} sessionId Session identity.
   * @param {string} requested user-supplied path.
   * @returns {object} protocol `file` object.
   */
  resolveFileObject(sessionId, requested) {
    const resolved = this.resolveWorkspaceFile(sessionId, requested)
    return {
      name: resolved.name,
      path: resolved.absolute,
      size: resolved.size,
      mime: resolved.mime,
      downloadUrl: this.sessions.fileUrl(sessionId, resolved.absolute),
    }
  }

  /**
   * Stream one workspace file into an HTTP response.
   * @param {string} sessionId Session identity.
   * @param {string} requested user-supplied path.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {void}
   */
  streamWorkspaceFile(sessionId, requested, res) {
    const resolved = this.resolveWorkspaceFile(sessionId, requested)
    if (resolved.size > MAX_DOWNLOAD_BYTES) {
      throw new GatewayError(413, 'invalid_request', 'file is larger than the gateway download limit')
    }
    res.writeHead(200, {
      'content-type': resolved.mime,
      'content-length': resolved.size,
      'content-disposition': contentDisposition('attachment', resolved.name),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    const stream = fs.createReadStream(resolved.absolute)
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        // Header already sent; nothing else to do.
      }
    })
    stream.pipe(res)
  }

  /**
   * Serve one attachment into an HTTP response.
   * @param {string} id attachment identity.
   * @param {import('node:http').ServerResponse} res response.
   * @param {boolean} [inline] inline disposition (images) or attachment.
   * @returns {Promise<void>} resolves after the response is written.
   */
  async serveAttachment(id, res, inline = false) {
    const attachment = await this.attachmentBytes(id)
    res.writeHead(200, {
      'content-type': attachment.mime,
      'content-length': attachment.data.length,
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', attachment.name),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    })
    res.end(attachment.data)
  }
}
