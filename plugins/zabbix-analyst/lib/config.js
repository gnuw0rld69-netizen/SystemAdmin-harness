/**
 * Configuration resolution for the Zabbix analyst bundle.
 *
 * Configuration precedence, highest first:
 *   1. the plugin row's `config` object,
 *   2. the process environment,
 *   3. `$DSH_HOME/zabbix.env`, then `$DSH_HOME/.env`,
 *   4. `~/.dsh/zabbix.env`, then `~/.dsh/.env`,
 *   5. `<cwd>/.env`.
 *
 * Values are read on every tool call so adding a credential file does not
 * require a Harness restart. Credentials never leave this module except as
 * request headers.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_MAX_EVENTS, DEFAULT_MAX_HOSTS, DEFAULT_MAX_ITEMS, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from './constants.js'

/** Environment names accepted for each setting. */
export const ENV_NAMES = {
  url: ['ZABBIX_URL'],
  token: ['ZABBIX_TOKEN', 'ZABBIX_API_TOKEN'],
  username: ['ZABBIX_USER', 'ZABBIX_USERNAME'],
  password: ['ZABBIX_PASSWORD'],
  timeout: ['ZABBIX_TIMEOUT_MS'],
  insecureTls: ['ZABBIX_TLS_INSECURE'],
  maxHosts: ['ZABBIX_MAX_HOSTS'],
  maxItems: ['ZABBIX_MAX_ITEMS'],
  maxEvents: ['ZABBIX_MAX_EVENTS'],
}

/** Settings that may appear in a dotenv file. */
const DOTENV_KEYS = new Set(Object.values(ENV_NAMES).flat())

/**
 * Parse the small KEY=VALUE subset used by `.env` files.
 * @param text - file contents.
 * @returns recognized keys and their unquoted values.
 */
export function parseEnvFile(text) {
  const values = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line
    const equals = withoutExport.indexOf('=')
    if (equals <= 0) continue
    const key = withoutExport.slice(0, equals).trim()
    if (!DOTENV_KEYS.has(key)) continue
    let value = withoutExport.slice(equals + 1).trim()
    value = value.replace(/^["']+/u, '').replace(/["']+$/u, '')
    values[key] = value
  }
  return values
}

/**
 * Read one dotenv file when it exists.
 * @param path - absolute candidate path.
 * @returns recognized values, or an empty object.
 */
function readEnvFile(path) {
  try {
    if (!existsSync(path)) return {}
    return parseEnvFile(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * Collect the dotenv layers in increasing precedence order.
 * @param env - process environment.
 * @param cwd - session-independent working directory.
 * @param home - user home directory.
 * @returns layers and the paths that existed.
 */
function envFileLayers(env, cwd, home) {
  const dshHome = env.DSH_HOME || join(home, '.dsh')
  const candidates = [
    join(cwd, '.env'),
    join(home, '.dsh', '.env'),
    join(home, '.dsh', 'zabbix.env'),
    join(dshHome, '.env'),
    join(dshHome, 'zabbix.env'),
  ]
  const seen = new Set()
  const layers = []
  for (const path of candidates) {
    if (seen.has(path)) continue
    seen.add(path)
    if (!existsSync(path)) continue
    layers.push({ path, values: readEnvFile(path) })
  }
  return layers
}

/**
 * Return the first non-empty value for a key.
 * @param values - maps to inspect in precedence order.
 * @param names - accepted key names.
 * @returns the value, or undefined.
 */
function first(values, names) {
  for (const map of [...values].reverse()) {
    for (const name of names) {
      const value = map?.[name]
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
    }
  }
  return undefined
}

/**
 * Interpret common truthy spellings.
 * @param value - raw setting.
 * @returns whether it means enabled.
 */
export function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())
}

/**
 * Parse a positive integer within a range.
 * @param value - raw setting.
 * @param fallback - value used when absent or invalid.
 * @param min - inclusive minimum.
 * @param max - inclusive maximum.
 * @returns the bounded integer.
 */
function parsePositiveInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isSafeInteger(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/**
 * Remove a trailing slash and an explicit JSON-RPC path from a base URL.
 * @param raw - configured URL.
 * @returns the normalized base URL.
 * @throws TypeError when the value is not an http(s) URL.
 */
export function normalizeBaseUrl(raw) {
  let value = String(raw ?? '').trim().replace(/^["']+/u, '').replace(/["']+$/u, '')
  if (value === '') throw new TypeError('Zabbix URL is empty')
  if (!/^https?:\/\//iu.test(value)) value = `https://${value}`
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new TypeError(`Invalid Zabbix URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('Zabbix URL must use http or https')
  }
  parsed.search = ''
  parsed.hash = ''
  let pathname = parsed.pathname.replace(/\/+$/u, '')
  pathname = pathname.replace(/\/api_jsonrpc\.php$/u, '')
  parsed.pathname = pathname
  return parsed.toString().replace(/\/+$/u, '')
}

/**
 * Build the effective configuration for one call.
 * @param config - the plugin row's configuration object.
 * @param options - environment, cwd, and home overrides used by tests.
 * @returns resolved settings plus provenance (never the secret itself).
 */
export function resolveConfig(config = {}, options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? homedir()
  const layers = envFileLayers(env, cwd, home)
  const fileValues = layers.map(layer => layer.values)
  const configValues = {
    ZABBIX_URL: config.url,
    ZABBIX_TOKEN: config.token,
    ZABBIX_USER: config.username,
    ZABBIX_PASSWORD: config.password,
    ZABBIX_TIMEOUT_MS: config.timeoutMs,
    ZABBIX_TLS_INSECURE: config.insecureTls,
    ZABBIX_MAX_HOSTS: config.maxHosts,
    ZABBIX_MAX_ITEMS: config.maxItems,
    ZABBIX_MAX_EVENTS: config.maxEvents,
  }
  const values = [...fileValues, env, configValues]
  const sources = []
  if (layers.length > 0) sources.push(...layers.map(layer => layer.path))
  sources.push('environment')

  const tokenEnv = String(config.tokenEnv ?? 'ZABBIX_TOKEN')
  const token = first(values, [tokenEnv, ...ENV_NAMES.token])
  const url = first(values, ENV_NAMES.url)
  const username = first(values, ENV_NAMES.username)
  const password = first(values, ENV_NAMES.password)

  const timeoutMs = parsePositiveInteger(first(values, ENV_NAMES.timeout), DEFAULT_TIMEOUT_MS, 1_000, MAX_TIMEOUT_MS)
  const maxHosts = parsePositiveInteger(first(values, ENV_NAMES.maxHosts), DEFAULT_MAX_HOSTS, 1, 50_000)
  const maxItems = parsePositiveInteger(first(values, ENV_NAMES.maxItems), DEFAULT_MAX_ITEMS, 100, 500_000)
  const maxEvents = parsePositiveInteger(first(values, ENV_NAMES.maxEvents), DEFAULT_MAX_EVENTS, 100, 50_000)
  const insecureTls = parseBoolean(first(values, ENV_NAMES.insecureTls), false)

  const apiPath = String(config.apiPath ?? '').trim() || '/api_jsonrpc.php'
  const baseUrl = url === undefined ? undefined : normalizeBaseUrl(url)
  const apiUrl = baseUrl === undefined ? undefined : `${baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`

  return {
    baseUrl,
    apiUrl,
    token,
    username,
    password,
    timeoutMs,
    maxHosts,
    maxItems,
    maxEvents,
    insecureTls,
    authMode: token !== undefined ? 'token' : username !== undefined && password !== undefined ? 'user-login' : 'none',
    sources,
    credentialFileLoaded: layers.length > 0,
  }
}

/**
 * Verify that enough settings exist to make a request.
 * @param resolved - output of {@link resolveConfig}.
 * @returns the same object.
 * @throws Error with actionable setup guidance when unconfigured.
 */
export function assertConfigured(resolved) {
  if (resolved.baseUrl === undefined) {
    throw new Error(
      'Zabbix is not configured. Set ZABBIX_URL (and ZABBIX_TOKEN) in the Harness environment, '
      + 'in ~/.dsh/zabbix.env, or in ~/.dsh/.env. See the plugin README for the file format.',
    )
  }
  if (resolved.authMode === 'none') {
    throw new Error(
      'Zabbix URL is configured but no credentials are available. Set ZABBIX_TOKEN, or ZABBIX_USER and ZABBIX_PASSWORD.',
    )
  }
  return resolved
}

/**
 * Replace every known secret with a fixed marker.
 * @param text - message or serialized payload.
 * @param secrets - values to redact.
 * @returns the redacted text.
 */
export function redact(text, secrets) {
  let value = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    value = value.split(secret).join('***')
  }
  return value
}

/**
 * Describe the connection without exposing credentials.
 * @param resolved - output of {@link resolveConfig}.
 * @returns a one-line description for tools and the CLI.
 */
export function describeConfig(resolved) {
  return `${resolved.baseUrl ?? '(unconfigured)'} · auth=${resolved.authMode} · timeout=${resolved.timeoutMs}ms`
}
