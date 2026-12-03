/**
 * LAN address discovery for the pairing QR and the desktop panel.
 * @module dsh-remote/net
 */
import os from 'node:os'

/** Interface-name fragments that usually point at virtual adapters. */
const VIRTUAL_INTERFACE = /vmware|virtualbox|vbox|hyper-v|vethernet|npcap|loopback|tap|tun|wsl|docker|vpn|zerotier|tailscale|bluetooth/i

/** Interface-name fragments that usually point at the real LAN link. */
const LAN_INTERFACE = /wi-?fi|wlan|ethernet|以太网|无线/i

/**
 * Whether an IPv4 address is an RFC 3927 link-local (169.254/16) address.
 * @param {string} address dotted IPv4.
 * @returns {boolean} link-local state.
 */
export function isLinkLocalIpv4(address) {
  return address.startsWith('169.254.')
}

/**
 * Whether an IPv4 address is a private (RFC1918) address.
 * @param {string} address dotted IPv4.
 * @returns {boolean} true for 10/8, 172.16/12, 192.168/16, 169.254/16.
 */
function isPrivateIpv4(address) {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  if (parts[0] === 10) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  if (parts[0] === 169 && parts[1] === 254) return true
  return false
}

/**
 * Rank candidate addresses so the phone gets the most likely one first.
 * @param {{address: string, iface: string, virtual: boolean, private: boolean}} candidate candidate.
 * @returns {number} higher is better.
 */
function rank(candidate) {
  let score = 0
  if (candidate.private) score += 100
  if (!candidate.virtual) score += 50
  if (LAN_INTERFACE.test(candidate.iface)) score += 30
  if (candidate.address.startsWith('192.168.')) score += 5
  return score
}

/**
 * List this machine's candidate LAN IPv4 addresses, best first.
 * @returns {Array<{address: string, iface: string, virtual: boolean, private: boolean}>} candidates.
 */
export function listLanAddresses() {
  /** @type {Array<{address: string, iface: string, virtual: boolean, private: boolean}>} */
  const candidates = []
  const interfaces = os.networkInterfaces()
  for (const [iface, entries] of Object.entries(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      const family = typeof entry.family === 'number' ? entry.family : entry.family
      if (family !== 'IPv4' && family !== 4) continue
      if (entry.internal) continue
      candidates.push({
        address: entry.address,
        iface,
        virtual: VIRTUAL_INTERFACE.test(iface),
        private: isPrivateIpv4(entry.address),
      })
    }
  }
  candidates.sort((left, right) => rank(right) - rank(left))
  return candidates
}

/**
 * Build the candidate base URLs for one bound host.
 * @param {number} boundPort listening TCP port.
 * @param {string} bindHost bind host ('0.0.0.0' or '127.0.0.1').
 * @returns {string[]} base URLs, best first.
 */
export function listBaseUrls(boundPort, bindHost) {
  if (bindHost === '127.0.0.1') return [`http://127.0.0.1:${boundPort}`]
  const urls = listLanAddresses().map((candidate) => `http://${candidate.address}:${boundPort}`)
  if (urls.length === 0) urls.push(`http://127.0.0.1:${boundPort}`)
  return urls
}

/**
 * Ordered LAN addresses worth handing to a phone.
 *
 * Phones can only reach a real LAN interface, so loopback, virtual adapters
 * (VMware/Hyper-V/WSL/VPN) and 169.254 link-local addresses are ranked out.
 * The fallback chain is intentionally non-empty: a machine whose only address
 * looks virtual still advertises it rather than advertising nothing.
 * @returns {Array<{address: string, iface: string, virtual: boolean, private: boolean}>} candidates, best first.
 */
export function shareAddresses() {
  const candidates = listLanAddresses()
  const linkLocalFree = candidates.filter((candidate) => isLinkLocalIpv4(candidate.address) === false)
  const physicalPrivate = linkLocalFree.filter((candidate) => candidate.private && candidate.virtual === false)
  const privateOnly = linkLocalFree.filter((candidate) => candidate.private)
  return physicalPrivate.length > 0
    ? physicalPrivate
    : privateOnly.length > 0
      ? privateOnly
      : linkLocalFree.length > 0
        ? linkLocalFree
        : candidates
}

/**
 * Pairing URLs for every reachable LAN address, best first.
 * @param {number} boundPort listening TCP port.
 * @param {string} bindHost bind host ('0.0.0.0' or '127.0.0.1').
 * @returns {string[]} base URLs; a single loopback URL when bound to loopback.
 */
export function listShareUrls(boundPort, bindHost) {
  if (bindHost === '127.0.0.1') return [`http://127.0.0.1:${boundPort}`]
  const urls = shareAddresses().map((candidate) => `http://${candidate.address}:${boundPort}`)
  return urls.length > 0 ? [...new Set(urls)] : [`http://127.0.0.1:${boundPort}`]
}

/**
 * Host name for display in the pairing payload.
 * @returns {string} computer name.
 */
export function hostName() {
  return os.hostname()
}
