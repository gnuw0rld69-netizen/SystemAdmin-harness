/**
 * Zabbix JSON-RPC client with token or legacy user-login authentication.
 *
 * The client is read-only by construction: it exposes named read helpers and a
 * `call` method, and the model-facing wrapper rejects mutating methods before
 * they reach this module.
 */

import { postJson } from './http.js'
import { ZabbixApiError, ZabbixProtocolError, ZabbixTransportError } from './errors.js'
import { redact } from './config.js'

/**
 * Normalize a Zabbix clock or item value to a finite number.
 * @param value - API value, often a string.
 * @param fallback - value used when the input is absent or invalid.
 * @returns the number.
 */
export function toNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Normalize a Zabbix boolean that may arrive as `"0"`, `"1"`, or a boolean.
 * @param value - API value.
 * @returns whether it means true.
 */
export function toBoolean(value) {
  return value === true || value === 1 || value === '1'
}

/** Read helpers grouped by API object. */
export class ZabbixClient {
  /**
   * @param config - resolved configuration from `resolveConfig`.
   * @param options - optional transport injection for tests.
   */
  constructor(config, options = {}) {
    this.config = config
    this.post = options.post ?? postJson
    this.fetchVersion = options.fetchVersion
    this.nextId = 1
    this.apiCalls = 0
    this.methods = []
    this.auth = undefined
    this.loginPromise = undefined
    this.versionCache = undefined
    this.secrets = [config.token, config.password].filter(value => typeof value === 'string' && value !== '')
  }

  /**
   * Perform one JSON-RPC call.
   * @param method - Zabbix API method.
   * @param params - method parameters.
   * @param options - optional caller cancellation.
   * @returns the `result` field.
   * @throws {ZabbixApiError} when Zabbix returns an `error` object.
   * @throws {ZabbixTransportError} when the request cannot complete.
   * @throws {ZabbixProtocolError} when the response is not JSON-RPC.
   */
  async call(method, params = {}, options = {}) {
    if (this.config.authMode === 'user-login' && this.auth === undefined && method !== 'apiinfo.version' && method !== 'user.login') {
      await this.login(options)
    }
    return this.#callOnce(method, params, options, true)
  }

  /**
   * Log in with a user name and password and retain the session id.
   * @param options - optional caller cancellation.
   * @returns the session id.
   */
  async login(options = {}) {
    if (this.loginPromise !== undefined) return this.loginPromise
    const pending = (async () => {
      const result = await this.#callOnce('user.login', {
        username: this.config.username,
        password: this.config.password,
      }, options, false)
      const session = typeof result === 'string' ? result : result?.sessionid
      if (typeof session !== 'string' || session === '') {
        throw new ZabbixProtocolError('Zabbix user.login returned no session id')
      }
      this.auth = session
      this.secrets.push(session)
      return session
    })()
    this.loginPromise = pending
    try {
      return await pending
    } finally {
      if (this.loginPromise === pending) this.loginPromise = undefined
    }
  }

  /**
   * Execute one request, optionally retrying once after a session expiry.
   * @param method - API method.
   * @param params - method parameters.
   * @param options - caller cancellation.
   * @param allowRelogin - whether an expired session may be renewed.
   * @returns the `result` field.
   */
  async #callOnce(method, params, options, allowRelogin) {
    const body = { jsonrpc: '2.0', method, params, id: this.nextId++ }
    if (this.config.authMode === 'user-login' && method !== 'user.login') {
      if (this.auth === undefined) throw new ZabbixProtocolError('Zabbix session is not established')
      body.auth = this.auth
    }
    const headers = { 'user-agent': 'dsh-zabbix-analyst/1.0' }
    // Zabbix 7.0+ rejects apiinfo.version when an authorization header is present.
    if (method !== 'apiinfo.version' && this.config.authMode === 'token' && this.config.token !== undefined) {
      headers.authorization = `Bearer ${this.config.token}`
    }
    this.apiCalls += 1
    this.methods.push(method)

    let response
    try {
      response = await this.post(this.config.apiUrl, body, {
        headers,
        timeoutMs: this.config.timeoutMs,
        signal: options.signal,
        insecureTls: this.config.insecureTls,
      })
    } catch (error) {
      if (error instanceof ZabbixTransportError) throw error
      throw new ZabbixTransportError(this.#safe(`Zabbix request failed: ${error?.message ?? error}`), {
        code: 'CONNECTION_FAILED',
        cause: error,
      })
    }

    const text = typeof response?.text === 'string' ? response.text : ''
    let payload
    try {
      payload = text === '' ? undefined : JSON.parse(text)
    } catch {
      const prefix = this.#safe(text.slice(0, 200)).replace(/\s+/gu, ' ').trim()
      throw new ZabbixProtocolError(
        `Zabbix returned non-JSON response (HTTP ${response?.status})${prefix === '' ? '' : `: ${prefix}`}`,
        { status: response?.status, bodyPrefix: prefix },
      )
    }

    if (payload?.error !== undefined) {
      const apiError = new ZabbixApiError(method, payload.error)
      if (allowRelogin && this.config.authMode === 'user-login'
        && /re-?login|session terminated|not authori[sz]ed/iu.test(apiError.message)) {
        this.auth = undefined
        await this.login(options)
        return this.#callOnce(method, params, options, false)
      }
      apiError.message = this.#safe(apiError.message)
      throw apiError
    }
    if (payload === undefined || !('result' in payload)) {
      throw new ZabbixProtocolError(`Zabbix response for ${method} has no result`, { status: response?.status })
    }
    return payload.result
  }

  /**
   * Redact credentials from a message.
   * @param text - raw message.
   * @returns the safe message.
   */
  #safe(text) {
    return redact(text, this.secrets)
  }

  /**
   * Read the server version once per client.
   * @param options - optional caller cancellation.
   * @returns the version string.
   */
  async version(options = {}) {
    if (this.versionCache === undefined) {
      this.versionCache = String(await this.call('apiinfo.version', {}, options))
    }
    return this.versionCache
  }

  /** @param params - `hostgroup.get` parameters. @param options - cancellation. @returns host groups. */
  hostGroups(params = {}, options = {}) {
    return this.call('hostgroup.get', params, options)
  }

  /** @param params - `host.get` parameters. @param options - cancellation. @returns hosts. */
  hosts(params = {}, options = {}) {
    return this.call('host.get', params, options)
  }

  /** @param params - `host.get` parameters. @param options - cancellation. @returns the host count. */
  hostCount(params = {}, options = {}) {
    return this.call('host.get', { ...params, countOutput: true }, options)
  }

  /** @param params - `problem.get` parameters. @param options - cancellation. @returns open problems. */
  problems(params = {}, options = {}) {
    return this.call('problem.get', params, options)
  }

  /** @param params - `trigger.get` parameters. @param options - cancellation. @returns triggers. */
  triggers(params = {}, options = {}) {
    return this.call('trigger.get', params, options)
  }

  /** @param params - `event.get` parameters. @param options - cancellation. @returns events. */
  events(params = {}, options = {}) {
    return this.call('event.get', params, options)
  }

  /** @param params - `item.get` parameters. @param options - cancellation. @returns items. */
  items(params = {}, options = {}) {
    return this.call('item.get', params, options)
  }

  /** @param params - `history.get` parameters. @param options - cancellation. @returns history rows. */
  history(params = {}, options = {}) {
    return this.call('history.get', params, options)
  }

  /** @param params - `trend.get` parameters. @param options - cancellation. @returns trend rows. */
  trends(params = {}, options = {}) {
    return this.call('trend.get', params, options)
  }

  /** @param params - `proxy.get` parameters. @param options - cancellation. @returns proxies. */
  proxies(params = {}, options = {}) {
    return this.call('proxy.get', params, options)
  }

  /** @param params - `queue.get` parameters. @param options - cancellation. @returns queued items. */
  queue(params = {}, options = {}) {
    return this.call('queue.get', params, options)
  }

  /** @param params - `maintenance.get` parameters. @param options - cancellation. @returns maintenance windows. */
  maintenance(params = {}, options = {}) {
    return this.call('maintenance.get', params, options)
  }

  /** @param params - `alert.get` parameters. @param options - cancellation. @returns alerts. */
  alerts(params = {}, options = {}) {
    return this.call('alert.get', params, options)
  }

  /** @param params - `sla.get` parameters. @param options - cancellation. @returns SLAs. */
  slas(params = {}, options = {}) {
    return this.call('sla.get', params, options)
  }

  /** @param params - `sla.getsli` parameters. @param options - cancellation. @returns SLA service level indicators. */
  slaSli(params = {}, options = {}) {
    return this.call('sla.getsli', params, options)
  }
}
