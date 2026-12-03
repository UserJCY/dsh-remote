/**
 * Configuration for the dsh-remote plugin.
 *
 * The Loader row config is untrusted input: every invalid value falls back to
 * its default instead of taking the gateway down.
 * @module dsh-remote/config
 */

/** Effective defaults for every accepted field. */
export const DEFAULTS = Object.freeze({
  /** Start the LAN gateway when DSH starts. */
  enabled: true,
  /** TCP port of the LAN gateway. */
  port: 8765,
  /** Bind host: '0.0.0.0' for the LAN, '127.0.0.1' for loopback only. */
  bind: '0.0.0.0',
  /** Maximum size of one uploaded attachment, in MiB. */
  maxUploadMb: 64,
  /** Serve the desktop "手机访问" settings panel data route on the DSH web server. */
  panel: true,
  /** Answer UDP LAN discovery probes on {@link discoveryPort}. */
  discovery: true,
  /** UDP port the phone broadcasts its discovery probe to. */
  discoveryPort: 8766,
  /** Allow the phone to run write operations (send, cancel, approvals...). */
  allowRemoteControl: true,
  /**
   * Phone transcript notice policy.
   * - `essential` (default): only explicit notices (turn errors, compaction,
   *   retries, notice-form context). Injected runtime context, the system
   *   prompt and skill catalogs are hidden, matching the desktop transcript.
   * - `all`: also render injected context rows (debugging only; leaks prompts).
   */
  notices: 'essential',
  /**
   * Phone answerer policy for desktop interactions.
   * - `auto`: take over only when a phone is connected AND no live desktop client exists.
   * - `always`: take over whenever a phone is connected.
   * - `never`: never answer; always delegate to the desktop.
   */
  approvals: 'auto',
})

/** Inclusive integer ranges. */
const INTEGER_LIMITS = Object.freeze({
  port: [1024, 65535],
  maxUploadMb: [1, 512],
  discoveryPort: [1024, 65535],
})

/** Accepted approval policies. */
const APPROVAL_POLICIES = new Set(['auto', 'always', 'never'])

/**
 * Read a boolean field.
 * @param {unknown} value raw row value.
 * @param {boolean} fallback default.
 * @returns {boolean} effective value.
 */
function readBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Read an integer inside an inclusive range.
 * @param {unknown} value raw row value.
 * @param {number} fallback default.
 * @param {number} min inclusive minimum.
 * @param {number} max inclusive maximum.
 * @returns {number} effective value.
 */
function readInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  if (value < min || value > max) return fallback
  return value
}

/**
 * Normalize one bundle row config into a complete settings record.
 * @param {unknown} raw the Loader row config (may be absent or malformed).
 * @returns {typeof DEFAULTS & { maxUploadBytes: number }} effective settings.
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const maxUploadMb = readInteger(input.maxUploadMb, DEFAULTS.maxUploadMb, ...INTEGER_LIMITS.maxUploadMb)
  return {
    enabled: readBoolean(input.enabled, DEFAULTS.enabled),
    port: readInteger(input.port, DEFAULTS.port, ...INTEGER_LIMITS.port),
    bind: input.bind === '127.0.0.1' ? '127.0.0.1' : DEFAULTS.bind,
    maxUploadMb,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    panel: readBoolean(input.panel, DEFAULTS.panel),
    discovery: readBoolean(input.discovery, DEFAULTS.discovery),
    discoveryPort: readInteger(input.discoveryPort, DEFAULTS.discoveryPort, ...INTEGER_LIMITS.discoveryPort),
    allowRemoteControl: readBoolean(input.allowRemoteControl, DEFAULTS.allowRemoteControl),
    approvals: APPROVAL_POLICIES.has(input.approvals) ? input.approvals : DEFAULTS.approvals,
    notices: input.notices === 'all' ? 'all' : 'essential',
  }
}
