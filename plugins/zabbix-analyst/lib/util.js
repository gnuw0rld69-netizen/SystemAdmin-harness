/**
 * Pure formatting and statistics helpers shared by tools, the CLI, and tests.
 */

import { SEVERITY_NAMES } from './constants.js'

/**
 * Clamp a number to an inclusive range.
 * @param value - candidate.
 * @param min - lower bound.
 * @param max - upper bound.
 * @returns the bounded value.
 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * Format a number with fixed decimals without locale-dependent separators.
 * @param value - number or numeric string.
 * @param digits - decimal places.
 * @returns the formatted value, or `n/a` when not finite.
 */
export function num(value, digits = 0) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 'n/a'
  return parsed.toFixed(digits)
}

/**
 * Format a percentage from a 0..100 value.
 * @param value - percentage.
 * @param digits - decimal places.
 * @returns the formatted percentage.
 */
export function pct(value, digits = 0) {
  return `${num(value, digits)}%`
}

/**
 * Format a byte count with binary units.
 * @param value - bytes.
 * @returns a compact human-readable size.
 */
export function bytes(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 'n/a'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let size = Math.abs(parsed)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
}

/**
 * Format a seconds count as a compact duration.
 * @param value - seconds.
 * @returns a value such as `2d 3h` or `14m`.
 */
export function duration(value) {
  const total = Math.max(0, Math.floor(Number(value) || 0))
  if (total < 60) return `${total}s`
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/**
 * Format a Unix timestamp in the process's local time zone.
 * @param seconds - Unix seconds.
 * @returns `YYYY-MM-DD HH:mm`, or `n/a`.
 */
export function timestamp(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return 'n/a'
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value * 1_000))
  } catch {
    return new Date(value * 1_000).toISOString().slice(0, 16).replace('T', ' ')
  }
}

/**
 * Format the age of an event.
 * @param clock - event time in Unix seconds.
 * @param now - current Unix seconds.
 * @returns a compact age such as `3h 12m`.
 */
export function age(clock, now = Math.floor(Date.now() / 1_000)) {
  const seconds = Number(clock)
  if (!Number.isFinite(seconds) || seconds <= 0) return 'n/a'
  return duration(Math.max(0, now - seconds))
}

/**
 * Resolve the human-readable name for a Zabbix severity.
 * @param severity - numeric severity.
 * @returns the label.
 */
export function severityName(severity) {
  return SEVERITY_NAMES[clamp(Number(severity) || 0, 0, 5)]
}

/**
 * Parse a Zabbix item delay into seconds.
 *
 * Supports plain seconds, `s`/`m`/`h`/`d`/`w` suffixes, and the first segment
 * of a flexible interval such as `30s;wd1-5`.
 * @param delay - item delay string.
 * @returns seconds, or 0 when the item has no scheduled interval.
 */
export function parseDelay(delay) {
  if (delay === undefined || delay === null) return 0
  const first = String(delay).trim().split(';')[0]?.trim() ?? ''
  if (first === '' || first === '0') return 0
  const match = /^(\d+(?:\.\d+)?)\s*([smhdw]?)$/iu.exec(first)
  if (match === null) return 0
  const value = Number(match[1])
  const multiplier = { '': 1, s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 }[match[2]?.toLowerCase() ?? '']
  return Number.isFinite(value) ? Math.floor(value * multiplier) : 0
}

/**
 * Return the part of an item key before its parameters.
 * @param key - Zabbix item key.
 * @returns the key root.
 */
export function itemKeyRoot(key) {
  const text = String(key ?? '')
  const bracket = text.indexOf('[')
  return bracket === -1 ? text : text.slice(0, bracket)
}

/**
 * Split the parameters of an item key.
 * @param key - Zabbix item key.
 * @returns parameter strings, or an empty array.
 */
export function itemKeyParams(key) {
  const text = String(key ?? '')
  const open = text.indexOf('[')
  const close = text.lastIndexOf(']')
  if (open === -1 || close <= open) return []
  const inner = text.slice(open + 1, close)
  if (inner === '') return []
  const params = []
  let current = ''
  let quoted = false
  for (const character of inner) {
    if (character === '"') {
      quoted = !quoted
      continue
    }
    if (character === ',' && !quoted) {
      params.push(current)
      current = ''
      continue
    }
    current += character
  }
  params.push(current)
  return params
}

/**
 * Compute the arithmetic mean.
 * @param values - numbers.
 * @returns the mean, or 0 for an empty list.
 */
export function mean(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/**
 * Compute a percentile with linear interpolation.
 * @param values - numbers.
 * @param percentileValue - 0..1 quantile.
 * @returns the percentile, or 0 for an empty list.
 */
export function percentile(values, percentileValue) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const position = clamp(percentileValue, 0, 1) * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/**
 * Fit a least-squares line through timestamped points.
 * @param points - `{ x, y }` samples, where x is Unix seconds and y the value.
 * @returns slope per day and intercept.
 */
export function linearFit(points) {
  if (points.length < 2) return { slopePerDay: 0, intercept: 0 }
  const meanX = mean(points.map(point => point.x))
  const meanY = mean(points.map(point => point.y))
  let numerator = 0
  let denominator = 0
  for (const point of points) {
    numerator += (point.x - meanX) * (point.y - meanY)
    denominator += (point.x - meanX) ** 2
  }
  const slopePerSecond = denominator === 0 ? 0 : numerator / denominator
  return {
    slopePerDay: slopePerSecond * 86_400,
    intercept: meanY - slopePerSecond * meanX,
  }
}

/**
 * Group values by a derived key.
 * @param values - items to group.
 * @param keyFn - key selector.
 * @returns a map of key to items.
 */
export function groupBy(values, keyFn) {
  const groups = new Map()
  for (const value of values) {
    const key = keyFn(value)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [value])
    else group.push(value)
  }
  return groups
}

/**
 * Truncate text to a maximum length, marking the omission.
 * @param text - input.
 * @param max - maximum characters.
 * @returns the possibly truncated text.
 */
export function truncate(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1))}…`
}

/**
 * Escape a value for a Markdown table cell.
 * @param value - cell value.
 * @returns the escaped string.
 */
export function cell(value) {
  return String(value ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/\|/gu, '\\|')
    .replace(/\r?\n/gu, ' ')
    .trim()
}

/**
 * Render a Markdown table.
 * @param headers - column headers.
 * @param rows - cell rows.
 * @returns the table text, or an empty string for no rows.
 */
export function table(headers, rows) {
  if (rows.length === 0) return ''
  const lines = [
    `| ${headers.map(cell).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.map(cell).join(' | ')} |`),
  ]
  return lines.join('\n')
}

/**
 * Return a safe message from an unknown thrown value.
 * @param error - thrown value.
 * @returns a non-empty message.
 */
export function errorMessage(error) {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error ?? 'unknown error')
}
