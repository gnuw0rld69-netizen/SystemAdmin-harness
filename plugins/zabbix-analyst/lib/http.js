/**
 * Minimal HTTP POST transport with TLS, timeout, and cancellation control.
 *
 * `node:http`/`node:https` is used instead of `fetch` because Zabbix
 * deployments frequently present a self-signed certificate; the standard
 * `rejectUnauthorized` option lets the plugin support them per request without
 * disabling verification process-wide.
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import { ZabbixTransportError } from './errors.js'

/** Upper bound for a single API response body. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024

/**
 * POST a JSON body and return the raw response.
 * @param url - absolute JSON-RPC endpoint.
 * @param body - value serialized with JSON.stringify.
 * @param options - headers, timeout, TLS, and caller cancellation.
 * @returns HTTP status, response headers, and UTF-8 body.
 * @throws {ZabbixTransportError} on DNS, connect, TLS, timeout, abort, or oversized responses.
 */
export function postJson(url, body, options = {}) {
  const {
    headers = {},
    timeoutMs = 20_000,
    signal,
    insecureTls = false,
  } = options

  let target
  try {
    target = new URL(url)
  } catch {
    return Promise.reject(new ZabbixTransportError(`Invalid Zabbix API URL: ${url}`, { code: 'INVALID_URL' }))
  }
  const secure = target.protocol === 'https:'
  if (!secure && target.protocol !== 'http:') {
    return Promise.reject(new ZabbixTransportError('Zabbix API URL must use http or https', { code: 'INVALID_URL' }))
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const requestImpl = secure ? httpsRequest : httpRequest

  if (signal?.aborted) {
    return Promise.reject(new ZabbixTransportError('Zabbix request was cancelled', { code: 'ABORTED' }))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const req = requestImpl({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? undefined : Number(target.port),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json-rpc',
        'content-length': payload.byteLength,
        accept: 'application/json',
        ...headers,
      },
      ...secure && insecureTls ? { rejectUnauthorized: false } : {},
    }, (res) => {
      if (signal?.aborted) {
        req.destroy()
        finish(reject, new ZabbixTransportError('Zabbix request was cancelled', { code: 'ABORTED' }))
        return
      }
      const chunks = []
      let bytes = 0
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_RESPONSE_BYTES) {
          req.destroy(new ZabbixTransportError('Zabbix response exceeded 64 MiB', { code: 'RESPONSE_TOO_LARGE' }))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        finish(resolve, {
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', (error) => finish(reject, new ZabbixTransportError(
        `Zabbix response stream failed: ${error.message}`,
        { code: 'RESPONSE_STREAM_FAILED', cause: error },
      )))
    })

    req.on('error', (error) => {
      const code = error?.code === 'ECONNREFUSED' ? 'CONNECTION_REFUSED'
        : error?.code === 'ENOTFOUND' ? 'DNS_FAILED'
          : error?.code === 'ETIMEDOUT' ? 'TIMEOUT'
            : error?.code?.startsWith?.('CERT_') || error?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
              ? 'TLS_FAILED'
              : 'CONNECTION_FAILED'
      const hint = code === 'DNS_FAILED' ? `: ${target.hostname}`
        : code === 'CONNECTION_REFUSED' ? `: ${target.host}`
          : ''
      finish(reject, new ZabbixTransportError(`Zabbix connection failed${hint}`, { code, cause: error }))
    })

    timer = setTimeout(() => {
      req.destroy()
      finish(reject, new ZabbixTransportError(`Zabbix request timed out after ${timeoutMs} ms`, { code: 'TIMEOUT' }))
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      req.destroy()
      finish(reject, new ZabbixTransportError('Zabbix request was cancelled', { code: 'ABORTED' }))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        finish(reject, new ZabbixTransportError('Zabbix request was cancelled', { code: 'ABORTED' }))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    req.end(payload)
  })
}
