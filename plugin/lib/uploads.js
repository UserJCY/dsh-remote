/**
 * Phone-upload storage.
 *
 * Bytes uploaded from the phone are kept under the plugin's own state
 * directory (never inside the DSH profile) and described by a small JSON
 * index. Images are additionally handed to DSH's attachment seam at prompt
 * time; generic files become `fileUploads` receipts at prompt time so a
 * staged receipt can never outlive its receiving Agent.
 * @module dsh-remote/uploads
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Image upload ceiling from PROTOCOL §4.1. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** Uploaded staging files are kept for this long (prompts reference them briefly). */
export const UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Maximum number of staged uploads kept on disk. */
export const MAX_UPLOADS = 500

/** Accepted image media types (version-one attachment contract). */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Read the intrinsic size of a PNG.
 * @param {Buffer} buffer png bytes.
 * @returns {{width: number, height: number} | undefined} dimensions.
 */
function pngSize(buffer) {
  if (buffer.length < 24) return undefined
  if (buffer.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * Read the intrinsic size of a GIF.
 * @param {Buffer} buffer gif bytes.
 * @returns {{width: number, height: number} | undefined} dimensions.
 */
function gifSize(buffer) {
  if (buffer.length < 10) return undefined
  if (buffer.toString('ascii', 0, 4) !== 'GIF8') return undefined
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
}

/**
 * Read the intrinsic size of a WebP (VP8/VP8L/VP8X).
 * @param {Buffer} buffer webp bytes.
 * @returns {{width: number, height: number} | undefined} dimensions.
 */
function webpSize(buffer) {
  if (buffer.length < 30) return undefined
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return undefined
  const chunk = buffer.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8L' && buffer.length >= 25) {
    const bits = buffer.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
  }
  if (chunk === 'VP8 ' && buffer.length >= 30) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
  }
  return undefined
}

/**
 * Read the intrinsic size of a JPEG by scanning its frame headers.
 * @param {Buffer} buffer jpeg bytes.
 * @returns {{width: number, height: number} | undefined} dimensions.
 */
function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return undefined
}

/** CRC-32 table for PNG chunk validation. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

/**
 * CRC-32 over one buffer (PNG chunk checksums).
 * @param {Buffer} buffer bytes.
 * @returns {number} unsigned CRC.
 */
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Whether the bytes look like a structurally decodable image of the declared type.
 *
 * DSH's attachment admission fully decodes the bytes with its image pipeline and
 * rejects malformed data with a 400 at prompt time; catching the obvious cases
 * here turns a late, confusing prompt failure into an immediate upload error.
 * @param {Buffer} buffer image bytes.
 * @param {string} mediaType declared media type.
 * @returns {boolean} structural validity.
 */
export function looksLikeImage(buffer, mediaType) {
  try {
    if (mediaType === 'image/png') {
      if (buffer.length < 45 || buffer.readUInt32BE(0) !== 0x89504e47) return false
      const ihdrLength = buffer.readUInt32BE(8)
      if (ihdrLength !== 13 || buffer.toString('ascii', 12, 16) !== 'IHDR') return false
      const expected = crc32(buffer.subarray(12, 29))
      if (buffer.readUInt32BE(29) !== expected) return false
      return buffer.includes(Buffer.from('IEND', 'ascii'))
    }
    if (mediaType === 'image/jpeg') {
      if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return false
      for (let index = buffer.length - 2; index > 2; index -= 1) {
        if (buffer[index] === 0xff && buffer[index + 1] === 0xd9) return true
      }
      return false
    }
    if (mediaType === 'image/gif') {
      if (buffer.length < 14) return false
      const header = buffer.toString('ascii', 0, 6)
      return (header === 'GIF87a' || header === 'GIF89a') && buffer[buffer.length - 1] === 0x3b
    }
    if (mediaType === 'image/webp') {
      if (buffer.length < 30) return false
      return buffer.toString('ascii', 0, 4) === 'RIFF'
        && buffer.toString('ascii', 8, 12) === 'WEBP'
        && buffer.readUInt32LE(4) + 8 <= buffer.length + 1
    }
    return false
  } catch {
    return false
  }
}

/**
 * Detect image dimensions from encoded bytes.
 * @param {Buffer} buffer image bytes.
 * @param {string} mediaType declared media type.
 * @returns {{width: number, height: number} | undefined} dimensions.
 */
export function imageDimensions(buffer, mediaType) {
  try {
    if (mediaType === 'image/png') return pngSize(buffer)
    if (mediaType === 'image/gif') return gifSize(buffer)
    if (mediaType === 'image/webp') return webpSize(buffer)
    if (mediaType === 'image/jpeg') return jpegSize(buffer)
    return pngSize(buffer) ?? jpegSize(buffer) ?? gifSize(buffer) ?? webpSize(buffer)
  } catch {
    return undefined
  }
}

/**
 * Map a file extension onto an accepted image media type.
 * @param {string} name file name.
 * @returns {string | undefined} media type.
 */
export function imageMediaTypeOf(name) {
  const lower = String(name ?? '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return undefined
}

/**
 * Persistent store for phone uploads.
 */
export class UploadStore {
  /**
   * @param {{dir: string, logger: (level: string, message: string) => void}} options storage options.
   */
  constructor(options) {
    this.dir = options.dir
    this.log = options.logger
    this.indexFile = path.join(this.dir, 'index.json')
    /** @type {Map<string, object>} */
    this.entries = new Map()
    this.load()
  }

  /** Load the index from disk, ignoring a missing/corrupt file. @returns {void} */
  load() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
    } catch (error) {
      this.log('warn', `[dsh-remote] cannot create upload directory "${this.dir}": ${String(error)}`)
      return
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'))
      for (const entry of Array.isArray(parsed) ? parsed : []) {
        if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') this.entries.set(entry.id, entry)
      }
    } catch {
      // First run or an unreadable index: start empty.
    }
    if (this.prune()) this.persist()
  }

  /**
   * Drop expired uploads and cap the store; removes their byte files too.
   * @param {number} [now] current epoch milliseconds.
   * @returns {boolean} whether anything was removed.
   */
  prune(now = Date.now()) {
    let changed = false
    for (const [id, entry] of [...this.entries]) {
      if (Number.isFinite(entry.createdAt) && now - entry.createdAt <= UPLOAD_TTL_MS) continue
      this.entries.delete(id)
      this.removeFile(id)
      changed = true
    }
    if (this.entries.size > MAX_UPLOADS) {
      const ordered = [...this.entries.values()].sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
      for (const entry of ordered.slice(MAX_UPLOADS)) {
        this.entries.delete(entry.id)
        this.removeFile(entry.id)
        changed = true
      }
    }
    return changed
  }

  /**
   * Delete one stored byte file.
   * @param {string} id attachment identity.
   * @returns {void}
   */
  removeFile(id) {
    try {
      fs.rmSync(path.join(this.dir, `${id}.bin`), { force: true })
    } catch {
      // Missing files are already clean.
    }
  }

  /** Persist the index atomically. @returns {void} */
  persist() {
    try {
      const temp = `${this.indexFile}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify([...this.entries.values()], null, 2), 'utf8')
      fs.renameSync(temp, this.indexFile)
    } catch (error) {
      this.log('warn', `[dsh-remote] cannot persist upload index: ${String(error)}`)
    }
  }

  /**
   * Store one uploaded byte buffer.
   * @param {{kind: 'image'|'file', name: string, mime: string, data: Buffer}} input upload input.
   * @returns {object} stored attachment metadata.
   */
  save(input) {
    const id = `att_${crypto.randomUUID().replace(/-/g, '')}`
    const file = path.join(this.dir, `${id}.bin`)
    fs.writeFileSync(file, input.data)
    const dimensions = input.kind === 'image' ? imageDimensions(input.data, input.mime) : undefined
    const entry = {
      id,
      kind: input.kind,
      name: input.name,
      mime: input.mime,
      size: input.data.length,
      ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
      createdAt: Date.now(),
    }
    this.entries.set(id, entry)
    if (this.prune()) {
      // prune already removed overflow files; the index write below persists state.
    }
    this.persist()
    return entry
  }

  /**
   * Read one stored upload's metadata.
   * @param {string} id attachment identity.
   * @returns {object | undefined} metadata.
   */
  get(id) {
    return this.entries.get(String(id))
  }

  /**
   * Read one stored upload's bytes.
   * @param {string} id attachment identity.
   * @returns {Buffer | undefined} bytes.
   */
  read(id) {
    const entry = this.get(id)
    if (entry === undefined) return undefined
    try {
      return fs.readFileSync(path.join(this.dir, `${entry.id}.bin`))
    } catch {
      return undefined
    }
  }
}
