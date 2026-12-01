/**
 * Multi-window capacity comparison for one server or VPS.
 *
 * The comparison reads Zabbix trends first, because they survive longer than
 * raw history, and falls back to history per window. Every window reports its
 * own coverage so a 90-day row is never presented as complete when Zabbix only
 * retained a few days.
 */

import {
  clamp,
  itemKeyParams,
  itemKeyRoot,
  linearFit,
  mean,
  percentile,
  timestamp,
} from './util.js'

/** Default comparison windows in days. */
export const DEFAULT_PERIODS = [7, 30, 90]

/** Percent item roots accepted for CPU. */
const CPU_ROOTS = new Set(['system.cpu.util', 'node.metrics.pcpu.util'])

/** Percent item roots accepted for memory. */
const MEMORY_PERCENT_ROOTS = new Set(['vm.memory.utilization'])

/** Filesystem percent roots. */
const DISK_PERCENT_ROOTS = new Set(['vfs.fs.size', 'node.metrics.fs.mountpoints.pused'])

/**
 * Read a numeric item value.
 * @param value - API string or number.
 * @returns the number, or null.
 */
function numeric(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Select the CPU series for a host.
 * @param items - all host items.
 * @returns item descriptor or null.
 */
function pickCpu(items, vps = '') {
  if (vps !== '') {
    const guest = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.cpu.usage' && itemKeyParams(item.key_)[0] === vps)
    if (guest !== undefined) return { kind: 'item', item: guest, label: `VPS ${vps} CPU`, transform: value => clamp(value, 0, 100) }
  }
  const exact = items.find(item => item.key_ === 'system.cpu.util')
  if (exact !== undefined) return { kind: 'item', item: exact, label: 'CPU', transform: value => clamp(value, 0, 100) }
  const node = items.find(item => item.key_ === 'node.metrics.pcpu.util')
  if (node !== undefined) return { kind: 'item', item: node, label: 'CPU', transform: value => clamp(value, 0, 100) }
  const idle = items.find(item => itemKeyRoot(item.key_) === 'system.cpu.util' && itemKeyParams(item.key_)[1]?.toLowerCase() === 'idle')
  if (idle !== undefined) return { kind: 'item', item: idle, label: 'CPU', transform: value => clamp(100 - value, 0, 100) }
  return null
}

/**
 * Select the memory series for a host.
 * @param items - all host items.
 * @returns item or ratio descriptor.
 */
function pickMemory(items, vps = '') {
  if (vps !== '') {
    const guestPused = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.mem.pusage' && itemKeyParams(item.key_)[0] === vps)
    if (guestPused !== undefined) return { kind: 'item', item: guestPused, label: `VPS ${vps} RAM`, transform: value => clamp(value, 0, 100) }
    const guestAvailable = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.mem.available' && itemKeyParams(item.key_)[0] === vps)
    const guestTotal = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.mem.total' && itemKeyParams(item.key_)[0] === vps)
    if (guestAvailable !== undefined && guestTotal !== undefined) {
      return { kind: 'ratio', available: guestAvailable, total: guestTotal, label: `VPS ${vps} RAM` }
    }
  }
  const utilization = items.find(item => itemKeyRoot(item.key_) === 'vm.memory.utilization')
  if (utilization !== undefined) return { kind: 'item', item: utilization, label: 'RAM', transform: value => clamp(value, 0, 100) }
  const pused = items.find(item => itemKeyRoot(item.key_) === 'vm.memory.size' && itemKeyParams(item.key_)[0]?.toLowerCase() === 'pused')
  if (pused !== undefined) return { kind: 'item', item: pused, label: 'RAM', transform: value => clamp(value, 0, 100) }
  const available = items.find(item => (
    itemKeyRoot(item.key_) === 'vm.memory.size' && itemKeyParams(item.key_)[0]?.toLowerCase() === 'available'
  ) || itemKeyRoot(item.key_) === 'node.metrics.memory.available.duplicate' || itemKeyRoot(item.key_) === 'node.metrics.memory.available')
  const total = items.find(item => (
    itemKeyRoot(item.key_) === 'vm.memory.size' && itemKeyParams(item.key_)[0]?.toLowerCase() === 'total'
  ) || itemKeyRoot(item.key_) === 'node.metrics.memory.total' || itemKeyRoot(item.key_) === 'node.metrics.memory.total.duplicate')
  if (available !== undefined && total !== undefined) {
    return { kind: 'ratio', available, total, label: 'RAM' }
  }
  return null
}

/**
 * Select the busiest filesystem series.
 * @param items - all host items.
 * @returns disk descriptor with mount, or null.
 */
function pickDisk(items, vps = '') {
  if (vps !== '') {
    const guest = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.disk.pused' && itemKeyParams(item.key_)[0] === vps)
    if (guest !== undefined) {
      return {
        kind: 'item',
        item: guest,
        label: `VPS ${vps} disk`,
        mount: vps,
        last: numeric(guest.lastvalue) ?? -1,
        transform: value => clamp(value, 0, 100),
      }
    }
  }
  const candidates = []
  for (const item of items) {
    const root = itemKeyRoot(item.key_)
    const params = itemKeyParams(item.key_)
    if ((root === 'vfs.fs.size' || root === 'vfs.fs.dependent.size') && params[1]?.toLowerCase() === 'pused') {
      candidates.push({ kind: 'item', item, label: `Disk ${params[0] ?? '/'}`, mount: params[0] ?? '/', last: numeric(item.lastvalue) ?? -1, transform: value => clamp(value, 0, 100) })
    } else if (root === 'node.metrics.fs.mountpoints.pused') {
      candidates.push({ kind: 'item', item, label: `Disk ${params[0] ?? '/'}`, mount: params[0] ?? '/', last: numeric(item.lastvalue) ?? -1, transform: value => clamp(value, 0, 100) })
    }
  }
  if (candidates.length === 0) {
    const byMount = new Map()
    for (const item of items) {
      const root = itemKeyRoot(item.key_)
      const params = itemKeyParams(item.key_)
      if ((root === 'vfs.fs.size' || root === 'vfs.fs.dependent.size') && ['used', 'total'].includes(params[1]?.toLowerCase() ?? '')) {
        const entry = byMount.get(params[0]) ?? {}
        entry[params[1].toLowerCase()] = item
        byMount.set(params[0], entry)
      } else if (root === 'node.metrics.fs.mountpoints.used' || root === 'node.metrics.fs.mountpoints.total') {
        const entry = byMount.get(params[0]) ?? {}
        entry[root.endsWith('used') ? 'used' : 'total'] = item
        byMount.set(params[0], entry)
      }
    }
    for (const [mount, pair] of byMount) {
      if (pair.used === undefined || pair.total === undefined) continue
      const last = numeric(pair.used.lastvalue) !== null && numeric(pair.total.lastvalue) !== null && numeric(pair.total.lastvalue) > 0
        ? 100 * (1 - (numeric(pair.used.lastvalue) / numeric(pair.total.lastvalue)))
        : -1
      candidates.push({ kind: 'ratio-used', used: pair.used, total: pair.total, label: `Disk ${mount}`, mount, last })
    }
  }
  if (candidates.length === 0) {
    const guests = items
      .filter(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.disk.pused')
      .map(item => ({
        kind: 'item',
        item,
        label: `VPS ${itemKeyParams(item.key_)[0] ?? '?'} disk`,
        mount: itemKeyParams(item.key_)[0] ?? '?',
        last: numeric(item.lastvalue) ?? -1,
        transform: value => clamp(value, 0, 100),
      }))
    if (guests.length === 0) return null
    guests.sort((a, b) => b.last - a.last)
    return guests[0]
  }
  candidates.sort((a, b) => b.last - a.last)
  return candidates[0]
}

/**
 * Find the metrics available for one host.
 * @param items - all host items.
 * @returns metric descriptors keyed by `cpu`, `memory`, `disk`.
 */
export function discoverMetrics(items, options = {}) {
  return {
    cpu: pickCpu(items, options.vps ?? ''),
    memory: pickMemory(items, options.vps ?? ''),
    disk: pickDisk(items, options.vps ?? ''),
  }
}

/**
 * Select the busiest device and its read/write metrics.
 *
 * Standard agent items expose per-device `vfs.dev.*` counters. On a KVM node
 * that has no device items, the busiest guest from the libvirt exporter is
 * used instead so the report still covers VPS read/write volume.
 * @param items - all host items.
 * @returns I/O descriptor or null.
 */
export function discoverIo(items, options = {}) {
  const vps = options.vps ?? ''
  if (vps !== '') {
    const read = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.disk.read' && itemKeyParams(item.key_)[0] === vps)
    const write = items.find(item => itemKeyRoot(item.key_) === 'libvirt.qemu.agent.disk.write' && itemKeyParams(item.key_)[0] === vps)
    if (read === undefined && write === undefined) return null
    return {
      target: vps,
      source: 'libvirt',
      metrics: {
        readBytes: { label: `VPS ${vps} read`, item: read, unit: 'bytes' },
        writeBytes: { label: `VPS ${vps} write`, item: write, unit: 'bytes' },
      },
    }
  }
  const devices = new Map()
  const ensure = (device) => {
    let entry = devices.get(device)
    if (entry === undefined) {
      entry = { device }
      devices.set(device, entry)
    }
    return entry
  }
  for (const item of items) {
    const root = itemKeyRoot(item.key_)
    const params = itemKeyParams(item.key_)
    const device = params[0]
    if (!root.startsWith('vfs.dev.') || device === undefined) continue
    const entry = ensure(device)
    if (root === 'vfs.dev.read.rate') entry.readIops = item
    else if (root === 'vfs.dev.write.rate') entry.writeIops = item
    else if (root === 'vfs.dev.read.await') entry.readAwait = item
    else if (root === 'vfs.dev.write.await') entry.writeAwait = item
    else if (root === 'vfs.dev.util') entry.util = item
    else if (root === 'vfs.dev.queue_size') entry.queue = item
    else if (root === 'vfs.dev.read.bytes.rate') entry.readBytes = item
    else if (root === 'vfs.dev.write.bytes.rate') entry.writeBytes = item
  }
  const score = entry => (Number(entry.readIops?.lastvalue) || 0) + (Number(entry.writeIops?.lastvalue) || 0)
  const bestDevice = [...devices.values()].sort((a, b) => score(b) - score(a))[0]
  if (bestDevice !== undefined) {
    return {
      target: bestDevice.device,
      source: 'vfs.dev',
      metrics: {
        readIops: { label: `Disk read ${bestDevice.device}`, item: bestDevice.readIops, unit: 'ops' },
        writeIops: { label: `Disk write ${bestDevice.device}`, item: bestDevice.writeIops, unit: 'ops' },
        readAwait: { label: `Read await ${bestDevice.device}`, item: bestDevice.readAwait, unit: 'ms' },
        writeAwait: { label: `Write await ${bestDevice.device}`, item: bestDevice.writeAwait, unit: 'ms' },
        util: { label: `Disk util ${bestDevice.device}`, item: bestDevice.util, unit: 'percent' },
        queue: { label: `Queue ${bestDevice.device}`, item: bestDevice.queue, unit: 'number' },
        readBytes: { label: `Read throughput ${bestDevice.device}`, item: bestDevice.readBytes, unit: 'bytes' },
        writeBytes: { label: `Write throughput ${bestDevice.device}`, item: bestDevice.writeBytes, unit: 'bytes' },
      },
    }
  }

  const guests = new Map()
  for (const item of items) {
    const root = itemKeyRoot(item.key_)
    const params = itemKeyParams(item.key_)
    const guest = params[0]
    if (guest === undefined) continue
    if (root !== 'libvirt.qemu.agent.disk.read' && root !== 'libvirt.qemu.agent.disk.write') continue
    const entry = guests.get(guest) ?? { guest }
    if (root.endsWith('.read')) entry.read = item
    else entry.write = item
    guests.set(guest, entry)
  }
  const guestScore = entry => (Number(entry.read?.lastvalue) || 0) + (Number(entry.write?.lastvalue) || 0)
  const bestGuest = [...guests.values()].sort((a, b) => guestScore(b) - guestScore(a))[0]
  if (bestGuest === undefined) return null
  return {
    target: bestGuest.guest,
    source: 'libvirt',
    metrics: {
      readBytes: { label: `VPS ${bestGuest.guest} read`, item: bestGuest.read, unit: 'bytes' },
      writeBytes: { label: `VPS ${bestGuest.guest} write`, item: bestGuest.write, unit: 'bytes' },
    },
  }
}

/**
 * Format an I/O value with its unit.
 * @param value - numeric value.
 * @param unit - `ops`, `bytes`, `ms`, `percent`, or `number`.
 * @returns formatted string.
 */
function formatIo(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a'
  if (unit === 'percent') return `${value.toFixed(1)}%`
  if (unit === 'ms') return `${value.toFixed(2)} ms`
  if (unit === 'ops') return `${value.toFixed(1)}/s`
  if (unit === 'bytes') return `${formatBytes(value)}/s`
  if (unit === 'size') return formatBytes(value)
  return value.toFixed(2)
}

/**
 * Format bytes without importing the general formatter.
 * @param value - byte count.
 * @returns compact size.
 */
function formatBytes(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Math.abs(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
}

/**
 * Select the per-guest CPU and memory series used for the VPS comparison.
 * @param items - all host items.
 * @param vps - libvirt guest id.
 * @returns guest descriptors keyed by `cpu`, `memAvailable`, `memUsed`.
 */
export function discoverGuest(items, vps) {
  if (vps === '') return null
  const pick = (root) => items.find(item => itemKeyRoot(item.key_) === root && itemKeyParams(item.key_)[0] === vps)
  const cpu = pick('libvirt.qemu.agent.cpu.usage')
  const memAvailable = pick('libvirt.qemu.agent.mem.available')
  const memUsedPercent = pick('libvirt.qemu.agent.mem.pusage')
  const memTotal = pick('libvirt.qemu.agent.mem.total')
  const memUsed = memUsedPercent !== undefined
    ? { label: `VPS ${vps} memory used`, item: memUsedPercent, unit: 'percent', transform: value => clamp(value, 0, 100) }
    : memAvailable !== undefined && memTotal !== undefined
      ? { label: `VPS ${vps} memory used`, kind: 'ratio', available: memAvailable, total: memTotal, unit: 'percent' }
      : null
  return {
    cpu: cpu === undefined ? null : { label: `VPS ${vps} CPU`, item: cpu, unit: 'percent', transform: value => clamp(value, 0, 100) },
    memAvailable: memAvailable === undefined ? null : { label: `VPS ${vps} memory available`, item: memAvailable, unit: 'size', transform: value => Math.max(0, value) },
    memUsed,
  }
}

/**
 * Read one window from trends, then history.
 * @param client - Zabbix client.
 * @param metric - descriptor from `discoverMetrics`.
 * @param days - window length.
 * @param signal - cancellation.
 * @returns period statistics.
 */
async function readWindow(client, metric, days, signal) {
  const now = Math.floor(Date.now() / 1_000)
  const timeFrom = now - days * 86_400
  const requestedHours = days * 24
  if (metric.kind === 'item') {
    const item = metric.item
    const trends = await client.trends({
      itemids: [item.itemid],
      time_from: timeFrom,
      time_till: now,
      output: ['itemid', 'clock', 'value_avg', 'value_min', 'value_max'],
      limit: 5_000,
    }, { signal })
    if (trends.length >= 2) {
      const points = trends
        .map(row => ({
          clock: Number(row.clock),
          avg: metric.transform(Number(row.value_avg)),
          max: metric.transform(Number(row.value_max)),
          min: metric.transform(Number(row.value_min)),
        }))
        .filter(point => Number.isFinite(point.clock) && Number.isFinite(point.avg))
        .sort((a, b) => a.clock - b.clock)
      return summarize(points, 'trend', requestedHours, item)
    }
    const history = await client.history({
      itemids: [item.itemid],
      history: Number(item.value_type),
      time_from: timeFrom,
      time_till: now,
      sortfield: ['clock'],
      sortorder: 'DESC',
      limit: 5_000,
    }, { signal })
    const points = history
      .map(row => {
        const value = metric.transform(Number(row.value))
        return { clock: Number(row.clock), avg: value, max: value, min: value }
      })
      .filter(point => Number.isFinite(point.clock) && Number.isFinite(point.avg))
      .sort((a, b) => a.clock - b.clock)
    return summarize(points, 'history', requestedHours, item)
  }

  const first = metric.kind === 'ratio' ? metric.available : metric.used
  const second = metric.kind === 'ratio' ? metric.total : metric.total
  const trends = await client.trends({
    itemids: [first.itemid, second.itemid],
    time_from: timeFrom,
    time_till: now,
    output: ['itemid', 'clock', 'value_avg', 'value_min', 'value_max'],
    limit: 10_000,
  }, { signal })
  if (trends.length >= 2) {
    const byClock = new Map()
    for (const row of trends) {
      const entry = byClock.get(row.clock) ?? {}
      entry[row.itemid] = row
      byClock.set(row.clock, entry)
    }
    const points = []
    for (const [clock, entry] of byClock) {
      const a = entry[first.itemid]
      const b = entry[second.itemid]
      if (a === undefined || b === undefined) continue
      const totalAvg = Number(b.value_avg)
      if (!(totalAvg > 0)) continue
      points.push({
        clock: Number(clock),
        avg: clamp(100 * (1 - Number(a.value_avg) / totalAvg), 0, 100),
        max: clamp(100 * (1 - Number(a.value_min) / Math.max(Number(b.value_max), 1)), 0, 100),
        min: clamp(100 * (1 - Number(a.value_max) / Math.max(Number(b.value_min), 1)), 0, 100),
      })
    }
    points.sort((x, y) => x.clock - y.clock)
    return summarize(points, 'trend', requestedHours, first)
  }
  const history = await Promise.all([
    client.history({ itemids: [first.itemid], history: Number(first.value_type), time_from: timeFrom, time_till: now, sortfield: ['clock'], sortorder: 'DESC', limit: 5_000 }, { signal }),
    client.history({ itemids: [second.itemid], history: Number(second.value_type), time_from: timeFrom, time_till: now, sortfield: ['clock'], sortorder: 'DESC', limit: 5_000 }, { signal }),
  ])
  const byClock = new Map()
  for (const [index, rows] of history.entries()) {
    for (const row of rows) {
      const entry = byClock.get(row.clock) ?? {}
      entry[index === 0 ? 'first' : 'second'] = Number(row.value)
      byClock.set(row.clock, entry)
    }
  }
  const points = []
  for (const [clock, entry] of byClock) {
    if (!(entry.second > 0)) continue
    const value = clamp(100 * (1 - entry.first / entry.second), 0, 100)
    points.push({ clock: Number(clock), avg: value, max: value, min: value })
  }
  points.sort((x, y) => x.clock - y.clock)
  return summarize(points, 'history', requestedHours, first)
}

/**
 * Summarize period points.
 * @param points - chronological points with avg/min/max.
 * @param source - `trend` or `history`.
 * @param requestedHours - requested window length.
 * @param item - source item for the report.
 * @returns period statistics.
 */
function summarize(points, source, requestedHours, item) {
  if (points.length === 0) {
    return {
      source: 'none',
      samples: 0,
      coveragePct: 0,
      avg: null,
      min: null,
      max: null,
      p95: null,
      last: null,
      from: null,
      to: null,
      item: item?.key_ ?? '',
      slopePerDay: null,
      daysToFull: null,
    }
  }
  const averages = points.map(point => point.avg)
  const maxes = points.map(point => point.max)
  const spanHours = (points[points.length - 1].clock - points[0].clock) / 3_600
  const fit = linearFit(points.map(point => ({ x: point.clock, y: point.avg })))
  return {
    source,
    samples: points.length,
    coveragePct: clamp((spanHours / requestedHours) * 100, 0, 100),
    avg: mean(averages),
    min: Math.min(...points.map(point => point.min)),
    max: Math.max(...maxes),
    p95: percentile(maxes, 0.95),
    last: averages[averages.length - 1],
    from: points[0].clock,
    to: points[points.length - 1].clock,
    item: item?.key_ ?? '',
    slopePerDay: fit.slopePerDay,
    daysToFull: fit.slopePerDay > 0.01 ? (100 - averages[averages.length - 1]) / fit.slopePerDay : null,
  }
}

/**
 * Classify a metric trend from two averages.
 * @param newer - shorter-window average.
 * @param older - longer-window average.
 * @returns `rising`, `falling`, or `stable`.
 */
function direction(newer, older) {
  if (newer === null || older === null) return 'unknown'
  const delta = newer - older
  if (delta > 5) return 'rising'
  if (delta < -5) return 'falling'
  return 'stable'
}

/**
 * Build a human-readable interpretation.
 * @param metrics - comparison model.
 * @returns bullet strings.
 */
function interpretations(metrics, io = {}, guest = {}) {
  const notes = []
  for (const [key, metric] of Object.entries(metrics)) {
    if (metric === null) continue
    const available = Object.keys(metric.periods).map(Number).sort((a, b) => a - b)
    const longestDays = available[available.length - 1]
    const long = metric.periods[String(longestDays)]
    if (long === undefined || long.samples === 0) continue
    const trend = available.length > 1
      ? direction(metric.periods[String(available[0])]?.avg ?? null, metric.periods[String(available[1])]?.avg ?? null)
      : 'unknown'
    if (key === 'disk') {
      const forecast = long.daysToFull === null ? 'no positive growth trend'
        : long.daysToFull <= 0 ? 'already full'
          : `full in ~${Math.max(1, Math.round(long.daysToFull))} days at the ${longestDays}d rate`
      const pressure = long.last >= 90 ? 'CRITICAL: filesystem is at or above 90%'
        : long.last >= 80 ? 'warning: filesystem is above 80%'
          : 'headroom is currently adequate'
      notes.push(`${metric.label}: last ${long.last?.toFixed(1) ?? 'n/a'}%, ${longestDays}d max ${long.max?.toFixed(1) ?? 'n/a'}%, ${pressure}, ${forecast}.`)
    } else if (key === 'memory') {
      const maxP95 = Math.max(...available.map(day => metric.periods[String(day)]?.p95 ?? 0))
      const pressure = (metric.periods[String(available[0])]?.avg ?? 0) >= 85 || maxP95 >= 90
        ? `memory pressure reached ${maxP95.toFixed(1)}% p95`
        : 'memory pressure is moderate'
      notes.push(`${metric.label}: ${available.map(day => `${day}d avg ${metric.periods[String(day)]?.avg?.toFixed(1) ?? 'n/a'}%`).join(', ')}, ${longestDays}d p95 ${long.p95?.toFixed(1) ?? 'n/a'}%, ${pressure}, trend ${trend}.`)
    } else if (key === 'cpu') {
      const maxP95 = Math.max(...available.map(day => metric.periods[String(day)]?.p95 ?? 0))
      const pressure = maxP95 >= 90
        ? `CPU saturation reached ${maxP95.toFixed(1)}% p95 in the window`
        : 'CPU headroom is adequate'
      notes.push(`${metric.label}: ${available.map(day => `${day}d p95 ${metric.periods[String(day)]?.p95?.toFixed(1) ?? 'n/a'}%`).join(', ')}, ${pressure}, trend ${trend}.`)
    }
  }
  if (io !== null && Object.keys(io).length > 0) {
    const target = io.readIops?.label?.replace(/^Disk read /u, '')
      ?? io.readBytes?.label?.replace(/^VPS (.+) read$/u, '$1')
      ?? 'device'
    const short = Object.values(io)[0]?.periods ?? {}
    const firstKey = Object.keys(short)[0]
    if (firstKey !== undefined) {
      const read = io.readIops?.periods[firstKey] ?? io.readBytes?.periods[firstKey]
      const write = io.writeIops?.periods[firstKey] ?? io.writeBytes?.periods[firstKey]
      const readAwait = io.readAwait?.periods[firstKey]
      const writeAwait = io.writeAwait?.periods[firstKey]
      const util = io.util?.periods[firstKey]
      const queue = io.queue?.periods[firstKey]
      if (read?.samples > 0 || write?.samples > 0) {
        const rateUnit = io.readBytes === undefined && io.readIops === undefined ? 'bytes' : io.readIops === undefined ? 'bytes' : 'ops'
        const parts = []
        const windowKeys = Object.keys(short)
        const readValues = windowKeys.map(day => formatIo(io.readIops?.periods[day]?.avg ?? io.readBytes?.periods[day]?.avg, rateUnit)).join(' / ')
        const writeValues = windowKeys.map(day => formatIo(io.writeIops?.periods[day]?.avg ?? io.writeBytes?.periods[day]?.avg, rateUnit)).join(' / ')
        if (read?.samples > 0) parts.push(`read ${readValues}`)
        if (write?.samples > 0) parts.push(`write ${writeValues}`)
        if (readAwait?.samples > 0) parts.push(`r_await ${formatIo(readAwait.avg, 'ms')}`)
        if (writeAwait?.samples > 0) parts.push(`w_await ${formatIo(writeAwait.avg, 'ms')}`)
        if (util?.samples > 0) parts.push(`util ${formatIo(util.avg, 'percent')}`)
        if (queue?.samples > 0) parts.push(`queue ${formatIo(queue.avg, 'number')}`)
        notes.push(`Disk I/O (${target}): ${parts.join(', ')}.`)
        const awaitValue = Math.max(readAwait?.avg ?? 0, writeAwait?.avg ?? 0)
        const utilValue = util?.avg ?? 0
        if (awaitValue >= 20) notes.push(`I/O latency is high (${awaitValue.toFixed(1)} ms average); check the backing storage and queue.`)
        if (utilValue >= 80) notes.push(`Device utilization is ${utilValue.toFixed(1)}%; the disk is saturated.`)
        if ((queue?.avg ?? 0) >= 1) notes.push(`Average queue depth is ${queue.avg.toFixed(2)}; requests are waiting.`)
      }
    }
  }
  if (guest !== null && Object.keys(guest).length > 0) {
    const vpsLabel = guest.cpu?.label?.replace(/ CPU$/u, '') ?? 'VPS'
    const first = Object.keys(guest.cpu?.periods ?? guest.memUsed?.periods ?? guest.memAvailable?.periods ?? {})[0]
    if (first !== undefined) {
      const cpu = guest.cpu?.periods[first]
      const used = guest.memUsed?.periods[first]
      const available = guest.memAvailable?.periods[first]
      const cpuP95Max = Math.max(...(guest.cpu === undefined ? [0] : Object.values(guest.cpu.periods).map(period => period.p95 ?? 0)))
      const memUsedMax = Math.max(...(guest.memUsed === undefined ? [0] : Object.values(guest.memUsed.periods).map(period => period.p95 ?? 0)))
      const parts = []
      if (cpu?.samples > 0) parts.push(`CPU p95 up to ${cpuP95Max.toFixed(1)}%`)
      if (used?.samples > 0) parts.push(`memory used up to ${memUsedMax.toFixed(1)}%`)
      if (available?.samples > 0) parts.push(`memory available ${formatIo(available.avg, 'size')}`)
      notes.push(`${vpsLabel}: ${parts.join(', ')}.`)
      const cpuP95 = Math.max(...(guest.cpu === undefined ? [0] : Object.values(guest.cpu.periods).map(period => period.p95 ?? 0)))
      const memP95 = Math.max(...(guest.memUsed === undefined ? [0] : Object.values(guest.memUsed.periods).map(period => period.p95 ?? 0)))
      if (cpuP95 >= 90 && memP95 >= 85) {
        notes.push(`${vpsLabel} has both CPU and memory pressure; fix the workload or resize the guest.`)
      } else if (cpuP95 >= 90) {
        notes.push(`${vpsLabel} is CPU-bound: memory has headroom, CPU does not.`)
      } else if (memP95 >= 85) {
        notes.push(`${vpsLabel} has memory pressure while CPU has headroom; check for a leak or an undersized memory limit.`)
      }
    }
  }
  return notes
}

/**
 * Compare CPU, RAM, and disk usage over several windows for one host.
 * @param client - Zabbix client.
 * @param options - host, periods, and caller cancellation.
 * @returns comparison model.
 */
export async function compareCapacity(client, options = {}) {
  const signal = options.signal
  const periods = (Array.isArray(options.periods) && options.periods.length > 0 ? options.periods : DEFAULT_PERIODS)
    .map(value => clamp(Number(value) || 7, 1, 365))
    .filter((value, index, all) => all.indexOf(value) === index)
    .sort((a, b) => a - b)
  const hostName = String(options.host ?? '').trim()
  const vps = typeof options.vps === 'string' ? options.vps.trim() : ''
  if (hostName === '' && vps === '') throw new Error('host or vps is required')
  let hosts
  if (hostName === '') {
    let found = await client.items({
      output: ['hostid'],
      filter: { key_: [`libvirt.qemu.agent.cpu.usage[${vps}]`] },
      limit: 1,
    }, { signal })
    if (found.length === 0) {
      found = await client.items({
        output: ['hostid'],
        filter: { key_: [`libvirt.qemu.agent.disk.read[${vps}]`] },
        limit: 1,
      }, { signal })
    }
    if (found.length === 0) throw new Error(`VPS not found: ${vps}`)
    hosts = await client.hosts({
      output: ['hostid', 'host', 'name', 'status'],
      selectHostGroups: ['groupid', 'name'],
      hostids: [found[0].hostid],
    }, { signal })
  } else {
    hosts = await client.hosts({
      output: ['hostid', 'host', 'name', 'status'],
      selectHostGroups: ['groupid', 'name'],
      filter: { host: [hostName] },
    }, { signal })
    if (hosts.length === 0) {
      hosts = await client.hosts({
        output: ['hostid', 'host', 'name', 'status'],
        selectHostGroups: ['groupid', 'name'],
        search: { host: hostName },
        limit: 20,
      }, { signal })
    }
  }
  if (hosts.length === 0) throw new Error(`Host not found: ${hostName}`)
  const host = hosts.find(candidate => candidate.host.toLowerCase() === hostName.toLowerCase()) ?? hosts[0]
  const items = await client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'lastvalue', 'units', 'value_type', 'state', 'lastclock', 'delay'],
    hostids: [host.hostid],
    monitored: true,
    limit: 5_000,
  }, { signal })
  const discovered = discoverMetrics(items, { vps })
  const metrics = {}
  for (const [key, metric] of Object.entries(discovered)) {
    if (metric === null) {
      metrics[key] = null
      continue
    }
    const windows = {}
    for (const days of periods) {
      windows[String(days)] = await readWindow(client, metric, days, signal)
    }
    metrics[key] = {
      label: metric.label,
      mount: metric.mount,
      key: metric.kind === 'item' ? metric.item.key_ : `${metric.available.key_} / ${metric.total.key_}`,
      periods: windows,
    }
  }
  const io = discoverIo(items, { vps })
  const ioMetrics = {}
  if (io !== null) {
    for (const [key, definition] of Object.entries(io.metrics)) {
      if (definition.item === undefined) continue
      const windows = {}
      for (const days of periods) {
        windows[String(days)] = await readWindow(client, { kind: 'item', item: definition.item, transform: value => value }, days, signal)
      }
      ioMetrics[key] = {
        label: definition.label,
        key: definition.item.key_,
        unit: definition.unit,
        periods: windows,
      }
    }
  }
  const guestDefinition = discoverGuest(items, vps)
  const guest = {}
  if (guestDefinition !== null) {
    for (const [key, definition] of Object.entries(guestDefinition)) {
      if (definition === null) continue
      const windows = {}
      for (const days of periods) {
        windows[String(days)] = definition.kind === 'ratio'
          ? await readWindow(client, definition, days, signal)
          : await readWindow(client, { kind: 'item', item: definition.item, transform: definition.transform }, days, signal)
      }
      guest[key] = {
        label: definition.label,
        key: definition.kind === 'ratio' ? `${definition.available.key_} / ${definition.total.key_}` : definition.item.key_,
        unit: definition.unit,
        periods: windows,
      }
    }
  }
  return {
    generatedAt: Math.floor(Date.now() / 1_000),
    host: {
      host: host.host,
      name: host.name,
      vps: vps === '' ? null : vps,
      status: String(host.status) === '0' ? 'monitored' : 'unmonitored',
      groups: (host.hostgroups ?? []).map(group => group.name),
    },
    periods,
    metrics,
    io: ioMetrics,
    ioTarget: io?.target ?? null,
    ioSource: io?.source ?? null,
    guest: Object.keys(guest).length === 0 ? null : guest,
    notes: interpretations(metrics, ioMetrics, guest),
  }
}

/**
 * Render the comparison as Markdown.
 * @param result - output of `compareCapacity`.
 * @returns Markdown.
 */
export function renderCapacity(result) {
  const periods = result.periods
  const lines = [
    `# Capacity comparison: ${result.host.host}`,
    '',
    `**Groups:** ${result.host.groups.join(', ') || 'none'} · **Status:** ${result.host.status}${result.host.vps === null ? '' : ` · **VPS:** ${result.host.vps}`} · **Generated:** ${timestamp(result.generatedAt)}`,
    '',
    `Windows: ${periods.map(day => `${day}d`).join(' / ')}. Averages are trend averages when trends exist; the p95 is computed from per-bucket maxima, not from raw samples.`,
    '',
    '## Comparison',
    '',
    '| Metric | ' + periods.map(day => `${day}d avg`).join(' | ') + ' | Direction | Whole-window extreme |',
    '| --- | ' + periods.map(() => '---').join(' | ') + ' | --- | --- |',
  ]
  for (const key of ['cpu', 'memory', 'disk']) {
    const metric = result.metrics[key]
    if (metric === null) {
      const label = key === 'cpu' ? 'CPU' : key === 'memory' ? 'RAM' : 'Disk'
      lines.push(`| ${label} | ${periods.map(() => 'n/a').join(' | ')} | unknown | no item |`)
      continue
    }
    const first = metric.periods[String(periods[0])]
    const last = metric.periods[String(periods[periods.length - 1])]
    const cells = periods.map(day => {
      const period = metric.periods[String(day)]
      return period.samples === 0 ? 'no data' : `${period.avg.toFixed(1)}%`
    })
    const extreme = last.samples === 0 ? 'n/a' : `max ${last.max.toFixed(1)}% / p95 ${last.p95.toFixed(1)}%`
    const second = metric.periods[String(periods[1] ?? periods[0])]
    const directionLabel = first.samples === 0 || second?.samples === 0 ? 'unknown'
      : first.avg - second.avg > 5 ? 'rising'
        : first.avg - second.avg < -5 ? 'falling'
          : 'stable'
    lines.push(`| ${metric.label} | ${cells.join(' | ')} | ${directionLabel} | ${extreme} |`)
  }
  const ioEntries = Object.entries(result.io ?? {})
  const longestKey = String(periods[periods.length - 1])
  lines.push('', `## Disk I/O${result.ioTarget === null ? '' : ` (${result.ioTarget})`}`, '')
  if (ioEntries.length === 0) {
    lines.push('No per-device `vfs.dev.*` counters or libvirt guest read/write items were found for this host.')
  } else {
    lines.push('| Metric | ' + periods.map(day => `${day}d avg`).join(' | ') + ` | ${periods[periods.length - 1]}d p95 | Coverage | Source |`)
    lines.push('| --- | ' + periods.map(() => '---').join(' | ') + ' | --- | --- | --- |')
    for (const [, metric] of ioEntries) {
      const long = metric.periods[longestKey]
      const cells = periods.map(day => {
        const period = metric.periods[String(day)]
        return period.samples === 0 ? 'no data' : formatIo(period.avg, metric.unit)
      })
      lines.push(`| ${metric.label} | ${cells.join(' | ')} | ${long.samples === 0 ? 'n/a' : formatIo(long.p95, metric.unit)} | ${long.coveragePct.toFixed(0)}% | ${long.source} |`)
    }
    lines.push('', 'Read/write rates are per second; await is milliseconds; utilization is percent. When several devices exist, the busiest device by current read+write is shown.')
  }
  if (result.guest !== null && result.guest !== undefined) {
    const guestEntries = Object.entries(result.guest)
    lines.push('', `## VPS CPU and memory${result.host.vps === null ? '' : ` (${result.host.vps})`}`, '')
    lines.push('| Metric | ' + periods.map(day => `${day}d avg`).join(' | ') + ` | ${periods[periods.length - 1]}d min | Coverage |`)
    lines.push('| --- | ' + periods.map(() => '---').join(' | ') + ' | --- | --- |')
    for (const [, metric] of guestEntries) {
      const long = metric.periods[longestKey]
      const cells = periods.map(day => {
        const period = metric.periods[String(day)]
        return period.samples === 0 ? 'no data' : formatIo(period.avg, metric.unit)
      })
      lines.push(`| ${metric.label} | ${cells.join(' | ')} | ${long.samples === 0 ? 'n/a' : formatIo(long.min, metric.unit)} | ${long.coveragePct.toFixed(0)}% |`)
    }
    lines.push('', 'CPU usage is compared directly with guest memory: used percent comes from `libvirt.qemu.agent.mem.pusage` (or available/total), and available memory is the raw `libvirt.qemu.agent.mem.available` series.')
  }
  lines.push('', '## Detail', '')
  for (const key of ['cpu', 'memory', 'disk']) {
    const metric = result.metrics[key]
    if (metric === null) continue
    lines.push(`### ${metric.label}`, '', `Item: \`${metric.key}\``, '')
    lines.push('| Window | Avg | P95 | Max | Min | Samples | Coverage | Source |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const day of periods) {
      const period = metric.periods[String(day)]
      if (period.samples === 0) {
        lines.push(`| ${day}d | n/a | n/a | n/a | n/a | 0 | 0% | none |`)
        continue
      }
      lines.push(`| ${day}d | ${period.avg.toFixed(1)}% | ${period.p95.toFixed(1)}% | ${period.max.toFixed(1)}% | ${period.min.toFixed(1)}% | ${period.samples} | ${period.coveragePct.toFixed(0)}% | ${period.source} |`)
    }
    const longest = metric.periods[String(periods[periods.length - 1])]
    if (longest.samples > 0 && longest.slopePerDay !== null) {
      lines.push('', `Long-window change: ${longest.slopePerDay >= 0 ? '+' : ''}${longest.slopePerDay.toFixed(2)} percentage points per day.`)
    }
    lines.push('')
  }
  lines.push('## Interpretation', '')
  if (result.notes.length === 0) {
    lines.push('No CPU, RAM, or disk series were found for this host. Check the item keys and monitoring templates.')
  } else {
    for (const note of result.notes) lines.push(`- ${note}`)
  }
  const missing = ['cpu', 'memory', 'disk'].filter(key => result.metrics[key] === null)
  if (missing.length > 0) {
    lines.push('', `Missing metrics: ${missing.join(', ')}. The host may use custom item keys or collect only raw I/O counters.`)
  }
  const short = []
  for (const day of periods) {
    const metric = result.metrics.disk ?? result.metrics.cpu ?? result.metrics.memory
    if (metric !== null && metric.periods[String(day)].samples > 0 && metric.periods[String(day)].coveragePct < 50) {
      short.push(`${day}d (${metric.periods[String(day)].coveragePct.toFixed(0)}% covered)`)
    }
  }
  if (short.length > 0) {
    lines.push('', `Limited history: ${short.join(', ')}. Treat those rows as partial, not as a full-window average.`)
  }
  return lines.join('\n')
}
