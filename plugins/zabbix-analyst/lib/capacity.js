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
  timestamp,
} from './util.js'
import { readRatioWindows, readSingleWindows } from './series.js'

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
    if (guest !== undefined) return { kind: 'item', item: guest, label: `VPS ${vps} CPU`, transform: value => clamp(value, 0, 100), swapExtrema: false }
    return null
  }
  const exact = items.find(item => item.key_ === 'system.cpu.util')
  if (exact !== undefined) return { kind: 'item', item: exact, label: 'CPU', transform: value => clamp(value, 0, 100) }
  const node = items.find(item => item.key_ === 'node.metrics.pcpu.util')
  if (node !== undefined) return { kind: 'item', item: node, label: 'CPU', transform: value => clamp(value, 0, 100) }
  const idle = items.find(item => itemKeyRoot(item.key_) === 'system.cpu.util' && itemKeyParams(item.key_)[1]?.toLowerCase() === 'idle')
  if (idle !== undefined) return { kind: 'item', item: idle, label: 'CPU', transform: value => clamp(100 - value, 0, 100), swapExtrema: true }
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
    return null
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
    return null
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
        ? 100 * (numeric(pair.used.lastvalue) / numeric(pair.total.lastvalue))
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
  const numericGuest = (root, label, unit) => {
    const item = pick(root)
    return item === undefined ? null : { label, item, unit, transform: value => Math.max(0, value) }
  }
  const bytesDescriptor = (root, label) => {
    const item = pick(root)
    if (item === undefined) return null
    const value = Number(item.lastvalue)
    return { label, key: item.key_, value: Number.isFinite(value) ? value : null, unit: 'size', item }
  }
  const countDescriptor = (root, label) => {
    const item = pick(root)
    if (item === undefined) return null
    const value = Number(item.lastvalue)
    return { label, key: item.key_, value: Number.isFinite(value) ? value : null, unit: 'number', item }
  }
  return {
    cpu: cpu === undefined ? null : { label: `VPS ${vps} CPU`, item: cpu, unit: 'percent', transform: value => clamp(value, 0, 100) },
    memAvailable: memAvailable === undefined ? null : { label: `VPS ${vps} memory available`, item: memAvailable, unit: 'size', transform: value => Math.max(0, value) },
    memUsed,
    vcpus: countDescriptor('libvirt.qemu.agent.cpu.vcpus', `VPS ${vps} vCPU raw count`),
    memUsedBytes: bytesDescriptor('libvirt.qemu.agent.mem.usage', `VPS ${vps} memory used bytes`),
    memTotalBytes: bytesDescriptor('libvirt.qemu.agent.mem.total', `VPS ${vps} memory total bytes`),
    diskUsedBytes: bytesDescriptor('libvirt.qemu.agent.disk.used', `VPS ${vps} disk used bytes`),
    diskSizeBytes: bytesDescriptor('libvirt.qemu.agent.disk.size', `VPS ${vps} disk size bytes`),
    status: countDescriptor('libvirt.qemu.agent.status', `VPS ${vps} agent status`),
    osName: pick('libvirt.qemu.os.name')?.lastvalue ?? null,
    domainStatus: pick('libvirt.kvm.domain.status')?.lastvalue ?? null,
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
 * Select network receive/transmit counters for a VPS or the busiest guest.
 * @param items - all host items.
 * @param options - optional VPS id.
 * @returns network descriptor or null.
 */
export function discoverNetwork(items, options = {}) {
  const vps = options.vps ?? ''
  const pairs = new Map()
  for (const item of items) {
    const root = itemKeyRoot(item.key_)
    if (root !== 'libvirt.qemu.agent.bits.rx' && root !== 'libvirt.qemu.agent.bits.tx') continue
    const raw = itemKeyParams(item.key_)[0]
    if (raw === undefined) continue
    const guest = raw.split('.')[0]
    if (vps !== '' && guest !== vps) continue
    const pair = pairs.get(raw) ?? { guest, target: raw }
    if (root.endsWith('.rx')) pair.rx = item
    else pair.tx = item
    pairs.set(raw, pair)
  }
  const complete = [...pairs.values()].filter(pair => pair.rx !== undefined || pair.tx !== undefined)
  if (complete.length === 0) return null
  complete.sort((a, b) => ((Number(b.rx?.lastvalue) || 0) + (Number(b.tx?.lastvalue) || 0))
    - ((Number(a.rx?.lastvalue) || 0) + (Number(a.tx?.lastvalue) || 0)))
  const best = complete[0]
  return {
    target: best.target,
    guest: best.guest,
    metrics: {
      rx: { label: `Network RX ${best.target}`, item: best.rx, unit: 'bytes', transform: value => Math.max(0, value) },
      tx: { label: `Network TX ${best.target}`, item: best.tx, unit: 'bytes', transform: value => Math.max(0, value) },
    },
  }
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
 * Resolve a host or VPS to one unambiguous host and its complete item catalog.
 * @param client - Zabbix client.
 * @param options - host name, VPS id, cancellation, and item cap.
 * @returns host, items, and whether the item cap was reached.
 */
export async function resolveCapacityTarget(client, options = {}) {
  const signal = options.signal
  const hostName = String(options.host ?? '').trim()
  const vps = typeof options.vps === 'string' ? options.vps.trim() : ''
  if (hostName === '' && vps === '') throw new Error('host or vps is required')
  let host
  if (hostName === '') {
    const keys = [
      'cpu.usage', 'cpu.vcpus', 'mem.available', 'mem.total', 'mem.usage', 'mem.pusage',
      'disk.read', 'disk.write', 'disk.used', 'disk.size', 'disk.pused', 'status',
    ].map(suffix => `libvirt.qemu.agent.${suffix}[${vps}]`)
    const found = await client.items({ output: ['hostid', 'key_'], filter: { key_: keys }, limit: 100 }, { signal })
    const hostIds = [...new Set(found.map(item => String(item.hostid)))]
    if (hostIds.length === 0) throw new Error(`VPS not found: ${vps}`)
    if (hostIds.length > 1) throw new Error(`VPS id ${vps} exists on multiple hosts; pass host explicitly`)
    const hosts = await client.hosts({
      output: ['hostid', 'host', 'name', 'status'], selectHostGroups: ['groupid', 'name'], hostids: hostIds,
    }, { signal })
    host = hosts[0]
  } else {
    let hosts = await client.hosts({
      output: ['hostid', 'host', 'name', 'status'], selectHostGroups: ['groupid', 'name'], filter: { host: [hostName] },
    }, { signal })
    if (hosts.length === 0) {
      hosts = await client.hosts({
        output: ['hostid', 'host', 'name', 'status'], selectHostGroups: ['groupid', 'name'], search: { host: hostName }, limit: 20,
      }, { signal })
    }
    if (hosts.length === 0) throw new Error(`Host not found: ${hostName}`)
    const exact = hosts.filter(candidate => candidate.host.toLowerCase() === hostName.toLowerCase())
    if (exact.length === 1) host = exact[0]
    else if (exact.length === 0 && hosts.length === 1) host = hosts[0]
    else throw new Error(`Host name is ambiguous: ${hostName} matches ${hosts.map(row => row.host).join(', ')}`)
  }
  if (host === undefined) throw new Error(`Target host could not be resolved: ${hostName || vps}`)
  const itemLimit = options.itemLimit ?? 10_000
  const items = await client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'lastvalue', 'units', 'value_type', 'state', 'error', 'lastclock', 'delay'],
    hostids: [host.hostid], monitored: true, sortfield: ['key_'], sortorder: 'ASC', limit: itemLimit,
  }, { signal })
  return { host, items, itemsTruncated: items.length >= itemLimit }
}

/**
 * Resolve promises with bounded concurrency.
 * @param entries - input values.
 * @param limit - maximum active workers.
 * @param fn - async mapper.
 * @returns mapped values in input order.
 */
async function mapConcurrent(entries, limit, fn) {
  const results = new Array(entries.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, entries.length) }, async () => {
    while (next < entries.length) {
      const index = next
      next += 1
      results[index] = await fn(entries[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Compare all supported host or VPS metrics over several windows.
 * @param client - Zabbix client.
 * @param options - host, periods, VPS id, series source, and cancellation.
 * @returns comparison model.
 */
export async function compareCapacity(client, options = {}) {
  const signal = options.signal
  const periods = (Array.isArray(options.periods) && options.periods.length > 0 ? options.periods : DEFAULT_PERIODS)
    .map(value => clamp(Number(value) || 7, 1, 365))
    .filter((value, index, all) => all.indexOf(value) === index)
    .sort((a, b) => a - b)
  const vps = typeof options.vps === 'string' ? options.vps.trim() : ''
  const target = await resolveCapacityTarget(client, { ...options, vps, signal })
  const { host, items } = target
  const now = Math.floor(Date.now() / 1_000)
  const seriesCache = new Map()
  const readWindows = (metric) => {
    if (metric.kind === 'item' && metric.item === undefined) return Promise.resolve(null)
    if (metric.kind === 'ratio' && (metric.available === undefined || metric.total === undefined)) return Promise.resolve(null)
    if (metric.kind === 'ratio-used' && (metric.used === undefined || metric.total === undefined)) return Promise.resolve(null)
    const cacheKey = metric.kind === 'item'
      ? `${metric.item.itemid}:${metric.swapExtrema === true}:${metric.transform?.toString() ?? 'identity'}`
      : `${metric.kind}:${metric.kind === 'ratio-used' ? metric.used.itemid : metric.available.itemid}:${metric.total.itemid}`
    let pending = seriesCache.get(cacheKey)
    if (pending === undefined) {
      pending = metric.kind === 'item'
        ? readSingleWindows(client, metric.item, periods, {
          now, signal, source: options.source, transform: metric.transform, swapExtrema: metric.swapExtrema,
        })
        : readRatioWindows(client, metric, periods, { now, signal, source: options.source })
      seriesCache.set(cacheKey, pending)
    }
    return pending
  }
  const buildMetric = async (metric, extra = {}) => {
    const descriptor = metric.kind === undefined && metric.item !== undefined
      ? { ...metric, kind: 'item' }
      : metric
    const periodsForMetric = await readWindows(descriptor)
    if (periodsForMetric === null) return null
    return {
      ...extra,
      key: descriptor.kind === 'item' ? descriptor.item.key_ : `${descriptor.kind === 'ratio-used' ? descriptor.used.key_ : descriptor.available.key_} / ${descriptor.total.key_}`,
      periods: periodsForMetric,
    }
  }

  const discovered = discoverMetrics(items, { vps })
  const metricValues = await mapConcurrent(Object.entries(discovered), 4, async ([key, metric]) => [
    key,
    metric === null ? null : await buildMetric(metric, { label: metric.label, mount: metric.mount }),
  ])
  const metrics = Object.fromEntries(metricValues)

  const io = discoverIo(items, { vps })
  const ioValues = io === null ? [] : await mapConcurrent(Object.entries(io.metrics), 4, async ([key, definition]) => [
    key,
    definition.item === undefined ? null : await buildMetric({ kind: 'item', item: definition.item, transform: value => Math.max(0, value) }, {
      label: definition.label, unit: definition.unit,
    }),
  ])
  const ioMetrics = Object.fromEntries(ioValues.filter(([, value]) => value !== null))

  const guestDefinition = discoverGuest(items, vps)
  const guestValues = guestDefinition === null ? [] : await mapConcurrent(Object.entries(guestDefinition), 4, async ([key, definition]) => {
    if (definition === null || definition === undefined || definition.item === undefined && definition.kind !== 'ratio') return [key, null]
    if (definition.value !== undefined) return [key, definition]
    return [key, await buildMetric(definition, { label: definition.label, unit: definition.unit })]
  })
  const guest = Object.fromEntries(guestValues.filter(([, value]) => value !== null))

  const network = discoverNetwork(items, { vps })
  const networkValues = network === null ? [] : await mapConcurrent(Object.entries(network.metrics), 2, async ([key, definition]) => [
    key,
    definition.item === undefined ? null : await buildMetric({ kind: 'item', item: definition.item, transform: definition.transform }, {
      label: definition.label, unit: definition.unit,
    }),
  ])
  const networkMetrics = Object.fromEntries(networkValues.filter(([, value]) => value !== null))

  const guestInfo = guestDefinition === null ? null : { osName: guestDefinition.osName, domainStatus: guestDefinition.domainStatus }
  const result = {
    generatedAt: now,
    host: {
      host: host.host, name: host.name, vps: vps === '' ? null : vps,
      status: String(host.status) === '0' ? 'monitored' : 'unmonitored',
      groups: (host.hostgroups ?? []).map(group => group.name),
    },
    periods,
    metrics,
    io: ioMetrics,
    ioTarget: io?.target ?? null,
    ioSource: io?.source ?? null,
    guest: Object.keys(guest).length === 0 ? null : guest,
    guestInfo,
    network: networkMetrics,
    networkTarget: network?.target ?? null,
    items: { total: items.length, truncated: target.itemsTruncated },
    notes: interpretations(metrics, ioMetrics, guest),
  }
  if (network !== null && Object.keys(networkMetrics).length > 0) {
    const text = periods.map(days => {
      const rx = networkMetrics.rx?.periods[String(days)]
      const tx = networkMetrics.tx?.periods[String(days)]
      return `${days}d RX ${formatIo(rx?.avg, 'bytes')} / TX ${formatIo(tx?.avg, 'bytes')}`
    }).join(', ')
    result.notes.push(`Network traffic (${network.target}): ${text}. Link capacity is not known, so traffic volume alone does not prove saturation.`)
  }
  return result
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
    `**Groups:** ${result.host.groups.join(', ') || 'none'} · **Status:** ${result.host.status}${result.host.vps === null ? '' : ` · **VPS:** ${result.host.vps}`}${result.guestInfo?.domainStatus ? ` (${result.guestInfo.domainStatus})` : ''}${result.guestInfo?.osName ? ` · **OS:** ${result.guestInfo.osName}` : ''} · **Generated:** ${timestamp(result.generatedAt)}`,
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
  const networkEntries = Object.entries(result.network ?? {})
  lines.push('', `## Network traffic${result.networkTarget === null ? '' : ` (${result.networkTarget})`}`, '')
  if (networkEntries.length === 0) {
    lines.push('No network RX/TX series were found. Traffic is unavailable rather than zero.')
  } else {
    lines.push('| Direction | ' + periods.map(day => `${day}d avg`).join(' | ') + ` | ${periods[periods.length - 1]}d p95 | Coverage |`)
    lines.push('| --- | ' + periods.map(() => '---').join(' | ') + ' | --- | --- |')
    for (const [, metric] of networkEntries) {
      const long = metric.periods[longestKey]
      const cells = periods.map(day => formatIo(metric.periods[String(day)]?.avg, metric.unit))
      lines.push(`| ${metric.label} | ${cells.join(' | ')} | ${formatIo(long.p95, metric.unit)} | ${long.coveragePct.toFixed(0)}% |`)
    }
  }
  if (result.guest !== null && result.guest !== undefined) {
    const guestEntries = Object.entries(result.guest)
    lines.push('', `## VPS CPU and memory${result.host.vps === null ? '' : ` (${result.host.vps})`}`, '')
    lines.push('| Metric | ' + periods.map(day => `${day}d avg`).join(' | ') + ` | ${periods[periods.length - 1]}d min | Coverage |`)
    lines.push('| --- | ' + periods.map(() => '---').join(' | ') + ' | --- | --- |')
    for (const [, metric] of guestEntries) {
      if (metric.value !== undefined) {
        lines.push(`| ${metric.label} | ${formatIo(metric.value, metric.unit)} | ${periods.slice(1).map(() => 'current').join(' | ')} | current | current |`)
        continue
      }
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
  if (result.items?.truncated) {
    lines.push('', 'The host item catalog reached its configured cap; missing metrics must be queried by exact key before treating them as absent.')
  }
  const truncatedMetrics = [...Object.values(result.metrics), ...Object.values(result.io ?? {}), ...Object.values(result.guest ?? {}), ...Object.values(result.network ?? {})]
    .filter(metric => metric !== null && metric.periods !== undefined && Object.values(metric.periods).some(period => period.truncated))
  if (truncatedMetrics.length > 0) {
    lines.push('', `History limit reached for: ${truncatedMetrics.map(metric => metric.label).join(', ')}. These averages are capped samples, not complete-window values.`)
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
