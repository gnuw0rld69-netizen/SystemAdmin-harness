/**
 * Typed failures raised by the Zabbix client and its tools.
 *
 * Every error message is safe to show to a model: credentials are redacted by
 * the caller before construction, and the transport layer never echoes request
 * headers.
 */

/** A request could not be delivered or its response could not be read. */
export class ZabbixTransportError extends Error {
  /**
   * @param message - safe explanation.
   * @param options - optional HTTP status and cause.
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ZabbixTransportError'
    this.code = options.code ?? 'TRANSPORT_ERROR'
    if (options.status !== undefined) this.status = options.status
  }
}

/** The Zabbix JSON-RPC response carried an `error` object. */
export class ZabbixApiError extends Error {
  /**
   * @param method - JSON-RPC method that failed.
   * @param error - the response's `error` object.
   */
  constructor(method, error) {
    const message = typeof error?.message === 'string' ? error.message : 'Zabbix API request failed'
    const data = typeof error?.data === 'string' && error.data !== '' ? ` (${error.data})` : ''
    super(`${method}: ${message}${data}`)
    this.name = 'ZabbixApiError'
    this.method = method
    this.code = typeof error?.code === 'number' ? error.code : -1
    this.data = typeof error?.data === 'string' ? error.data : undefined
  }
}

/** The response was not a JSON-RPC envelope. */
export class ZabbixProtocolError extends Error {
  /**
   * @param message - safe explanation.
   * @param options - optional HTTP status and body prefix.
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'ZabbixProtocolError'
    this.status = options.status
    this.bodyPrefix = options.bodyPrefix
  }
}
