/**
 * Server-Sent Events hub for the LAN gateway.
 *
 * The gateway pushes one SSE stream per connected client; clients use plain
 * HTTP POST for commands. Reconnect handling belongs to the client: after a
 * reconnect it performs a resync instead of replaying missed events.
 * @module dsh-remote/sse
 */
import { randomUUID } from 'node:crypto'

/**
 * One connected SSE client.
 */
export class SseConnection {
  /**
   * @param {import('node:http').ServerResponse} res the held-open response.
   * @param {{ id?: string, deviceId?: string, address?: string }} [meta] connection identity.
   */
  constructor(res, meta = {}) {
    this.id = meta.id ?? randomUUID()
    this.deviceId = meta.deviceId
    this.address = meta.address
    this.res = res
    this.closed = false
    this.watching = new Set()
    this.openedAt = Date.now()
  }

  /**
   * Write one SSE frame.
   * @param {string} event event type.
   * @param {unknown} data JSON-serializable payload.
   * @param {number} [id] optional frame id.
   * @returns {boolean} whether the frame was written.
   */
  send(event, data, id) {
    if (this.closed) return false
    try {
      const lines = []
      if (Number.isFinite(id)) lines.push(`id: ${id}`)
      lines.push(`event: ${event}`)
      lines.push(`data: ${JSON.stringify(data)}`)
      this.res.write(`${lines.join('\n')}\n\n`)
      return true
    } catch {
      this.close()
      return false
    }
  }

  /** Close the connection. @returns {void} */
  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.res.end()
    } catch {
      // The peer already went away; nothing to release.
    }
  }
}

/**
 * Registry of connected SSE clients with a shared heartbeat.
 */
export class SseHub {
  /**
   * @param {{ heartbeatMs?: number, logger?: (level: string, message: string) => void }} [options] hub options.
   */
  constructor(options = {}) {
    this.heartbeatMs = options.heartbeatMs ?? 15000
    this.logger = options.logger ?? (() => {})
    /** @type {Set<SseConnection>} */
    this.connections = new Set()
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.timer = setInterval(() => this.heartbeat(), this.heartbeatMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /**
   * Adopt a raw HTTP response as one SSE stream.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @param {{ deviceId?: string, address?: string }} [meta] connection identity.
   * @returns {SseConnection} the connection.
   */
  attach(req, res, meta = {}) {
    // A long-lived SSE stream must be exempt from any socket idle timeout: if
    // the event loop stalls past it, Node emits 'timeout' on this socket and a
    // generic server handler could destroy a healthy stream. Clear it for this
    // socket and keep the TCP pipe responsive for heartbeats.
    const socket = res.socket
    if (socket !== undefined && socket !== null) {
      if (typeof socket.setTimeout === 'function') socket.setTimeout(0)
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true)
      if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 30_000)
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    const connection = new SseConnection(res, meta)
    this.connections.add(connection)
    const drop = () => {
      connection.closed = true
      this.connections.delete(connection)
    }
    req.on('close', drop)
    req.on('error', drop)
    res.on('close', () => {
      connection.closed = true
      this.connections.delete(connection)
    })
    return connection
  }

  /** Send one heartbeat frame to every connection. @returns {void} */
  heartbeat() {
    const now = Date.now()
    for (const connection of this.connections) connection.send('ping', { at: now })
  }

  /**
   * Send one event to every connection, optionally filtered.
   * @param {string} event event name.
   * @param {unknown} data payload.
   * @param {(connection: SseConnection) => boolean} [filter] per-connection filter.
   * @returns {void}
   */
  broadcast(event, data, filter) {
    for (const connection of this.connections) {
      if (filter !== undefined && !filter(connection)) continue
      connection.send(event, data)
    }
  }

  /** @returns {number} active connection count. */
  get size() {
    return this.connections.size
  }

  /** Close every connection and stop the heartbeat. @returns {void} */
  dispose() {
    clearInterval(this.timer)
    for (const connection of this.connections) connection.close()
    this.connections.clear()
  }
}
