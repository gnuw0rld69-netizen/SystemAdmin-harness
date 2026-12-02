/**
 * Generic metric catalog and history reader.
 *
 * This is the escape hatch for metrics not named by `zabbix_capacity`: every
 * supported numeric item can be selected by exact item id or key, including
 * libvirt/KVM, Prometheus, network, storage, and application metrics. Catalog
 * output is bounded; history selection defaults to the caller's supplied id.
 */

import { itemKeyParams, itemKeyRoot, num, timestamp, truncate } from './util.js'
import { readNumericSeries, readTextSeries, summarizeNumericPoints } from './series.js'
import { resolveCapacityTarget } from './capacity.js'

/** Metric categories inferred from item key roots. */
const CATEGORIES = [
  ['network', /(^net\.|libvirt\.qemu\.agent\.bits\.|node\.metrics\.network|node\.metrics\.external\.interface|\.traffic\.)/u],
  ['disk-io', /(^vfs\.dev\.|libvirt\.qemu\.agent\.disk\.(read|write)|disk\.(read|write|iops|throughput)|node\.metrics\.disk\.io)/u],
  ['cpu', /(cpu|processor|pcpu|load)/u],
  ['memory', /(memory|swap|mem\.|mem_|pused)/u],
  ['filesystem', /(vfs\.fs\.|fs\.mountpoints|filesystem|inode)/u],
  ['kvm', /libvirt|kvm|virtualization/u],
  ['temperature', /temp|thermal|cooling|fan/u],
  ['power', /power|ups|battery|voltage/u],
  ['database', /mysql|postgres|mongodb|redis|odbc|clickhouse/u],
]

/**
 * Infer a broad category from an item key.
 * @param key - item key.
 * @returns category label.
 */
export function metricCategory(key) {
  const root = itemKeyRoot(key)
  const match = CATEGORIES.find(([, pattern]) => pattern.test(root))
  return match?.[0] ?? 'other'
}

/**
 * Return every item in a host/VPS catalog without dumping values into prompts.
 * @param client - Zabbix client.
 * @param options - host/VPS, filters, row cap, and cancellation.
 * @returns bounded item catalog and truncation metadata.
 */
export async function catalogMetrics(client, options = {}) {
  const target = await resolveCapacityTarget(client, options)
  const vps = String(options.vps ?? '').trim()
  const query = String(options.query ?? '').trim().toLowerCase()
  const category = String(options.category ?? '').trim()
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100))
  const includeUnsupported = options.includeUnsupported === true
  const groups = new Map()
  for (const item of target.items) {
    const itemCategory = metricCategory(item.key_)
    if (category !== '' && itemCategory !== category) continue
    if (includeUnsupported !== true && String(item.state) === '1') continue
    if (query !== '' && !`${item.key_} ${item.name}`.toLowerCase().includes(query)) continue
    if (vps !== '' && itemKeyParams(item.key_)[0]?.split('.')[0] !== vps
      && !['libvirt.kvm.domain.status', 'libvirt.qemu.os.name'].includes(itemKeyRoot(item.key_))) continue
    const entry = groups.get(itemCategory) ?? { count: 0, roots: new Map(), examples: [] }
    entry.count += 1
    const root = itemKeyRoot(item.key_)
    entry.roots.set(root, (entry.roots.get(root) ?? 0) + 1)
    if (entry.examples.length < limit) {
      entry.examples.push({
        itemid: item.itemid, key: item.key_, name: item.name, units: item.units ?? '',
        type: item.value_type, state: item.state, last: item.lastvalue, lastclock: item.lastclock,
      })
    }
    groups.set(itemCategory, entry)
  }
  return {
    generatedAt: Math.floor(Date.now() / 1_000),
    host: { host: target.host.host, name: target.host.name, vps: vps || null },
    inventory: { scanned: target.items.length, truncated: target.itemsTruncated },
    groups: [...groups.entries()].map(([name, entry]) => ({
      name, count: entry.count,
      roots: [...entry.roots.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([key, count]) => ({ key, count })),
      examples: entry.examples,
    })),
  }
}

/**
 * Read an arbitrary metric's history or trend with full numeric statistics.
 * @param client - Zabbix client.
 * @param options - host/VPS and exact item id/key, window, and source.
 * @returns series summary and a bounded downsampled tail.
 */
export async function readMetricHistory(client, options = {}) {
  const itemId = String(options.item_id ?? '').trim()
  const itemKey = String(options.item_key ?? '').trim()
  if (itemId === '' && itemKey === '') throw new Error('item_id or item_key is required')
  let items = await client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'units', 'value_type', 'lastvalue', 'lastclock', 'state', 'error', 'delay'],
    itemids: itemId === '' ? undefined : [itemId],
    filter: itemKey === '' ? undefined : { key_: [itemKey] },
    limit: 100,
  }, { signal: options.signal })
  if (options.host !== undefined && options.host !== '') {
    const target = await resolveCapacityTarget(client, { host: options.host, signal: options.signal })
    items = items.filter(item => String(item.hostid) === String(target.host.hostid))
  }
  if (vpsFilterMismatch(items, options.vps)) items = items.filter(item => {
    const params = itemKeyParams(item.key_)
    const key = itemKeyRoot(item.key_)
    const raw = params[0]
    if (raw === undefined) return false
    // `.0`/`.1` in interface parameters are the guest's NICs; the parameter
    // before the dot is the guest id. Other keys use the guest id verbatim.
    return String(raw).split('.')[0] === String(vps)
  })
  if (items.length === 0) throw new Error('Item not found, or it does not belong to the requested host/VPS')
  if (items.length > 1) throw new Error(`Item key is ambiguous across hosts; pass host or item_id (${items.length} matches)`)
  const item = items[0]
  const hours = Math.min(8760, Math.max(1, Number(options.window_hours) || 24))
  const limit = Math.min(50_000, Math.max(1, Number(options.limit) || 5_000))
  const now = Math.floor(Date.now() / 1_000)
  const numeric = ['0', '3'].includes(String(item.value_type))
  let result
  if (numeric) {
    const series = await readNumericSeries(client, item, {
      timeFrom: now - hours * 3_600, timeTill: now, limit,
      source: options.source ?? 'auto', signal: options.signal,
    })
    result = {
      source: series.source,
      stats: summarizeNumericPoints(series.points, { source: series.source, requestedHours: hours, item, truncated: series.truncated }),
      series: downsampleSeries(series.points, 60),
    }
  } else {
    const series = await readTextSeries(client, item, { timeFrom: now - hours * 3_600, timeTill: now, limit, signal: options.signal })
    result = { source: series.source, stats: null, series: downsampleSeries(series.points, 60), truncated: series.truncated }
  }
  return {
    generatedAt: now,
    item: { itemid: item.itemid, hostid: item.hostid, key: item.key_, name: item.name, units: item.units ?? '', valueType: item.value_type, state: item.state, error: item.error },
    windowHours: hours,
    ...result,
  }
}

/**
 * Verify an item belongs to the selected VPS parameter when one is supplied.
 * @param items - item rows.
 * @param vps - guest id.
 * @returns whether the item list does not match.
 */
function vpsFilterMismatch(items, vps) {
  if (vps === undefined || vps === '') return false
  return items.some(item => itemKeyParams(item.key_)[0]?.split('.')[0] !== String(vps))
}

/**
 * Sample a series uniformly while retaining both endpoints.
 * @param points - chronological points.
 * @param max - maximum returned points.
 * @returns sampled points.
 */
function downsampleSeries(points, max) {
  if (points.length <= max) return points
  return Array.from({ length: max }, (_, index) => points[Math.round(index * (points.length - 1) / (max - 1))])
}

/**
 * Render a compact metric catalog with exact keys for follow-up history calls.
 * @param result - catalog result.
 * @returns Markdown.
 */
export function renderMetricCatalog(result) {
  const lines = [
    `# Metric catalog: ${result.host.host}${result.host.vps === null ? '' : ` / ${result.host.vps}`}`, '',
    `Scanned ${result.inventory.scanned} monitored item(s)${result.inventory.truncated ? ' (catalog cap reached)' : ''}. Use an exact key or item id with zabbix_metric_history.`, '',
  ]
  if (result.groups.length === 0) lines.push('No metrics matched the filters.')
  for (const group of result.groups) {
    lines.push(`## ${group.name}: ${group.count}`, '')
    lines.push(group.roots.map(root => `\`${root.key}\` (${root.count})`).join(', '), '')
    lines.push('| Item id | Key | Units | State | Last |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const item of group.examples) {
      lines.push(`| ${item.itemid} | \`${item.key}\` | ${item.units || '—'} | ${item.state === '1' ? 'unsupported' : 'ok'} | ${truncate(item.last, 40)} |`)
    }
    if (group.count > group.examples.length) lines.push('', `_${group.count - group.examples.length} more item(s) in this category; narrow with query or category._`)
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Render any numeric or text metric history.
 * @param result - history result.
 * @returns Markdown.
 */
export function renderMetricHistory(result) {
  const lines = [
    `# ${result.item.name}`, '',
    `**Item id:** ${result.item.itemid} · **Key:** \`${result.item.key}\` · **Units:** ${result.item.units || 'none'} · **Window:** ${result.windowHours} h · **Source:** ${result.source}`, '',
  ]
  if (result.stats === null) {
    lines.push('| Time | Value |', '| --- | --- |')
    for (const point of result.series) lines.push(`| ${timestamp(point.clock)} | ${truncate(point.value, 120)} |`)
  } else {
    lines.push('| Statistic | Value |', '| --- | --- |')
    for (const [key, label] of [['last', 'Last'], ['avg', 'Average'], ['min', 'Minimum'], ['max', 'Maximum'], ['p95', 'P95'], ['samples', 'Samples'], ['coveragePct', 'Coverage']]) {
      const value = result.stats[key]
      lines.push(`| ${label} | ${value === null ? 'n/a' : key === 'coveragePct' ? `${value.toFixed(0)}%` : num(value, 3)} |`)
    }
    lines.push('', '| Time | Average | Minimum | Maximum |', '| --- | --- | --- | --- |')
    for (const point of result.series.slice(-12)) lines.push(`| ${timestamp(point.clock)} | ${num(point.avg, 3)} | ${num(point.min, 3)} | ${num(point.max, 3)} |`)
    if (result.stats.truncated) lines.push('', 'History cap reached; statistics cover the returned sample, not necessarily the entire window.')
  }
  return lines.join('\n')
}
