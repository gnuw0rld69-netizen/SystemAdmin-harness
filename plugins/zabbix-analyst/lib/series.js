/**
 * Shared, cancellation-aware time-series reads and statistics.
 *
 * Numeric windows prefer hourly Zabbix trends and fall back to raw history.
 * The longest requested window is fetched once and sliced locally, avoiding a
 * second or third scan of the same database rows for every period.
 */

import { clamp, linearFit, mean, parseDelay, percentile } from './util.js'

/**
 * Convert an API value to a finite number.
 * @param value - API value.
 * @returns a number, or null.
 */
export function finiteNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Summarize numeric points without hiding sampling limits.
 * @param points - chronological `{ clock, avg, min, max }` points.
 * @param options - source, requested range, and item metadata.
 * @returns descriptive statistics and coverage.
 */
export function summarizeNumericPoints(points, options) {
  const source = options.source
  const requestedHours = options.requestedHours
  const item = options.item
  const valid = points
    .filter(point => Number.isFinite(point.clock) && Number.isFinite(point.avg))
    .sort((a, b) => a.clock - b.clock)
  if (valid.length === 0) {
    return {
      source: 'none', samples: 0, coveragePct: 0, avg: null, min: null, max: null,
      p95: null, last: null, from: null, to: null, item: item?.key_ ?? '',
      slopePerDay: null, daysToFull: null, truncated: options.truncated === true,
    }
  }
  const averages = valid.map(point => point.avg)
  const minima = valid.map(point => finiteNumber(point.min) ?? point.avg)
  const maxima = valid.map(point => finiteNumber(point.max) ?? point.avg)
  const spanHours = (valid[valid.length - 1].clock - valid[0].clock) / 3_600
  // One hourly trend bucket represents an hour of observation. A single raw
  // history sample has no measurable duration and therefore no coverage claim.
  const observedHours = spanHours + (source === 'trend' ? 1 : 0)
  // Trend buckets are hourly, not item-interval samples: a sparse item may
  // have 15 trend points but cover most of the requested 7-day range. The
  // observed span remains the coverage measure; item delay only matters for
  // raw history, where a fast update interval makes two samples misleading.
  const coveragePct = source === 'trend'
    ? observedHours / requestedHours * 100
    : Math.min(observedHours / requestedHours * 100, valid.length / Math.max(1, requestedHours * 3_600 / Math.max(1, parseDelay(item?.delay))) * 100)
  let average = mean(averages)
  if (source === 'history' && valid.length > 1) {
    // Irregular raw samples must not overweight a burst of fast updates.
    let area = 0
    let seconds = 0
    for (let index = 1; index < valid.length; index += 1) {
      const elapsed = valid[index].clock - valid[index - 1].clock
      if (!(elapsed > 0)) continue
      area += valid[index - 1].avg * elapsed
      seconds += elapsed
    }
    if (seconds > 0) average = area / seconds
  }
  const fit = linearFit(valid.map(point => ({ x: point.clock, y: point.avg })))
  const last = averages[averages.length - 1]
  return {
    source,
    samples: valid.length,
    coveragePct: clamp(coveragePct, 0, 100),
    avg: average,
    min: Math.min(...minima),
    max: Math.max(...maxima),
    p95: percentile(maxima, 0.95),
    last,
    from: valid[0].clock,
    to: valid[valid.length - 1].clock,
    item: item?.key_ ?? '',
    slopePerDay: fit.slopePerDay,
    daysToFull: fit.slopePerDay > 0.01 ? (100 - last) / fit.slopePerDay : null,
    truncated: options.truncated === true,
  }
}

/**
 * Read one numeric item for a single time range.
 * @param client - Zabbix client.
 * @param item - numeric item row.
 * @param options - range, source preference, row cap, cancellation, and transform.
 * @returns normalized points and the selected source.
 */
export async function readNumericSeries(client, item, options = {}) {
  const now = options.now ?? Math.floor(Date.now() / 1_000)
  const timeFrom = options.timeFrom
  const timeTill = options.timeTill ?? now
  const limit = options.limit ?? 5_000
  const source = options.source ?? 'auto'
  const transform = options.transform ?? (value => value)
  const signal = options.signal
  const trendParams = {
    itemids: [item.itemid], time_from: timeFrom, time_till: timeTill,
    output: ['itemid', 'clock', 'value_avg', 'value_min', 'value_max'], limit,
  }
  const historyParams = {
    itemids: [item.itemid], history: Number(item.value_type),
    time_from: timeFrom, time_till: timeTill,
    sortfield: ['clock'], sortorder: 'DESC', limit,
  }
  const trendPoints = async () => {
    const rows = await client.trends(trendParams, { signal })
    return {
      source: 'trend',
      truncated: rows.length >= limit,
      points: rows.map(row => ({
        clock: Number(row.clock),
        avg: transform(Number(row.value_avg)),
        max: options.swapExtrema === true ? transform(Number(row.value_min)) : transform(Number(row.value_max)),
        min: options.swapExtrema === true ? transform(Number(row.value_max)) : transform(Number(row.value_min)),
      })).filter(point => Number.isFinite(point.clock) && Number.isFinite(point.avg))
        .sort((a, b) => a.clock - b.clock),
    }
  }
  const historyPoints = async () => {
    const rows = await client.history(historyParams, { signal })
    return {
      source: 'history',
      truncated: rows.length >= limit,
      points: rows.map(row => {
        const value = transform(Number(row.value))
        return { clock: Number(row.clock), avg: value, max: value, min: value }
      }).filter(point => Number.isFinite(point.clock) && Number.isFinite(point.avg))
        .sort((a, b) => a.clock - b.clock),
    }
  }

  if (source === 'history') return historyPoints()
  if (source === 'trend') return trendPoints()
  let trendResult
  let trendError
  try {
    trendResult = await trendPoints()
  } catch (error) {
    trendError = error
  }
  if (trendResult !== undefined && trendResult.points.length >= 2) return trendResult
  try {
    const historyResult = await historyPoints()
    if (historyResult.points.length > 0) return historyResult
  } catch (error) {
    if (trendError !== undefined) throw trendError
    throw error
  }
  return trendResult ?? { source: 'none', truncated: false, points: [] }
}

/**
 * Read an item once and derive every requested period locally.
 * @param client - Zabbix client.
 * @param item - numeric item row.
 * @param periods - ascending day windows.
 * @param options - source preference, row cap, transform, and cancellation.
 * @returns period statistics keyed by day count.
 */
export async function readSingleWindows(client, item, periods, options = {}) {
  const now = options.now ?? Math.floor(Date.now() / 1_000)
  const longestDays = periods[periods.length - 1]
  const series = await readNumericSeries(client, item, {
    ...options,
    now,
    timeFrom: now - longestDays * 86_400,
    timeTill: now,
    swapExtrema: options.swapExtrema,
  })
  const windows = {}
  for (const days of periods) {
    const from = now - days * 86_400
    windows[String(days)] = summarizeNumericPoints(
      series.points.filter(point => point.clock >= from && point.clock <= now),
      {
        source: series.source,
        requestedHours: days * 24,
        item,
        truncated: series.truncated && series.points[0]?.clock > from,
      },
    )
  }
  return windows
}

/**
 * Join two series at identical Zabbix clocks and compute a percentage.
 * @param firstRows - numerator-side rows.
 * @param secondRows - denominator rows.
 * @param kind - `ratio` for 1 - first/second, `ratio-used` for first/second.
 * @param source - trend or history.
 * @param item - item used in report metadata.
 * @returns normalized percentage points.
 */
function joinRatio(firstRows, secondRows, kind, source, item) {
  const secondByClock = new Map(secondRows.map(row => [String(row.clock), row]))
  const sortedSecond = [...secondRows].sort((a, b) => Number(a.clock) - Number(b.clock))
  const points = []
  const usedClocks = new Set()
  for (const first of firstRows) {
    let second = secondByClock.get(String(first.clock))
    if (second === undefined && source === 'history') {
      let bestDistance = 121
      for (const candidate of sortedSecond) {
        const key = `${candidate.clock}:${candidate.ns ?? 0}`
        if (usedClocks.has(key)) continue
        const distance = Math.abs(Number(candidate.clock) - Number(first.clock))
        if (distance < bestDistance) {
          bestDistance = distance
          second = candidate
        }
      }
    }
    if (second === undefined) continue
    usedClocks.add(`${second.clock}:${second.ns ?? 0}`)
    const numerator = finiteNumber(first.value_avg ?? first.value)
    const denominator = finiteNumber(second.value_avg ?? second.value)
    if (numerator === null || denominator === null || !(denominator > 0)) continue
    const fraction = kind === 'ratio-used' ? numerator / denominator : 1 - numerator / denominator
    const value = clamp(fraction * 100, 0, 100)
    // The extrema of two independent hourly aggregates cannot reconstruct the
    // extrema of their ratio. Use the same-bucket average for all three fields
    // instead of mixing unrelated minima and maxima.
    points.push({ clock: Number(first.clock), avg: value, min: value, max: value })
  }
  points.sort((a, b) => a.clock - b.clock)
  return { source, points, item, toleranceSeconds: source === 'history' ? 120 : 0 }
}

/**
 * Read a two-item ratio once and derive every requested period locally.
 * @param client - Zabbix client.
 * @param metric - ratio descriptor (`available`/`total` or `used`/`total`).
 * @param periods - ascending day windows.
 * @param options - source preference, row cap, and cancellation.
 * @returns period statistics keyed by day count.
 */
export async function readRatioWindows(client, metric, periods, options = {}) {
  const now = options.now ?? Math.floor(Date.now() / 1_000)
  const longestDays = periods[periods.length - 1]
  const first = metric.kind === 'ratio' ? metric.available : metric.used
  const second = metric.total
  const timeFrom = now - longestDays * 86_400
  const limit = options.limit ?? 5_000
  const source = options.source ?? 'auto'
  const signal = options.signal
  let joined = { source: 'none', points: [] }
  let truncated = false
  if (source !== 'history') {
    try {
      const rows = await client.trends({
        itemids: [first.itemid, second.itemid], time_from: timeFrom, time_till: now,
        output: ['itemid', 'clock', 'value_avg', 'value_min', 'value_max'], limit: limit * 2,
      }, { signal })
      joined = joinRatio(
        rows.filter(row => String(row.itemid) === String(first.itemid)),
        rows.filter(row => String(row.itemid) === String(second.itemid)),
        metric.kind, 'trend', first,
      )
      truncated = rows.length >= limit * 2
    } catch {
      // Raw history remains a valid source when trends are unavailable.
    }
  }
  if (source === 'history' || joined.points.length < 2) {
    const [firstRows, secondRows] = await Promise.all([
      client.history({ itemids: [first.itemid], history: Number(first.value_type), time_from: timeFrom, time_till: now, sortfield: ['clock'], sortorder: 'DESC', limit }, { signal }),
      client.history({ itemids: [second.itemid], history: Number(second.value_type), time_from: timeFrom, time_till: now, sortfield: ['clock'], sortorder: 'DESC', limit }, { signal }),
    ])
    const historyJoined = joinRatio(firstRows, secondRows, metric.kind, 'history', first)
    if (historyJoined.points.length > 0 || joined.points.length === 0) joined = historyJoined
    truncated = firstRows.length >= limit || secondRows.length >= limit
  }
  const windows = {}
  for (const days of periods) {
    const from = now - days * 86_400
    windows[String(days)] = summarizeNumericPoints(
      joined.points.filter(point => point.clock >= from && point.clock <= now),
      {
        source: joined.source,
        requestedHours: days * 24,
        item: first,
        truncated: truncated && joined.points[0]?.clock > from,
      },
    )
  }
  return windows
}

/**
 * Read a text item's raw history. Text values have no trend table.
 * @param client - Zabbix client.
 * @param item - text item row.
 * @param options - time range, row cap, and cancellation.
 * @returns chronological text points.
 */
export async function readTextSeries(client, item, options = {}) {
  const now = options.now ?? Math.floor(Date.now() / 1_000)
  const timeFrom = options.timeFrom
  const timeTill = options.timeTill ?? now
  const limit = options.limit ?? 500
  const rows = await client.history({
    itemids: [item.itemid], history: Number(item.value_type),
    time_from: timeFrom, time_till: timeTill,
    sortfield: ['clock'], sortorder: 'DESC', limit,
  }, { signal: options.signal })
  return {
    source: rows.length === 0 ? 'lastvalue' : 'history',
    truncated: rows.length >= limit,
    points: rows.length === 0 && item.lastclock > 0
      ? [{ clock: Number(item.lastclock), value: item.lastvalue }]
      : rows.map(row => ({ clock: Number(row.clock), value: row.value })).sort((a, b) => a.clock - b.clock),
  }
}
