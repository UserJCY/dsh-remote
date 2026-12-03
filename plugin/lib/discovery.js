/**
 * UDP LAN discovery service.
 *
 * The phone cannot always guess the host's current LAN address (dual-band
 * routers, multiple adapters, changing DHCP leases), so the gateway answers a
 * fixed, secret-free discovery probe on UDP 8766:
 *
 *   request (ASCII): `DSH-REMOTE-DISCOVER/1`
 *   reply   (JSON):  {"protocol":1,"name":"dsh-remote","version":"0.1.0",
 *                     "hostName":"JERRY-PC","urls":["http://192.168.0.133:8765"]}
 *
 * The probe carries no token and the reply carries no secret, so a hostile LAN
 * peer learns nothing beyond what mDNS would expose. Anything that is not the
 * exact probe is ignored; failures are logged and never take the gateway down.
 * @module dsh-remote/discovery
 */
import dgram from 'node:dgram'

/** UDP port the phone broadcasts to. */
export const DISCOVERY_PORT = 8766

/** Exact ASCII payload a phone sends. */
export const DISCOVERY_REQUEST = 'DSH-REMOTE-DISCOVER/1'

/** Hard cap for an accepted datagram (the request is ~19 bytes). */
export const DISCOVERY_MAX_DATAGRAM = 64 * 1024

/**
 * Whether one datagram is a valid discovery probe.
 * @param {Buffer} message received bytes.
 * @returns {boolean} probe state.
 */
export function isDiscoveryRequest(message) {
  if (!Buffer.isBuffer(message) || message.length === 0 || message.length > DISCOVERY_MAX_DATAGRAM) return false
  const text = message.toString('ascii').replace(/[\r\n\0]+$/, '')
  return text === DISCOVERY_REQUEST
}

/**
 * Build the JSON reply for one discovery probe.
 * @param {{protocol: number, version: string, hostName: string, urls: string[]}} context reply context.
 * @returns {string} reply JSON.
 */
export function buildDiscoveryReply(context) {
  return JSON.stringify({
    protocol: Number(context.protocol),
    name: 'dsh-remote',
    version: String(context.version),
    hostName: String(context.hostName),
    urls: Array.isArray(context.urls) ? context.urls.map(String) : [],
  })
}

/**
 * One UDP socket answering discovery probes.
 */
export class DiscoveryService {
  /**
   * @param {object} options wiring.
   * @param {number} [options.port] UDP port; 0 picks an ephemeral one (tests).
   * @param {() => string[]} options.urls current LAN base URLs.
   * @param {() => {hostName: string, version: string, protocol: number}} options.identity host identity.
   * @param {(level: string, message: string) => void} options.logger log sink.
   */
  constructor(options) {
    this.port = Number.isInteger(options.port) ? options.port : DISCOVERY_PORT
    this.urls = options.urls
    this.identity = options.identity
    this.log = options.logger
    /** @type {import('node:dgram').Socket | undefined} */
    this.socket = undefined
    this.started = false
    this.disposed = false
  }

  /** @returns {boolean} running state. */
  get active() {
    return this.started
  }

  /**
   * Bind the UDP socket. Never throws: a busy port or socket error is logged
   * and reported as `started: false` so the HTTP gateway keeps running.
   * @returns {Promise<{started: boolean, port: number | undefined}>} start result.
   */
  async start() {
    if (this.started || this.disposed) return { started: this.started, port: this.started ? this.port : undefined }
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.socket = socket
    socket.on('error', (error) => {
      this.log('warn', `[dsh-remote] discovery socket error: ${String(error)}`)
      this.closeSocket()
    })
    socket.on('message', (message, remote) => {
      try {
        if (this.disposed) return
        if (!isDiscoveryRequest(message)) return
        const context = { ...this.identity(), urls: this.urls() }
        const reply = Buffer.from(buildDiscoveryReply(context), 'utf8')
        socket.send(reply, remote.port, remote.address, (error) => {
          if (error !== null && error !== undefined) {
            this.log('warn', `[dsh-remote] discovery reply to ${remote.address}:${remote.port} failed: ${String(error)}`)
          }
        })
      } catch (error) {
        this.log('warn', `[dsh-remote] discovery handler failed: ${String(error)}`)
      }
    })
    const result = await new Promise((resolve) => {
      const onError = (error) => {
        socket.off('listening', onListening)
        this.log('warn', `[dsh-remote] UDP discovery disabled (port ${this.port}): ${String(error)}`)
        this.closeSocket()
        resolve({ started: false, port: undefined })
      }
      const onListening = () => {
        socket.off('error', onError)
        try {
          if (typeof socket.unref === 'function') socket.unref()
          this.port = socket.address().port
          this.started = true
          this.log('info', `[dsh-remote] UDP discovery listening on 0.0.0.0:${this.port}`)
        } catch (error) {
          this.log('warn', `[dsh-remote] discovery socket address read failed: ${String(error)}`)
        }
        resolve({ started: this.started, port: this.port })
      }
      socket.once('error', onError)
      socket.once('listening', onListening)
      try {
        socket.bind({ port: this.port, address: '0.0.0.0', exclusive: false })
      } catch (error) {
        onError(error)
      }
    })
    return result
  }

  /** Close the UDP socket (idempotent). @returns {void} */
  closeSocket() {
    const socket = this.socket
    this.socket = undefined
    this.started = false
    if (socket === undefined) return
    try {
      socket.close()
    } catch {
      // Already closed.
    }
  }

  /** Stop discovery; called from the plugin effect disposer. @returns {void} */
  dispose() {
    this.disposed = true
    this.closeSocket()
  }
}
