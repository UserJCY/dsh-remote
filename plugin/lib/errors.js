/**
 * Error vocabulary shared by the gateway modules.
 *
 * The DSH Host services throw typed `RemoteError`s whose `code` is a closed
 * vocabulary; the gateway maps those onto the protocol's HTTP error envelope.
 * @module dsh-remote/errors
 */

/**
 * One gateway-owned failure: HTTP status, protocol error code and message.
 */
export class GatewayError extends Error {
  /**
   * @param {number} status HTTP status code.
   * @param {string} code protocol error code (`unauthorized`, `not_found`, ...).
   * @param {string} message human readable message.
   * @param {unknown} [details] optional structured details.
   */
  constructor(status, code, message, details = null) {
    super(message)
    this.name = 'GatewayError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** Host RPC failure code → [HTTP status, protocol error code]. */
const RPC_ERROR_MAP = Object.freeze({
  'session/not-found': [404, 'not_found'],
  'subagent/not-found': [404, 'not_found'],
  'gateway/bad-request': [400, 'invalid_request'],
  'gateway/cancelled': [409, 'conflict'],
  'gateway/internal': [500, 'internal'],
  'session/invalid-time-zone': [400, 'invalid_request'],
  'session/queue-item-not-found': [404, 'not_found'],
  'session/steer-unavailable': [409, 'conflict'],
  'session/model-unavailable': [409, 'conflict'],
  'model-unavailable': [409, 'conflict'],
  'session/agent-busy': [409, 'conflict'],
  'session/attachment-invalid': [400, 'invalid_request'],
  'session/provider-models-unavailable': [503, 'unavailable'],
  'session/provider-credentials-unavailable': [503, 'unavailable'],
  'session/migration-required': [409, 'conflict'],
  'session/projections-unavailable': [503, 'unavailable'],
  'workspace-not-found': [404, 'not_found'],
  'workspace-invalid-path': [400, 'invalid_request'],
  'workspace-name-conflict': [409, 'conflict'],
  'workspace-move-invalid': [400, 'invalid_request'],
  'workspace-attach-failed': [500, 'internal'],
  'workspace/session-active': [409, 'conflict'],
  'gateway/unsupported': [426, 'unsupported'],
})

/**
 * Read a structured RPC error code from a thrown value.
 * @param {unknown} error thrown value.
 * @returns {string | undefined} the code when present.
 */
function rpcCodeOf(error) {
  if (error === null || typeof error !== 'object') return undefined
  const code = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : undefined
}

/**
 * Map any thrown value onto a {@link GatewayError}.
 * @param {unknown} error thrown value from a Host service call.
 * @returns {GatewayError} the protocol-facing error.
 */
export function toGatewayError(error) {
  if (error instanceof GatewayError) return error
  const code = rpcCodeOf(error)
  if (code !== undefined) {
    const mapped = RPC_ERROR_MAP[code]
    if (mapped !== undefined) {
      const message = error instanceof Error && error.message !== '' ? error.message : code
      return new GatewayError(mapped[0], mapped[1], message, { hostCode: code })
    }
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new GatewayError(409, 'conflict', 'operation was cancelled')
  }
  const message = error instanceof Error && error.message !== '' ? error.message : String(error)
  return new GatewayError(500, 'internal', message)
}
