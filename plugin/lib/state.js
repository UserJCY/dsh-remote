/**
 * Persistent gateway state: pairing token and the devices that used it.
 *
 * Stored as one atomic JSON file under the DSH home so a DSH restart keeps the
 * phone paired. The file is plugin-owned data, never profile configuration.
 *
 * Device-table hygiene: browser smoke tests and desktop clients must not be
 * able to pollute the panel's paired-device list, so only explicit
 * `POST /devices` registrations from a phone platform with a real device id and
 * a phone-like name are recorded; the table expires after 30 days and is
 * capped at 20 rows (least-recently-active evicted first).
 * @module dsh-remote/state
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Current state-file schema version. */
const STATE_VERSION = 1

/** Maximum paired-device rows kept in the state file and panel. */
export const MAX_DEVICES = 20

/** Devices not seen for this long are dropped. */
export const DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Platforms that may register as a paired phone. */
const PHONE_PLATFORMS = new Set(['android', 'ios'])

/** Names that identify a desktop/headless browser rather than a phone. */
const REJECTED_DEVICE_NAMES = new Set([
  'win32',
  'win64',
  'windows',
  'macintosh',
  'macos',
  'linux',
  'browser',
  'chrome',
  'chromium',
  'headlesschrome',
  'headless chrome',
  'headless',
  'firefox',
  'safari',
  'edg',
  'edge',
  '浏览器',
  '网页',
  'unknown',
  '未知',
  'test',
  'selftest',
])

/**
 * Resolve the DSH home directory the same way the harness does.
 * @returns {string} absolute DSH home path.
 */
function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv)
  return path.join(os.homedir(), '.dsh')
}

/**
 * Plugin-owned state directory.
 * @returns {string} absolute path.
 */
export function resolveStateDir() {
  return path.join(resolveDshHome(), 'dsh-remote')
}

/**
 * Generate a pairing token.
 * @returns {string} 256-bit token, lowercase hex.
 */
function createToken() {
  return crypto.randomBytes(32).toString('hex')
}

/**
 * Sanitize a device name into valid, printable UTF-16.
 * @param {unknown} value raw name.
 * @returns {string} sanitized name (possibly empty).
 */
function sanitizeDeviceName(value) {
  if (typeof value !== 'string') return ''
  let name = value
  if (typeof name.toWellFormed === 'function') name = name.toWellFormed()
  name = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return name.slice(0, 80)
}

/**
 * Whether a device name looks like a desktop/headless browser.
 * @param {string} name sanitized name.
 * @returns {boolean} rejected state.
 */
function isRejectedDeviceName(name) {
  const normalized = name.trim().toLowerCase()
  if (normalized === '') return true
  if (REJECTED_DEVICE_NAMES.has(normalized)) return true
  return /headless|puppeteer|playwright|electron|headlesschrome/.test(normalized)
}

/**
 * Prune one device list in place (expired first, then cap by recency).
 * @param {object[]} devices device records.
 * @param {number} now current epoch milliseconds.
 * @returns {boolean} whether anything was removed.
 */
export function pruneDevices(devices, now = Date.now()) {
  const before = devices.length
  const fresh = devices.filter((entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.lastSeenAt) && now - entry.lastSeenAt <= DEVICE_TTL_MS)
  fresh.sort((left, right) => (right.lastSeenAt ?? 0) - (left.lastSeenAt ?? 0))
  const kept = fresh.slice(0, MAX_DEVICES)
  devices.length = 0
  devices.push(...kept)
  return devices.length !== before
}

/**
 * Load the state file, creating it with a fresh token on first use.
 */
export class StateStore {
  /**
   * @param {string} [dir] state directory; defaults to `<DSH_HOME>/dsh-remote`.
   */
  constructor(dir = resolveStateDir()) {
    this.dir = dir
    this.file = path.join(dir, 'state.json')
    /** @type {{version: number, token: string, createdAt: number, updatedAt: number, devices: Array<object>}} */
    this.data = { version: STATE_VERSION, token: '', createdAt: 0, updatedAt: 0, devices: [] }
    /** @type {number} last in-memory activity write wall-clock, used to throttle saves. */
    this.lastActivitySave = 0
  }

  /** Load the state from disk (or create it). */
  load() {
    fs.mkdirSync(this.dir, { recursive: true })
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch {
      parsed = undefined
    }
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.token !== 'string' || parsed.token.length < 32) {
      const token = createToken()
      const now = Date.now()
      this.data = { version: STATE_VERSION, token, createdAt: now, updatedAt: now, devices: [] }
      this.save()
      return this
    }
    this.data = {
      version: STATE_VERSION,
      token: parsed.token,
      createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : Date.now(),
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now(),
      devices: Array.isArray(parsed.devices) ? parsed.devices.filter((entry) => entry !== null && typeof entry === 'object') : [],
    }
    if (pruneDevices(this.data.devices)) this.save()
    return this
  }

  /** Persist the state atomically, pruning the device table first. */
  save() {
    pruneDevices(this.data.devices)
    this.data.updatedAt = Date.now()
    fs.mkdirSync(this.dir, { recursive: true })
    const temp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8')
    fs.renameSync(temp, this.file)
  }

  /** @returns {string} current pairing token. */
  get token() {
    return this.data.token
  }

  /** Replace the pairing token; every previously paired device must rescan. */
  regenerateToken() {
    this.data.token = createToken()
    this.data.devices = []
    this.save()
    return this.data.token
  }

  /**
   * Record (or refresh) one paired phone.
   *
   * Browser/desktop smoke tests must not appear in the panel, so registration
   * is strict: a real device id, a phone platform, and a phone-like name are
   * all required. Invalid registrations are ignored (the caller still answers
   * `200 {ok:true}` so a client cannot probe the policy).
   * @param {{id: string, name?: string, platform?: string, address?: string}} device device identity.
   * @returns {object | undefined} stored device record, or undefined when rejected.
   */
  touchDevice(device) {
    if (typeof device?.id !== 'string' || device.id === '') return undefined
    const platform = typeof device.platform === 'string' ? device.platform.trim().toLowerCase() : ''
    if (!PHONE_PLATFORMS.has(platform)) return undefined
    const name = sanitizeDeviceName(device.name)
    if (isRejectedDeviceName(name)) return undefined
    const now = Date.now()
    const existing = this.data.devices.find((entry) => entry.id === device.id)
    const record = {
      id: device.id.slice(0, 64),
      name: name.length > 0 ? name : existing?.name ?? '手机',
      platform,
      address: typeof device.address === 'string' ? device.address.slice(0, 64) : existing?.address,
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
    }
    this.data.devices = this.data.devices.filter((entry) => entry.id !== record.id)
    this.data.devices.push(record)
    pruneDevices(this.data.devices)
    this.save()
    return record
  }

  /**
   * Refresh activity for an already registered device (never creates a row).
   * Saves at most once every 30 seconds per device to avoid disk churn from
   * per-request device headers.
   * @param {string} deviceId device identity.
   * @param {string} [address] peer address.
   * @returns {boolean} whether a known device was refreshed.
   */
  touchActivity(deviceId, address) {
    if (typeof deviceId !== 'string' || deviceId === '') return false
    const record = this.data.devices.find((entry) => entry.id === deviceId)
    if (record === undefined) return false
    const now = Date.now()
    record.lastSeenAt = now
    if (typeof address === 'string' && address !== '') record.address = address.slice(0, 64)
    if (now - this.lastActivitySave >= 30_000) {
      this.lastActivitySave = now
      this.save()
    }
    return true
  }

  /**
   * Remove one paired device.
   * @param {string} deviceId device id.
   * @returns {boolean} whether a record was removed.
   */
  removeDevice(deviceId) {
    const before = this.data.devices.length
    this.data.devices = this.data.devices.filter((entry) => entry.id !== deviceId)
    if (this.data.devices.length === before) return false
    this.save()
    return true
  }
}
