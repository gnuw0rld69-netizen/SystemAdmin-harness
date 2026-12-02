/**
 * Zabbix monitoring assessment engine.
 *
 * `analyze()` collects a bounded snapshot of the monitored estate, derives
 * findings from explicit rules, scores five categories, and produces
 * prioritized recommendations. Collectors are fault-tolerant: one unavailable
 * API section degrades the report with a warning instead of failing the whole
 * audit.
 */

import {
  CATEGORY_LABELS,
  SCORE_WEIGHTS,
  SEVERITY_NAMES,
} from './constants.js'
import {
  age,
  clamp,
  duration,
  errorMessage,
  itemKeyParams,
  itemKeyRoot,
  linearFit,
  mean,
  parseDelay,
  timestamp,
  truncate,
} from './util.js'

/** Severity weight used to rank open problems. */
const PROBLEM_WEIGHT = { 0: 0.2, 1: 0.5, 2: 1, 3: 3, 4: 6, 5: 12 }

/**
 * Item-key searches that identify capacity and health metrics.
 *
 * The Zabbix API combines several `search.key_` values with AND on some
 * releases and OR on others, so each family is queried separately and the
 * results are merged by item id.
 */
const CAPACITY_SEARCHES = [
  'system.cpu.util',
  'system.cpu.load',
  'vm.memory.utilization',
  'vm.memory.size',
  'system.swap.size',
  'vfs.fs.size',
  'vfs.fs.inode',
  'node.metrics.pcpu.util',
  'node.metrics.memory',
  'node.metrics.swap',
  'node.metrics.fs.mountpoints.pused',
  'node.metrics.fs.mountpoints.total',
  'node.metrics.fs.mountpoints.available',
  'net.if.',
  'system.uptime',
  'agent.ping',
]

/**
 * Read queue depth, falling back to the server's `zabbix[queue]` internal item.
 *
 * Zabbix 7.0 no longer exposes `queue.get` on every installation; the internal
 * item is the supported substitute and measures the same backlog.
 * @param client - Zabbix client.
 * @param signal - caller cancellation.
 * @returns queue count, oldest delayed check, and the data source.
 */
export async function readQueue(client, signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('Zabbix request cancelled')
  try {
    const rows = await client.queue({ output: ['itemid', 'nextcheck'], limit: 1_000 }, { signal })
    const oldest = rows.length === 0 ? 0 : Math.min(...rows.map(row => Number(row.nextcheck) || 0))
    return { count: rows.length, oldest, source: 'queue.get' }
  } catch (error) {
    if (signal?.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError') throw error
    const items = await client.items({
      output: ['itemid', 'key_', 'lastvalue', 'lastclock'],
      search: { key_: 'zabbix[queue]' },
      limit: 50,
    }, { signal })
    const live = items
      .filter(item => String(item.key_) === 'zabbix[queue]' && Number(item.lastclock) > 0)
      .sort((a, b) => Number(b.lastclock) - Number(a.lastclock))
    if (live.length === 0) throw error
    return {
      count: Number(live[0].lastvalue) || 0,
      oldest: 0,
      source: 'internal zabbix[queue] item',
      degraded: String(error?.message ?? error),
    }
  }
}

/**
 * Run one safe collector.
 * @param warnings - array receiving collector failures.
 * @param label - human-readable collector name.
 * @param fn - async collector.
 * @returns the collector value, or null on failure.
 */
async function safeCollect(warnings, label, fn) {
  try {
    return await fn()
  } catch (error) {
    if (error?.code === 'ABORTED' || error?.name === 'AbortError') throw error
    warnings.push(`${label}: ${errorMessage(error)}`)
    return null
  }
}

/**
 * Fetch hosts with the fields needed by every rule.
 * @param client - Zabbix client.
 * @param params - additional `host.get` filters.
 * @param signal - caller cancellation.
 * @returns host rows.
 */
function fetchHosts(client, params, signal) {
  return client.hosts({
    output: ['hostid', 'host', 'name', 'status'],
    selectInterfaces: ['interfaceid', 'type', 'main', 'available', 'error', 'ip', 'dns', 'port'],
    selectHostGroups: ['groupid', 'name'],
    selectParentTemplates: ['templateid', 'name'],
    sortfield: ['host'],
    ...params,
  }, { signal })
}

/**
 * Resolve a host or host group name to scope identifiers.
 * @param client - Zabbix client.
 * @param options - analysis options.
 * @param signal - caller cancellation.
 * @returns scope descriptor.
 * @throws Error when the target is missing or ambiguous.
 */
export async function resolveScope(client, options, signal) {
  const target = typeof options.target === 'string' ? options.target.trim() : ''
  if (options.scope === 'instance') {
    return { kind: 'instance', label: 'whole instance' }
  }
  if (target === '') throw new Error(`scope "${options.scope}" requires a target host or host group`)
  if (options.scope === 'group') {
    const exact = await client.hostGroups({
      output: ['groupid', 'name'],
      filter: { name: [target] },
    }, { signal })
    let matches = exact
    if (matches.length === 0) {
      matches = await client.hostGroups({
        output: ['groupid', 'name'],
        search: { name: target },
        limit: 20,
      }, { signal })
    }
    if (matches.length === 0) throw new Error(`Zabbix host group not found: ${target}`)
    if (matches.length > 1) {
      throw new Error(`Zabbix host group name is ambiguous: ${target} matches ${matches.map(group => group.name).join(', ')}`)
    }
    return {
      kind: 'group',
      label: `host group "${matches[0].name}"`,
      groupIds: [matches[0].groupid],
      groupName: matches[0].name,
    }
  }
  if (options.scope === 'host') {
    let hosts = await client.hosts({
      output: ['hostid', 'host', 'name'],
      filter: { host: [target] },
    }, { signal })
    if (hosts.length === 0) {
      hosts = await client.hosts({
        output: ['hostid', 'host', 'name'],
        search: { host: target },
        limit: 20,
      }, { signal })
    }
    if (hosts.length === 0) throw new Error(`Zabbix host not found: ${target}`)
    let host = hosts.find(candidate => candidate.host.toLowerCase() === target.toLowerCase())
    if (host === undefined) host = hosts.length === 1 ? hosts[0] : undefined
    if (host === undefined) {
      throw new Error(`Zabbix host name is ambiguous: ${target} matches ${hosts.map(candidate => candidate.host).join(', ')}`)
    }
    return { kind: 'host', label: `host "${host.host}"`, hostIds: [host.hostid], hostName: host.host }
  }
  throw new Error(`Unknown scope: ${options.scope}`)
}

/**
 * Convert an interface availability value to a label.
 * @param value - API value.
 * @returns `available`, `unavailable`, or `unknown`.
 */
function availabilityLabel(value) {
  return value === '1' || value === 1 ? 'available' : value === '2' || value === 2 ? 'unavailable' : 'unknown'
}

/**
 * Build the per-host capacity view from discovered items.
 * @param items - capacity item rows.
 * @returns map of host id to metrics.
 */
export function capacityByHost(items) {
  const hosts = new Map()
  const forHost = (hostid) => {
    let entry = hosts.get(hostid)
    if (entry === undefined) {
      entry = { cpu: null, memory: null, swap: null, load: null, uptime: null, ping: null, disks: [], inodes: [], interfaceErrors: [], memoryAvailable: null, memoryTotal: null, swapFree: null, swapTotal: null, diskTotals: new Map(), diskAvailable: new Map() }
      hosts.set(hostid, entry)
    }
    return entry
  }
  const value = (item) => {
    const parsed = Number(item.lastvalue)
    return Number.isFinite(parsed) ? parsed : null
  }
  for (const item of items) {
    const key = String(item.key_ ?? '')
    const root = itemKeyRoot(key)
    const params = itemKeyParams(key)
    const entry = forHost(item.hostid)
    const current = value(item)
    if (current === null) continue
    if (root === 'system.cpu.util') {
      if (params.length === 0) entry.cpu = { value: current, key, itemid: item.itemid }
      else if (params[1]?.toLowerCase() === 'idle' && entry.cpu === null) entry.cpu = { value: clamp(100 - current, 0, 100), key, itemid: item.itemid }
    } else if (root === 'vm.memory.utilization') {
      entry.memory = { value: current, key, itemid: item.itemid }
    } else if (root === 'vm.memory.size' && params[0]?.toLowerCase() === 'pused' && entry.memory === null) {
      entry.memory = { value: current, key, itemid: item.itemid }
    } else if (root === 'vm.memory.size' && params[0]?.toLowerCase() === 'available') {
      entry.memoryAvailable = current
    } else if (root === 'vm.memory.size' && params[0]?.toLowerCase() === 'total') {
      entry.memoryTotal = current
    } else if (root === 'node.metrics.pcpu.util') {
      entry.cpu = { value: current, key, itemid: item.itemid }
    } else if (root === 'node.metrics.memory.available.duplicate' || root === 'node.metrics.memory.available') {
      entry.memoryAvailable = current
    } else if (root === 'node.metrics.memory.total' || root === 'node.metrics.memory.total.duplicate') {
      entry.memoryTotal = current
    } else if (root === 'node.metrics.swap.free') {
      entry.swapFree = current
    } else if (root === 'node.metrics.swap.total') {
      entry.swapTotal = current
    } else if (root === 'node.metrics.fs.mountpoints.pused') {
      entry.disks.push({ mount: params[0] ?? '?', value: current, key, itemid: item.itemid, source: 'pused' })
    } else if (root === 'node.metrics.fs.mountpoints.total') {
      entry.diskTotals.set(params[0] ?? '?', current)
    } else if (root === 'node.metrics.fs.mountpoints.available') {
      const mount = params[0] ?? '?'
      const total = entry.diskTotals.get(mount)
      entry.diskAvailable.set(mount, { value: current, key, itemid: item.itemid })
    } else if (root === 'system.swap.size' && (params[1]?.toLowerCase() === 'pused' || params[1]?.toLowerCase() === 'pfree')) {
      entry.swap = { value: params[1].toLowerCase() === 'pfree' ? 100 - current : current, key, itemid: item.itemid }
    } else if (root === 'system.cpu.load' && params[0]?.toLowerCase() === 'percpu') {
      entry.load = { value: current, key, itemid: item.itemid }
    } else if (root === 'system.uptime') {
      entry.uptime = { value: current, key, itemid: item.itemid }
    } else if (root === 'agent.ping') {
      entry.ping = { value: current, key, itemid: item.itemid }
    } else if (root === 'vfs.fs.size') {
      const mount = params[0] ?? '?'
      const mode = params[1]?.toLowerCase()
      if (mode === 'pused') entry.disks.push({ mount, value: current, key, itemid: item.itemid })
      else if (mode === 'total') {
        const disk = entry.disks.find(candidate => candidate.mount === mount)
        if (disk === undefined) entry.disks.push({ mount, total: current, key, itemid: item.itemid })
        else disk.total = current
      } else if (mode === 'used') {
        const disk = entry.disks.find(candidate => candidate.mount === mount)
        if (disk === undefined) entry.disks.push({ mount, used: current, key, itemid: item.itemid })
        else disk.used = current
      }
    } else if (root === 'vfs.fs.inode' && params[1]?.toLowerCase() === 'pused') {
      entry.inodes.push({ mount: params[0] ?? '?', value: current, key, itemid: item.itemid })
    } else if (root.startsWith('net.if.')) {
      const mode = params[1]?.toLowerCase()
      if (mode === 'errors' || mode === 'dropped') {
        if (current > 0) entry.interfaceErrors.push({ name: params[0] ?? '?', mode, value: current, key, itemid: item.itemid })
      }
    }
  }
  for (const entry of hosts.values()) {
    for (const [mount, available] of entry.diskAvailable) {
      const total = entry.diskTotals.get(mount)
      if (Number.isFinite(total) && total > 0) {
        entry.disks.push({ mount, value: 100 * (1 - available.value / total), key: `${available.key} / total`, itemid: undefined, source: 'computed' })
      }
    }
    if (entry.memory === null && Number.isFinite(entry.memoryAvailable) && Number.isFinite(entry.memoryTotal) && entry.memoryTotal > 0) {
      entry.memory = { value: clamp(100 * (1 - entry.memoryAvailable / entry.memoryTotal), 0, 100), key: 'memory available/total', itemid: undefined }
    }
    if (entry.swap === null && Number.isFinite(entry.swapFree) && Number.isFinite(entry.swapTotal) && entry.swapTotal > 0) {
      entry.swap = { value: clamp(100 * (1 - entry.swapFree / entry.swapTotal), 0, 100), key: 'swap free/total', itemid: undefined }
    }
    for (const disk of entry.disks) {
      if (disk.value === undefined && Number.isFinite(disk.used) && Number.isFinite(disk.total) && disk.total > 0) {
        disk.value = (disk.used / disk.total) * 100
      }
    }
    entry.disks = entry.disks.filter(disk => Number.isFinite(disk.value))
    const byMount = new Map()
    for (const disk of entry.disks) {
      const existing = byMount.get(disk.mount)
      if (existing === undefined || (existing.source === 'computed' && disk.source === 'pused')) byMount.set(disk.mount, disk)
    }
    entry.disks = [...byMount.values()].sort((a, b) => b.value - a.value)
    entry.inodes.sort((a, b) => b.value - a.value)
  }
  return hosts
}

/**
 * Summarize item freshness and support state per host.
 * @param items - lightweight item rows.
 * @param now - current Unix seconds.
 * @returns map of host id to coverage statistics.
 */
export function freshnessByHost(items, now) {
  const hosts = new Map()
  for (const item of items) {
    let entry = hosts.get(item.hostid)
    if (entry === undefined) {
      entry = { count: 0, scheduled: 0, never: 0, stale: 0, unsupported: 0, lastUpdate: 0 }
      hosts.set(item.hostid, entry)
    }
    entry.count += 1
    const lastclock = Number(item.lastclock) || 0
    if (lastclock > entry.lastUpdate) entry.lastUpdate = lastclock
    if (String(item.state) === '1') entry.unsupported += 1
    if (lastclock === 0) {
      entry.never += 1
      continue
    }
    const expected = parseDelay(item.delay)
    if (expected === 0) continue
    entry.scheduled += 1
    if (now - lastclock > Math.max(expected * 3, 900)) entry.stale += 1
  }
  for (const entry of hosts.values()) {
    entry.silent = entry.count > 0 && entry.lastUpdate > 0 && now - entry.lastUpdate > 3_600
  }
  return hosts
}

/**
 * Build a map of trigger id to trigger details and host names.
 * @param client - Zabbix client.
 * @param triggerIds - ids to resolve.
 * @param signal - caller cancellation.
 * @returns map keyed by trigger id.
 */
async function triggerMap(client, triggerIds, signal) {
  const map = new Map()
  if (triggerIds.length === 0) return map
  const rows = await client.triggers({
    output: ['triggerid', 'description', 'priority', 'lastchange', 'value', 'state', 'error'],
    selectHosts: ['hostid', 'host', 'name'],
    triggerids: triggerIds,
  }, { signal })
  for (const row of rows) map.set(row.triggerid, row)
  return map
}

/**
 * Parse one problem's tags into a short label.
 * @param problem - `problem.get` row.
 * @returns a comma-separated tag list.
 */
function tagLabel(problem) {
  if (!Array.isArray(problem.tags) || problem.tags.length === 0) return ''
  return problem.tags.slice(0, 3).map(tag => `${tag.tag}:${tag.value}`).join(', ')
}

/**
 * Convert a severity name to a short badge.
 * @param severity - numeric severity.
 * @returns uppercase label.
 */
function badge(severity) {
  return { 0: 'NC', 1: 'INFO', 2: 'WARN', 3: 'AVG', 4: 'HIGH', 5: 'DIS' }[clamp(Number(severity) || 0, 0, 5)]
}

/**
 * Normalize analysis options.
 * @param options - caller options.
 * @returns validated options with defaults.
 */
export function normalizeOptions(options = {}) {
  const scope = ['instance', 'group', 'host'].includes(options.scope) ? options.scope : 'instance'
  return {
    scope,
    target: typeof options.target === 'string' ? options.target.trim() : '',
    windowDays: clamp(Number(options.windowDays ?? options.window_days ?? 7), 1, 90),
    severityMin: clamp(Number(options.severityMin ?? options.severity_min ?? 2), 0, 5),
    detail: options.detail === 'full' ? 'full' : 'summary',
    host: typeof options.host === 'string' ? options.host.trim() : '',
  }
}

/**
 * Collect one assessment snapshot.
 * @param client - Zabbix client.
 * @param scope - resolved scope.
 * @param options - normalized options.
 * @param config - resolved plugin configuration.
 * @param signal - caller cancellation.
 * @returns collected data and warnings.
 */
async function collect(client, scope, options, config, signal) {
  const now = Math.floor(Date.now() / 1_000)
  const warnings = []
  const truncated = []
  const version = await client.version({ signal })

  const hostParams = {}
  if (scope.kind === 'group') hostParams.groupids = scope.groupIds
  if (scope.kind === 'host') hostParams.hostids = scope.hostIds
  let hosts = await fetchHosts(client, hostParams, signal)
  if (hosts.length > config.maxHosts) {
    truncated.push(`hosts limited to ${config.maxHosts} of ${hosts.length}`)
    hosts = hosts.slice(0, config.maxHosts)
  }
  const hostIds = hosts.map(host => host.hostid)
  const scopeFilter = scope.kind === 'group' ? { groupids: scope.groupIds }
    : scope.kind === 'host' ? { hostids: scope.hostIds }
      : {}

  const [problemsRaw, eventsRaw, proxyRows, queueData, maintenanceRows, alertRows, slaRows] = await Promise.all([
    safeCollect(warnings, 'problems', () => client.problems({
      output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged', 'suppressed'],
      selectTags: 'extend',
      selectAcknowledges: ['acknowledgeid', 'clock'],
      sortfield: ['eventid'],
      sortorder: 'DESC',
      limit: 5_000,
      ...scopeFilter,
    }, { signal })),
    safeCollect(warnings, 'events', () => client.events({
      output: ['eventid', 'objectid', 'clock', 'severity', 'name', 'r_eventid'],
      time_from: now - options.windowDays * 86_400,
      time_till: now,
      value: 1,
      source: 0,
      object: 0,
      sortfield: ['clock'],
      sortorder: 'DESC',
      limit: config.maxEvents,
      ...scopeFilter,
    }, { signal })),
    safeCollect(warnings, 'proxies', () => client.proxies({ output: 'extend' }, { signal })),
    safeCollect(warnings, 'queue', () => readQueue(client, signal)),
    safeCollect(warnings, 'maintenance', () => client.maintenance({
      output: ['maintenanceid', 'name', 'active_since', 'active_till'],
      selectHosts: ['hostid'],
    }, { signal })),
    safeCollect(warnings, 'alerts', () => client.alerts({
      output: ['alertid', 'clock', 'subject', 'status', 'error', 'sendto'],
      time_from: now - 86_400,
      time_till: now,
      sortfield: ['clock'],
      sortorder: 'DESC',
      limit: 200,
    }, { signal })),
    safeCollect(warnings, 'slas', () => client.slas({
      output: ['slaid', 'name', 'status', 'period'],
    }, { signal })),
  ])

  let problems = (problemsRaw ?? []).filter(problem => Number(problem.severity) >= options.severityMin)
  problems.sort((a, b) => Number(b.severity) - Number(a.severity) || Number(b.clock) - Number(a.clock))
  if (problems.length > 1_000) {
    truncated.push(`problems limited to 1000 of ${problems.length}`)
    problems = problems.slice(0, 1_000)
  }

  const problemTriggerIds = [...new Set(problems.map(problem => problem.objectid).filter(Boolean))]
  const problemTriggers = await safeCollect(warnings, 'problem triggers', () => triggerMap(client, problemTriggerIds, signal)) ?? new Map()
  const triggerHosts = new Map()
  for (const [triggerid, trigger] of problemTriggers) {
    triggerHosts.set(triggerid, Array.isArray(trigger.hosts) ? trigger.hosts : [])
  }

  let events = eventsRaw ?? []
  if (events.length >= config.maxEvents) truncated.push(`events limited to ${config.maxEvents}`)
  const eventCounts = new Map()
  for (const event of events) {
    const key = event.objectid
    const current = eventCounts.get(key)
    if (current === undefined) eventCounts.set(key, { count: 1, name: event.name, severity: Number(event.severity) || 0 })
    else {
      current.count += 1
      if ((Number(event.severity) || 0) > current.severity) current.severity = Number(event.severity) || 0
    }
  }

  const itemsBasic = await safeCollect(warnings, 'items', () => client.items({
    output: ['hostid', 'lastclock', 'delay', 'state', 'value_type'],
    monitored: true,
    limit: config.maxItems,
    ...scopeFilter,
  }, { signal }))
  if (itemsBasic !== null && itemsBasic.length >= config.maxItems) {
    truncated.push(`items limited to ${config.maxItems}; coverage reflects only hosts present in the sample`)
  }

  const capacityChunks = await Promise.all(CAPACITY_SEARCHES.map(pattern => safeCollect(warnings, `capacity ${pattern}`, () => client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'lastvalue', 'prevvalue', 'units', 'value_type', 'lastclock', 'state', 'delay'],
    monitored: true,
    search: { key_: pattern },
    limit: 5_000,
    ...scopeFilter,
  }, { signal }))))
  const capacityItemsRaw = capacityChunks.some(chunk => chunk !== null) ? capacityChunks.filter(Boolean).flat() : null
  const capacityItems = [...new Map((capacityItemsRaw ?? []).map(item => [item.itemid, item])).values()]

  const unsupportedItemsRaw = await safeCollect(warnings, 'unsupported items', () => client.items({
    output: ['itemid', 'hostid', 'name', 'key_', 'error', 'lastclock'],
    filter: { state: 1 },
    limit: 2_000,
    ...scopeFilter,
  }, { signal }))
  const unsupportedItems = unsupportedItemsRaw ?? []

  const errorTriggersRaw = await safeCollect(warnings, 'trigger errors', () => client.triggers({
    output: ['triggerid', 'description', 'error', 'priority', 'state', 'value'],
    selectHosts: ['hostid', 'host'],
    filter: { status: 0 },
    limit: 5_000,
    ...scopeFilter,
  }, { signal }))
  const errorTriggers = errorTriggersRaw ?? []

  const scopeHostIds = new Set(hostIds)
  const activeMaintenance = (maintenanceRows ?? []).filter(row => Number(row.active_since) <= now && Number(row.active_till) > now)
  const maintenanceHostIds = new Set()
  for (const window of activeMaintenance) {
    for (const host of window.hosts ?? []) if (scopeHostIds.has(host.hostid)) maintenanceHostIds.add(host.hostid)
  }

  const failedAlerts = (alertRows ?? []).filter(row => String(row.status) === '2' || String(row.status) === '1')
  const freshness = freshnessByHost(itemsBasic ?? [], now)
  const capacity = capacityByHost(capacityItems)

  return {
    now,
    version,
    scope,
    windowDays: options.windowDays,
    hosts,
    hostIds,
    problems,
    problemTriggers,
    triggerHosts,
    events,
    eventCounts,
    items: itemsBasic ?? [],
    capacityItems,
    capacity,
    freshness,
    unsupportedItems,
    errorTriggers,
    proxies: proxyRows ?? [],
    queue: queueData ?? { count: 0, oldest: 0, source: 'unavailable' },
    maintenance: activeMaintenance,
    maintenanceHostIds,
    failedAlerts,
    alerts: alertRows ?? [],
    slas: slaRows ?? [],
    available: {
      problems: problemsRaw !== null,
      events: eventsRaw !== null,
      items: itemsBasic !== null,
      capacity: capacityItemsRaw !== null,
      unsupported: unsupportedItemsRaw !== null,
      triggers: errorTriggersRaw !== null,
      proxies: proxyRows !== null,
      queue: queueData !== null,
      maintenance: maintenanceRows !== null,
      alerts: alertRows !== null,
    },
    warnings,
    truncated,
  }
}

/**
 * Project filesystem growth from 30-day hourly trends.
 *
 * Only filesystems already above 75% are projected, which keeps the extra API
 * calls bounded and focused on actionable capacity risk.
 * @param client - Zabbix client.
 * @param data - collected data, mutated with `daysToFull` annotations.
 * @param signal - caller cancellation.
 * @param warnings - array receiving per-item failures.
 */
async function forecastDisks(client, data, signal, warnings) {
  const candidates = []
  for (const capacity of data.capacity.values()) {
    for (const disk of capacity.disks) {
      const percentKey = String(disk.key ?? '')
      const percentSource = /(?:pused|pcpu)/u.test(percentKey)
      if (disk.value >= 75 && disk.value < 100 && disk.itemid !== undefined && percentSource && disk.units !== 'B') candidates.push(disk)
    }
  }
  candidates.sort((a, b) => b.value - a.value)
  for (const disk of candidates.slice(0, 8)) {
    try {
      const rows = await client.trends({
        itemids: [disk.itemid],
        time_from: data.now - 30 * 86_400,
        time_till: data.now,
        output: ['clock', 'value_avg'],
        limit: 1_000,
      }, { signal })
      const points = (rows ?? [])
        .map(row => ({ x: Number(row.clock), y: Number(row.value_avg) }))
        .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
      if (points.length < 24) continue
      const { slopePerDay } = linearFit(points)
      if (!Number.isFinite(slopePerDay) || slopePerDay <= 0.01) continue
      const daysToFull = (100 - disk.value) / slopePerDay
      if (daysToFull > 0 && daysToFull <= 45) {
        disk.daysToFull = daysToFull
        disk.slopePerDay = slopePerDay
      }
    } catch (error) {
      warnings.push(`trend ${disk.mount}: ${errorMessage(error)}`)
    }
  }
}

/**
 * Create a finding with a stable identifier.
 * @param input - finding fields.
 * @returns the finding.
 */
function makeFinding(input) {
  return {
    id: input.id,
    category: input.category,
    severity: input.severity,
    title: input.title,
    detail: input.detail,
    evidence: input.evidence ?? [],
    scoreImpact: clamp(Number(input.scoreImpact) || 0, 0, 100),
    action: input.action,
  }
}

/**
 * Build the availability findings.
 * @param data - collected data.
 * @returns findings.
 */
function availabilityFindings(data) {
  const findings = []
  const now = data.now
  const downAgents = []
  const downOther = []
  for (const host of data.hosts) {
    for (const iface of host.interfaces ?? []) {
      if (availabilityLabel(iface.available) !== 'unavailable') continue
      const entry = { host: host.host, name: host.name, type: Number(iface.type), error: iface.error }
      if (Number(iface.type) === 1) downAgents.push(entry)
      else downOther.push(entry)
    }
  }
  if (downAgents.length > 0) {
    findings.push(makeFinding({
      id: 'availability.agent_unavailable',
      category: 'availability',
      severity: downAgents.length >= 3 ? 'critical' : 'high',
      title: `${downAgents.length} host(s) not reachable by Zabbix agent`,
      detail: 'The agent interface reports unavailable. Metrics, triggers, and problem correlation for these hosts are missing.',
      evidence: downAgents.slice(0, 8).map(entry => `${entry.host}${entry.error === undefined || entry.error === '' ? '' : `: ${truncate(entry.error, 80)}`}`),
      scoreImpact: Math.min(45, 18 + downAgents.length * 6),
      action: {
        key: 'availability.agent_unavailable',
        title: `Restore Zabbix agent connectivity on ${downAgents.length} host(s)`,
        why: 'Unreachable agents hide incidents and capacity trends on the affected hosts.',
        steps: [
          'Check the agent service on each affected host (systemctl status zabbix-agent2) and restart it when stopped.',
          'Verify TCP 10050 from the Zabbix server or proxy and that Server/ServerActive in the agent configuration name the correct endpoint.',
          'Run zabbix_get -s <host> -k agent.ping from the Zabbix server to confirm reachability.',
          'Confirm the interface shows Available in Monitoring → Hosts and no new agent-unavailable events appear.',
        ],
        verification: 'Every agent interface reports available and agent.ping returns 1.',
      },
    }))
  }
  if (downOther.length > 0) {
    findings.push(makeFinding({
      id: 'availability.interface_unavailable',
      category: 'availability',
      severity: 'medium',
      title: `${downOther.length} non-agent interface(s) unavailable`,
      detail: 'SNMP, IPMI, or JMX checks are failing. Related hardware and out-of-band signals are not collected.',
      evidence: downOther.slice(0, 8).map(entry => `${entry.host} (${entry.type === 2 ? 'SNMP' : entry.type === 3 ? 'IPMI' : 'JMX'})${entry.error === undefined || entry.error === '' ? '' : `: ${truncate(entry.error, 60)}`}`),
      scoreImpact: Math.min(20, downOther.length * 4),
      action: {
        key: 'availability.interface_unavailable',
        title: 'Repair failing SNMP/IPMI/JMX checks',
        why: 'Non-agent checks cover hardware, power, and application servers that have no operating-system agent.',
        steps: [
          'Validate credentials, community strings, and access lists on the monitored device.',
          'Raise the interface timeout and retries for slow devices.',
          'Test the OID or endpoint with snmpwalk or the vendor tool before changing Zabbix.',
        ],
        verification: 'The interface availability returns to available and items resume updating.',
      },
    }))
  }
  const staleProxies = data.proxies.filter(proxy => {
    const lastaccess = Number(proxy.lastaccess) || 0
    return lastaccess === 0 || now - lastaccess > 300
  })
  if (staleProxies.length > 0) {
    findings.push(makeFinding({
      id: 'availability.proxy_stale',
      category: 'availability',
      severity: 'high',
      title: `${staleProxies.length} Zabbix proxy(ies) have not checked in for 5 minutes`,
      detail: 'Hosts behind an unavailable proxy stop reporting and their triggers may flap or stay stale.',
      evidence: staleProxies.slice(0, 8).map(proxy => `${proxy.host}: last access ${Number(proxy.lastaccess) > 0 ? `${age(proxy.lastaccess, now)} ago` : 'never'}`),
      scoreImpact: Math.min(30, staleProxies.length * 15),
      action: {
        key: 'availability.proxy_stale',
        title: 'Restore Zabbix proxy connectivity',
        why: 'A proxy outage silently removes monitoring for every host it serves.',
        steps: [
          'Check the proxy service and its log on the proxy host.',
          'Verify proxy-to-server TCP 10051 connectivity and the Server address in the proxy configuration.',
          'Confirm the proxy version matches the server and appears active in Administration → Proxies.',
        ],
        verification: 'Proxy last-access time is under one minute and queued values drain.',
      },
    }))
  }
  if (data.queue.count > 0) {
    const delay = now - data.queue.oldest
    if (data.queue.count >= 50 || delay > 600) {
      findings.push(makeFinding({
        id: 'availability.queue_backlog',
        category: 'availability',
        severity: data.queue.count >= 500 || delay > 1_800 ? 'high' : 'medium',
        title: `Zabbix queue holds ${data.queue.count} delayed item(s)`,
        detail: data.queue.oldest === 0
          ? 'The server-side queue counter reports a backlog. A growing queue means data loss or delayed alerting.'
          : `The oldest delayed item is ${duration(delay)} late. A growing queue means data loss or delayed alerting.`,
        evidence: [
          ...data.queue.oldest === 0 ? [`Source: ${data.queue.source}`] : [`Oldest nextcheck: ${timestamp(data.queue.oldest)} (${duration(delay)} ago)`],
          `Queue size: ${data.queue.count} item(s)`,
        ],
        scoreImpact: data.queue.count >= 500 || delay > 1_800 ? 22 : 10,
        action: {
          key: 'availability.queue_backlog',
          title: 'Drain the Zabbix item queue',
          why: 'Delayed checks delay every alert that depends on them.',
          steps: [
            'Inspect Reports → Queue for the affected item types and proxies.',
            'Check Zabbix server and database load, then raise poller/preprocessing workers only when CPU and DB latency allow it.',
            'Temporarily disable non-critical high-frequency items while the backlog drains.',
            'Recheck queue length after 15 minutes and confirm it returns near zero.',
          ],
          verification: 'Queue length is below 10 and the oldest delayed item is under two minutes late.',
        },
      }))
    }
  }
  return findings
}

/**
 * Build incident findings.
 * @param data - collected data.
 * @returns findings.
 */
function incidentFindings(data) {
  const findings = []
  const now = data.now
  if (!data.available.problems) {
    findings.push(makeFinding({
      id: 'incidents.unavailable',
      category: 'incidents',
      severity: 'medium',
      title: 'Incident data could not be read',
      detail: 'The API user cannot read problems for this scope, so the incident score is unknown rather than healthy.',
      evidence: ['problem.get failed; see data-quality warnings'],
      scoreImpact: 15,
      action: {
        key: 'incidents.unavailable',
        title: 'Grant read access to problems',
        why: 'Without problem data the audit cannot distinguish a quiet estate from a blind one.',
        steps: [
          'Confirm the API user role includes read access to hosts, problems, and triggers in the target host groups.',
          'Check whether the token expired or the user was disabled.',
          'Re-run the audit and confirm the incidents category is scored.',
        ],
        verification: 'problem.get returns successfully for the audited host group.',
      },
    }))
  }
  const active = data.problems.filter(problem => String(problem.suppressed) !== '1')
  const bySeverity = [0, 0, 0, 0, 0, 0]
  const hostProblemCount = new Map()
  for (const problem of active) {
    bySeverity[clamp(Number(problem.severity) || 0, 0, 5)] += 1
    const hosts = data.triggerHosts.get(problem.objectid) ?? []
    for (const host of hosts) hostProblemCount.set(host.hostid, (hostProblemCount.get(host.hostid) ?? 0) + 1)
  }
  const disaster = active.filter(problem => Number(problem.severity) === 5)
  const high = active.filter(problem => Number(problem.severity) === 4)
  if (disaster.length > 0) {
    findings.push(makeFinding({
      id: 'incidents.disaster',
      category: 'incidents',
      severity: 'critical',
      title: `${disaster.length} open disaster problem(s)`,
      detail: 'Disaster-severity problems are active now and should be owned before any other work.',
      evidence: disaster.slice(0, 6).map(problem => `${problem.name} (${age(problem.clock, now)})`),
      scoreImpact: Math.min(45, 30 + disaster.length * 5),
      action: {
        key: 'incidents.disaster',
        title: 'Resolve or explicitly own every disaster problem',
        why: 'Disaster problems represent active user-visible outages or imminent data loss.',
        steps: [
          'Open each disaster problem and confirm the affected host, trigger, and start time in Zabbix.',
          'Acknowledge it with an owner and a short diagnosis, then fix the underlying cause or restore service.',
          'Record the incident reference in the acknowledgement message so the next responder can follow it.',
          'Close the problem only after the trigger returns to OK for a full evaluation interval.',
        ],
        verification: 'No unacknowledged disaster problems remain; acknowledged ones have a named owner.',
      },
    }))
  }
  if (high.length > 0) {
    findings.push(makeFinding({
      id: 'incidents.high',
      category: 'incidents',
      severity: 'high',
      title: `${high.length} open high-severity problem(s)`,
      detail: 'High-severity problems degrade service or leave no headroom; they need a same-day owner.',
      evidence: high.slice(0, 8).map(problem => `${problem.name} (${age(problem.clock, now)})`),
      scoreImpact: Math.min(35, 12 + high.length * 4),
      action: {
        key: 'incidents.high',
        title: 'Assign and work the open high-severity problems',
        why: 'Unassigned high problems tend to age into outages and duplicate alerts.',
        steps: [
          'Group the high problems by host and trigger to find shared root causes.',
          'Acknowledge each with an owner and either fix it or create a tracked task.',
          'Suppress only duplicates with a documented dependency, never to hide the primary problem.',
        ],
        verification: 'Every high problem has an acknowledgement with an owner and a next action.',
      },
    }))
  }
  const unacked = active.filter(problem => Number(problem.severity) >= 3 && String(problem.acknowledged) !== '1')
  if (unacked.length > 0) {
    findings.push(makeFinding({
      id: 'incidents.unacknowledged',
      category: 'incidents',
      severity: 'high',
      title: `${unacked.length} warning-or-higher problem(s) are unacknowledged`,
      detail: 'No responder has claimed these problems, so ownership and escalation are unclear.',
      evidence: unacked.slice(0, 8).map(problem => `${badge(problem.severity)} ${problem.name} (${age(problem.clock, now)})`),
      scoreImpact: Math.min(20, 8 + unacked.length * 2),
      action: {
        key: 'incidents.unacknowledged',
        title: 'Acknowledge and assign active problems',
        why: 'Acknowledgement is the only signal that a human owns an alert.',
        steps: [
          'Acknowledge each problem with a concise message that names the owner and the next check.',
          'Escalate anything older than 30 minutes that has no owner through the on-call path.',
          'Review whether missing escalation is caused by media types, user groups, or action conditions.',
        ],
        verification: 'No warning-or-higher problem stays unacknowledged for more than 15 minutes.',
      },
    }))
  }
  const clusters = new Map()
  for (const problem of active) {
    const name = String(problem.name ?? '').trim()
    if (name === '') continue
    const entry = clusters.get(name) ?? { count: 0, hosts: new Set(), severity: 0 }
    entry.count += 1
    entry.severity = Math.max(entry.severity, Number(problem.severity) || 0)
    for (const host of data.triggerHosts.get(problem.objectid) ?? []) entry.hosts.add(host.host)
    clusters.set(name, entry)
  }
  const repeated = [...clusters.entries()]
    .filter(([, entry]) => entry.count >= 5)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 2)
  for (const [name, entry] of repeated) {
    findings.push(makeFinding({
      id: `incidents.cluster:${name}`,
      category: 'incidents',
      severity: entry.count >= 20 ? 'high' : 'medium',
      title: `"${truncate(name, 70)}" repeats ${entry.count} times across ${entry.hosts.size} host(s)`,
      detail: 'A repeating problem name usually points to one shared component, template, or pipeline rather than many independent failures.',
      evidence: [
        `${entry.count} open problem(s)`,
        `${entry.hosts.size} affected host(s): ${[...entry.hosts].slice(0, 6).join(', ')}`,
      ],
      scoreImpact: Math.min(15, 3 + Math.round(entry.count / 5)),
      action: {
        key: `incidents.cluster:${name}`,
        title: `Fix the shared cause of "${truncate(name, 60)}"`,
        why: 'One shared fault generates many alerts and hides unrelated incidents.',
        steps: [
          'Identify the common host group, proxy, template, or upstream service behind the affected hosts.',
          'Fix the shared component rather than acknowledging each occurrence separately.',
          'If the condition is expected, adjust the trigger severity or add a dependency so it stops dominating the problem list.',
        ],
        verification: 'The problem name stops recurring across hosts after the shared fix.',
      },
    }))
  }
  const chronic = active.filter(problem => now - Number(problem.clock) > 7 * 86_400)
  if (chronic.length > 0) {
    findings.push(makeFinding({
      id: 'incidents.chronic',
      category: 'incidents',
      severity: 'medium',
      title: `${chronic.length} problem(s) have been open for more than 7 days`,
      detail: 'Long-lived problems train responders to ignore the problem list and hide new incidents.',
      evidence: chronic.slice(0, 8).map(problem => `${problem.name} (${age(problem.clock, now)})`),
      scoreImpact: Math.min(12, 4 + chronic.length),
      action: {
        key: 'incidents.chronic',
        title: 'Triage long-lived problems',
        why: 'Permanent red entries destroy the signal value of the problem list.',
        steps: [
          'Decide for each problem: fix it, convert it to a maintenance window, or retire the trigger.',
          'When the condition is acceptable, replace the trigger with a documented threshold or dependency.',
          'Add a review date to the acknowledgement so the decision is revisited.',
        ],
        verification: 'No problem remains open beyond its agreed review date without an owner.',
      },
    }))
  }
  return findings
}

/**
 * Build monitoring coverage findings.
 * @param data - collected data.
 * @returns findings.
 */
function coverageFindings(data) {
  const findings = []
  if (!data.available.items) {
    findings.push(makeFinding({
      id: 'coverage.unavailable',
      category: 'coverage',
      severity: 'medium',
      title: 'Item coverage could not be read',
      detail: 'The item inventory is unavailable, so unsupported and stale counts are unknown rather than zero.',
      evidence: ['item.get failed; see data-quality warnings'],
      scoreImpact: 15,
      action: {
        key: 'coverage.unavailable',
        title: 'Grant read access to items',
        why: 'Coverage cannot be assessed without the item inventory.',
        steps: [
          'Confirm the API user can read items in the target host groups.',
          'Check API timeouts for large item inventories and raise ZABBIX_TIMEOUT_MS when needed.',
          'Re-run the audit and confirm the coverage category is scored.',
        ],
        verification: 'item.get returns the expected item count for the scope.',
      },
    }))
  }
  if (data.truncated.some(entry => entry.startsWith('items limited'))) {
    findings.push(makeFinding({
      id: 'coverage.sample_truncated',
      category: 'coverage',
      severity: 'low',
      title: 'Item coverage was sampled, not read in full',
      detail: 'The item inventory exceeded the configured cap, so hosts outside the sample are not classified as empty or stale.',
      evidence: data.truncated.filter(entry => entry.startsWith('items limited')),
      scoreImpact: 5,
      action: {
        key: 'coverage.sample_truncated',
        title: 'Audit large estates by host group',
        why: 'A full inventory read is bounded to protect the Zabbix server; group scope gives complete coverage per pass.',
        steps: [
          'Run the audit per host group, or raise ZABBIX_MAX_ITEMS for a larger single sample.',
          'Keep the API timeout at or above 60 seconds when raising the item cap.',
          'Use the per-host tool when a specific host needs complete coverage.',
        ],
        verification: 'Every audited group reports its full item count without a truncation note.',
      },
    }))
  }
  const monitored = data.hosts.filter(host => String(host.status) === '0')
  const unmonitored = data.hosts.filter(host => String(host.status) !== '0')
  const noTemplates = monitored.filter(host => (host.parentTemplates ?? []).length === 0)
  // A truncated item sample must not report hosts it never reached as empty.
  const noItems = monitored.filter(host => (data.freshness.get(host.hostid)?.count ?? 0) === 0)
  if (unmonitored.length > 0) {
    findings.push(makeFinding({
      id: 'coverage.unmonitored',
      category: 'coverage',
      severity: 'medium',
      title: `${unmonitored.length} host(s) are not monitored`,
      detail: 'Unmonitored hosts are invisible: no items, triggers, or problems are produced for them.',
      evidence: unmonitored.slice(0, 10).map(host => host.host),
      scoreImpact: Math.min(15, unmonitored.length * 3),
      action: {
        key: 'coverage.unmonitored',
        title: 'Enable or retire unmonitored hosts',
        why: 'Every unmonitored host is a blind spot that looks intentional in the inventory.',
        steps: [
          'Decide whether each host is still in service.',
          'For live hosts, set status to Monitored, link the correct template, and confirm items appear.',
          'For retired hosts, delete or disable them and remove stale DNS or inventory entries.',
        ],
        verification: 'No host is left in the unmonitored state without a documented reason.',
      },
    }))
  }
  if (noTemplates.length > 0) {
    findings.push(makeFinding({
      id: 'coverage.no_templates',
      category: 'coverage',
      severity: 'high',
      title: `${noTemplates.length} monitored host(s) have no linked template`,
      detail: 'Hosts without templates usually have no standard item, trigger, or discovery coverage.',
      evidence: noTemplates.slice(0, 10).map(host => host.host),
      scoreImpact: Math.min(25, noTemplates.length * 5),
      action: {
        key: 'coverage.no_templates',
        title: 'Link monitoring templates to uncovered hosts',
        why: 'Templates provide the baseline checks and triggers that make a host observable.',
        steps: [
          'Choose the template that matches the operating system or device class.',
          'Link it in Host → Templates, then run discovery and wait for the first data.',
          'Confirm that items, triggers, and graphs are created and that unsupported items stay near zero.',
        ],
        verification: 'Every monitored host reports at least one supported item from its template.',
      },
    }))
  }
  if (noItems.length > 0) {
    findings.push(makeFinding({
      id: 'coverage.no_items',
      category: 'coverage',
      severity: 'high',
      title: `${noItems.length} monitored host(s) collect no items`,
      detail: 'The host exists and is enabled, but nothing is being collected, so it cannot alert.',
      evidence: noItems.slice(0, 10).map(host => host.host),
      scoreImpact: Math.min(30, noItems.length * 6),
      action: {
        key: 'coverage.no_items',
        title: 'Restore data collection on empty hosts',
        why: 'A monitored host without items is functionally unmonitored.',
        steps: [
          'Check the host interfaces and whether the agent or SNMP endpoint answers.',
          'Confirm a template is linked and its items are enabled for this host.',
          'Resolve unsupported-item errors, then verify lastclock advances for the core items.',
        ],
        verification: 'At least one core item per host has a lastclock within its update interval.',
      },
    }))
  }
  const supportedCount = data.items.length
  const unsupportedCount = data.unsupportedItems.length
  const unsupportedRatio = supportedCount === 0 ? 0 : unsupportedCount / supportedCount
  if (unsupportedCount > 0 && (unsupportedRatio > 0.02 || unsupportedCount > 20)) {
    const errors = new Map()
    for (const item of data.unsupportedItems) {
      const key = truncate(item.error ?? 'unknown error', 80)
      errors.set(key, (errors.get(key) ?? 0) + 1)
    }
    findings.push(makeFinding({
      id: 'coverage.unsupported_items',
      category: 'coverage',
      severity: unsupportedRatio > 0.05 ? 'high' : 'medium',
      title: `${unsupportedCount} item(s) are unsupported (${(unsupportedRatio * 100).toFixed(1)}% of collected items)`,
      detail: 'Unsupported items silently reduce coverage and often indicate expired credentials, missing OIDs, or timeouts.',
      evidence: [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([message, count]) => `${count}× ${message}`),
      scoreImpact: unsupportedRatio > 0.05 ? 18 : 10,
      action: {
        key: 'coverage.unsupported_items',
        title: 'Resolve unsupported item errors',
        why: 'Unsupported items are coverage that exists on paper but produces no data.',
        steps: [
          'Open Monitoring → Latest data → Unsupported items and group errors by cause.',
          'Fix the dominant cause first: credentials, OID availability, command timeout, or a missing dependency.',
          'After the fix, run "Check now" and confirm the item becomes supported.',
        ],
        verification: 'Unsupported items fall below 1% of collected items and the top error no longer occurs.',
      },
    }))
  }
  const staleTotal = [...data.freshness.values()].reduce((sum, entry) => sum + entry.stale, 0)
  const silentHosts = data.hosts.filter(host => data.freshness.get(host.hostid)?.silent === true)
  const neverTotal = [...data.freshness.values()].reduce((sum, entry) => sum + entry.never, 0)
  if (staleTotal > 0 || silentHosts.length > 0 || neverTotal > 0) {
    findings.push(makeFinding({
      id: 'coverage.stale_data',
      category: 'coverage',
      severity: staleTotal > 50 || silentHosts.length >= 3 ? 'high' : 'medium',
      title: 'Some hosts or items stopped reporting',
      detail: `Detected ${staleTotal} stale item(s), ${neverTotal} item(s) that never received data, and ${silentHosts.length} host(s) with no update in the last hour.`,
      evidence: [
        ...silentHosts.slice(0, 5).map(host => `silent: ${host.host}`),
        ...(staleTotal > 0 ? [`stale items: ${staleTotal}`] : []),
        ...(neverTotal > 0 ? [`never-received items: ${neverTotal}`] : []),
      ],
      scoreImpact: Math.min(20, 8 + silentHosts.length * 3 + Math.ceil(staleTotal / 25)),
      action: {
        key: 'coverage.stale_data',
        title: 'Restore freshness for stale hosts and items',
        why: 'Stale data produces false OK states and masks real incidents.',
        steps: [
          'Identify whether the host, proxy, or individual item is stale, starting with hosts that are completely silent.',
          'Check the agent or SNMP endpoint, the update interval, and recent configuration changes.',
          'For intentionally slow items, align the trigger "no data" interval with the real update cadence.',
          'Verify lastclock advances for the affected items after the fix.',
        ],
        verification: 'No monitored host is silent for more than one hour and stale items keep falling.',
      },
    }))
  }
  return findings
}

/**
 * Build capacity findings.
 * @param data - collected data.
 * @returns findings.
 */
function capacityFindings(data) {
  const findings = []
  if (!data.available.capacity) {
    findings.push(makeFinding({
      id: 'capacity.unavailable', category: 'capacity', severity: 'high',
      title: 'Capacity data could not be read',
      detail: 'CPU, memory, disk, and I/O metrics are unavailable; the capacity score is unknown rather than healthy.',
      evidence: ['All capacity item searches failed; see data-quality warnings.'], scoreImpact: 25,
      action: {
        key: 'capacity.unavailable', title: 'Restore capacity metric reads',
        why: 'An empty result can mean missing permissions or API failure, not healthy capacity.',
        steps: ['Check item.get permissions and API/database errors.', 'Verify the selected host group contains capacity metrics.', 'Re-run the audit and confirm capacity items are returned.'],
        verification: 'At least one supported CPU, memory, or disk item is returned for the scope.',
      },
    }))
  }
  const hostsById = new Map(data.hosts.map(host => [host.hostid, host]))
  const diskCritical = []
  const diskWarning = []
  const memoryCritical = []
  const memoryWarning = []
  const cpuCritical = []
  const swapHigh = []
  const loadHigh = []
  const interfaceErrors = []
  for (const [hostid, capacity] of data.capacity) {
    const host = hostsById.get(hostid)
    if (host === undefined || String(host.status) !== '0') continue
    for (const disk of capacity.disks) {
      const entry = { host: host.host, mount: disk.mount, value: disk.value, itemid: disk.itemid }
      if (disk.value >= 90) diskCritical.push(entry)
      else if (disk.value >= 80) diskWarning.push(entry)
    }
    for (const inode of capacity.inodes) {
      if (inode.value >= 85) diskWarning.push({ host: host.host, mount: `${inode.mount} (inodes)`, value: inode.value, itemid: inode.itemid })
    }
    if (capacity.memory !== null) {
      const entry = { host: host.host, value: capacity.memory.value, itemid: capacity.memory.itemid }
      if (capacity.memory.value >= 90) memoryCritical.push(entry)
      else if (capacity.memory.value >= 80) memoryWarning.push(entry)
    }
    if (capacity.cpu !== null && capacity.cpu.value >= 90) {
      cpuCritical.push({ host: host.host, value: capacity.cpu.value, itemid: capacity.cpu.itemid })
    }
    if (capacity.swap !== null && capacity.swap.value >= 50) {
      swapHigh.push({ host: host.host, value: capacity.swap.value })
    }
    if (capacity.load !== null && capacity.load.value >= 2) {
      loadHigh.push({ host: host.host, value: capacity.load.value })
    }
    if (capacity.interfaceErrors.length > 0) {
      interfaceErrors.push({ host: host.host, errors: capacity.interfaceErrors.slice(0, 2) })
    }
  }
  if (diskCritical.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.disk_critical',
      category: 'capacity',
      severity: 'critical',
      title: `${diskCritical.length} filesystem(s) are at or above 90% used`,
      detail: 'Filesystems near full can stop services, corrupt databases, and prevent logging.',
      evidence: diskCritical.slice(0, 8).map(entry => `${entry.host}:${entry.mount} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(35, 20 + diskCritical.length * 3),
      action: {
        key: 'capacity.disk_critical',
        title: 'Free filesystem space on critical hosts',
        why: 'Disk exhaustion is one of the fastest ways to turn a healthy service into an outage.',
        steps: [
          'Find the largest consumers with du -x -h --max-depth=2 <mount> | sort -h.',
          'Clear rotated logs, package caches, and old backups; do not delete active data files.',
          'Move data or resize the volume when the growth is legitimate.',
          'Verify free space with df -h and confirm the Zabbix trigger returns to OK.',
        ],
        verification: 'Filesystem usage is below 80% or a capacity plan with a date owns the difference.',
      },
    }))
  }
  if (diskWarning.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.disk_warning',
      category: 'capacity',
      severity: 'high',
      title: `${diskWarning.length} filesystem(s) are between 80% and 90% used`,
      detail: 'Warning-level capacity leaves little room for logs, snapshots, or a failed cleanup.',
      evidence: diskWarning.slice(0, 8).map(entry => `${entry.host}:${entry.mount} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(20, 8 + diskWarning.length * 2),
      action: {
        key: 'capacity.disk_warning',
        title: 'Plan capacity for filesystems above 80%',
        why: 'Growth is easier to absorb before the filesystem is full.',
        steps: [
          'Review the 30-day usage trend and confirm whether growth is linear or a one-off.',
          'Schedule cleanup or expansion before the projected 90% date.',
          'Keep at least 15% free for database and log headroom.',
        ],
        verification: 'A dated cleanup or expansion plan exists for each filesystem above 80%.',
      },
    }))
  }
  const forecasts = []
  for (const [hostid, capacity] of data.capacity) {
    const host = hostsById.get(hostid)
    if (host === undefined || String(host.status) !== '0') continue
    for (const disk of capacity.disks) {
      if (disk.daysToFull !== undefined && disk.daysToFull <= 14) {
        forecasts.push({ host: host.host, mount: disk.mount, value: disk.value, days: disk.daysToFull })
      }
    }
  }
  if (forecasts.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.disk_forecast',
      category: 'capacity',
      severity: 'high',
      title: `${forecasts.length} filesystem(s) will fill within 14 days at the current growth rate`,
      detail: 'The 30-day trend projects the filesystem reaching 100% before the next capacity review.',
      evidence: forecasts.slice(0, 8).map(entry => `${entry.host}:${entry.mount} ${entry.value.toFixed(1)}% → full in ~${Math.max(1, Math.round(entry.days))}d`),
      scoreImpact: Math.min(20, 10 + forecasts.length * 2),
      action: {
        key: 'capacity.disk_forecast',
        title: 'Prevent projected filesystem exhaustion',
        why: 'A dated projection turns capacity work into planned maintenance instead of an outage.',
        steps: [
          'Confirm the growth source: logs, database, backups, or user data.',
          'Free or archive the expected growth before the projected date.',
          'Expand the volume when growth is legitimate, then confirm the trend flattens.',
        ],
        verification: 'The 7-day trend is flat or negative and projected days-to-full exceeds 30.',
      },
    }))
  }
  if (memoryCritical.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.memory_high',
      category: 'capacity',
      severity: 'high',
      title: `${memoryCritical.length} host(s) use 90% or more memory`,
      detail: 'High memory pressure triggers swapping, OOM kills, and latency spikes.',
      evidence: memoryCritical.slice(0, 8).map(entry => `${entry.host} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(20, 10 + memoryCritical.length * 2),
      action: {
        key: 'capacity.memory_high',
        title: 'Reduce memory pressure on saturated hosts',
        why: 'Memory exhaustion is often invisible until the OOM killer terminates the busiest service.',
        steps: [
          'Identify the top consumers with ps aux --sort=-rss | head and correlate with the deployment.',
          'Check for a leak, unbounded cache, or a container limit that is too low.',
          'Add memory or set a right-sized limit; do not rely on swap for production workloads.',
        ],
        verification: 'Memory utilization stays below 85% during peak load for a week.',
      },
    }))
  } else if (memoryWarning.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.memory_warning',
      category: 'capacity',
      severity: 'medium',
      title: `${memoryWarning.length} host(s) use 80-90% memory`,
      detail: 'Headroom is thin; a traffic spike or cache growth can cross into swapping.',
      evidence: memoryWarning.slice(0, 8).map(entry => `${entry.host} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(12, 4 + memoryWarning.length),
      action: {
        key: 'capacity.memory_warning',
        title: 'Watch and right-size memory usage',
        why: 'Warning thresholds are the cheapest point to prevent an outage.',
        steps: [
          'Compare the memory trend with the deployment or traffic timeline.',
          'Check whether page cache or a real process owns the growth.',
          'Set a plan for a limit increase or a leak fix before the host reaches 90%.',
        ],
        verification: 'Memory has a trend review and an owner before crossing 90%.',
      },
    }))
  }
  if (cpuCritical.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.cpu_high',
      category: 'capacity',
      severity: 'high',
      title: `${cpuCritical.length} host(s) use 90% or more CPU`,
      detail: 'Sustained CPU saturation increases latency and delays monitoring checks.',
      evidence: cpuCritical.slice(0, 8).map(entry => `${entry.host} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(15, 8 + cpuCritical.length),
      action: {
        key: 'capacity.cpu_high',
        title: 'Investigate CPU saturation',
        why: 'CPU saturation is usually a symptom of runaway work, a bad query, or undersizing.',
        steps: [
          'Find the top process with top -b -n1 | head -20 and confirm whether it is expected.',
          'Check load average and run queue to distinguish CPU from I/O wait.',
          'Fix the workload or add capacity; avoid permanent nice-ing as a fix.',
        ],
        verification: 'CPU utilization falls below 85% at peak and load per core is under 1.5.',
      },
    }))
  }
  if (swapHigh.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.swap',
      category: 'capacity',
      severity: 'medium',
      title: `${swapHigh.length} host(s) use 50% or more swap`,
      detail: 'Swap use on a production host usually means memory pressure and unpredictable latency.',
      evidence: swapHigh.slice(0, 8).map(entry => `${entry.host} ${entry.value.toFixed(1)}%`),
      scoreImpact: Math.min(10, 3 + swapHigh.length),
      action: {
        key: 'capacity.swap',
        title: 'Reduce swap use or confirm it is harmless',
        why: 'Swapping turns memory pressure into disk latency.',
        steps: [
          'Identify which processes are swapped with smem or /proc/<pid>/status.',
          'Confirm that the swap is not a deliberate cold-page strategy for this workload.',
          'Increase memory or reduce the working set, then verify swap-in activity falls.',
        ],
        verification: 'Swap usage falls below 25%, or the host is documented as intentionally cold.',
      },
    }))
  }
  if (loadHigh.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.load',
      category: 'capacity',
      severity: 'medium',
      title: `${loadHigh.length} host(s) have load per CPU at or above 2`,
      detail: 'A per-CPU load above 2 means runnable work is queuing and latency is rising.',
      evidence: loadHigh.slice(0, 8).map(entry => `${entry.host} ${entry.value.toFixed(2)}`),
      scoreImpact: Math.min(10, 3 + loadHigh.length),
      action: {
        key: 'capacity.load',
        title: 'Reduce run-queue pressure',
        why: 'Load per CPU is a better saturation signal than raw load average.',
        steps: [
          'Check whether the pressure is CPU, I/O, or lock contention with vmstat 1 and iostat -x 1.',
          'Find the noisiest workload and fix or move it.',
          'Add capacity only after identifying the workload that consumes it.',
        ],
        verification: 'Load per CPU stays below 1.5 during normal peaks.',
      },
    }))
  }
  if (interfaceErrors.length > 0) {
    findings.push(makeFinding({
      id: 'capacity.interface_errors',
      category: 'capacity',
      severity: 'low',
      title: `${interfaceErrors.length} host(s) report network errors or drops`,
      detail: 'Interface errors point to bad links, duplex mismatches, or saturated NICs.',
      evidence: interfaceErrors.slice(0, 6).map(entry => `${entry.host}: ${entry.errors.map(error => `${error.name} ${error.mode}=${error.value}`).join(', ')}`),
      scoreImpact: Math.min(8, interfaceErrors.length * 2),
      action: {
        key: 'capacity.interface_errors',
        title: 'Investigate network errors and drops',
        why: 'Packet loss retries look like application latency and are hard to see without counters.',
        steps: [
          'Check the switch port for errors, duplex, and speed negotiation.',
          'Compare error deltas over time; a static counter from boot is less urgent than a rising one.',
          'Replace cables or optics when CRC errors increase.',
        ],
        verification: 'Interface error counters stop increasing over a 24-hour window.',
      },
    }))
  }
  return findings
}

/**
 * Build alerting-quality findings.
 * @param data - collected data.
 * @returns findings.
 */
function alertingFindings(data) {
  const findings = []
  if (!data.available.events) {
    findings.push(makeFinding({
      id: 'alerting.events_unavailable',
      category: 'alerting',
      severity: 'low',
      title: 'Event history could not be read',
      detail: 'Trigger-noise analysis is incomplete because event history is unavailable.',
      evidence: ['event.get failed; see data-quality warnings'],
      scoreImpact: 8,
      action: {
        key: 'alerting.events_unavailable',
        title: 'Grant read access to events',
        why: 'Noise and flapping cannot be measured without event history.',
        steps: [
          'Confirm the API user can read events and that history retention covers the audit window.',
          'Re-run with a shorter window when retention is limited.',
        ],
        verification: 'event.get returns events for the requested window.',
      },
    }))
  }
  const failed = data.failedAlerts
  if (failed.length > 0) {
    const errors = new Map()
    for (const alert of failed) {
      const key = String(alert.error ?? '').trim() || `status ${alert.status} without error text`
      errors.set(key, (errors.get(key) ?? 0) + 1)
    }
    const botBlocked = [...errors.keys()].some(error => /bot was blocked/iu.test(error))
    const steps = [
      'Open Alerts → Failed alerts and group errors by media type.',
      'Test the media type with a manual test message from Users → Media.',
      'Fix SMTP, webhook, or token configuration and confirm a retry succeeds.',
    ]
    if (botBlocked) {
      steps.push('A media type reports "bot was blocked by the user": restore the bot in the chat or replace the Telegram media type before testing again.')
    }
    findings.push(makeFinding({
      id: 'alerting.failed_delivery',
      category: 'alerting',
      severity: 'high',
      title: `${failed.length}${failed.length >= 200 ? '+' : ''} alert(s) failed to deliver in the last 24 hours`,
      detail: 'Notification delivery is the last hop of monitoring; a failure here means nobody was told.',
      evidence: [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([message, count]) => `${count}× ${truncate(message, 90)}`),
      scoreImpact: Math.min(20, 10 + failed.length),
      action: {
        key: 'alerting.failed_delivery',
        title: 'Repair alert delivery',
        why: 'A silent notification path makes every trigger above it useless.',
        steps,
        verification: 'A test alert reaches the responder and no new failed alerts appear for 24 hours.',
      },
    }))
  }
  const noisy = [...data.eventCounts.entries()]
    .filter(([, value]) => value.count >= Math.max(5, data.windowDays * 2))
    .sort((a, b) => b[1].count - a[1].count)
  if (noisy.length > 0) {
    findings.push(makeFinding({
      id: 'alerting.noisy_triggers',
      category: 'alerting',
      severity: 'medium',
      title: `${noisy.length} trigger(s) produced repeated problems in the last ${data.windowDays} day(s)`,
      detail: 'Repeated problem events indicate a threshold that is too tight, a flapping dependency, or missing hysteresis.',
      evidence: noisy.slice(0, 6).map(([, value]) => `${value.count}× ${truncate(value.name, 80)}`),
      scoreImpact: Math.min(15, 4 + noisy.length),
      action: {
        key: 'alerting.noisy_triggers',
        title: 'Tune or suppress noisy triggers',
        why: 'Alert fatigue is the main reason real incidents are missed.',
        steps: [
          'Review the trigger expression and the event timeline for the noisiest entries.',
          'Add hysteresis, a longer evaluation window, or a dependency on the real root-cause trigger.',
          'Use maintenance windows only for planned work; document them with an expiry.',
          'Confirm the event rate falls in the next 7-day window.',
        ],
        verification: 'No trigger produces more than two problems per day without a documented reason.',
      },
    }))
  }
  const errorTriggers = data.errorTriggers.filter(trigger => typeof trigger.error === 'string' && trigger.error !== '')
  if (errorTriggers.length > 0) {
    findings.push(makeFinding({
      id: 'alerting.trigger_errors',
      category: 'alerting',
      severity: 'medium',
      title: `${errorTriggers.length} enabled trigger(s) have expression errors`,
      detail: 'A trigger with an expression error cannot fire, so its condition is unmonitored.',
      evidence: errorTriggers.slice(0, 6).map(trigger => `${truncate(trigger.description ?? trigger.triggerid, 70)}: ${truncate(trigger.error, 70)}`),
      scoreImpact: Math.min(15, 5 + errorTriggers.length),
      action: {
        key: 'alerting.trigger_errors',
        title: 'Fix broken trigger expressions',
        why: 'A broken trigger looks enabled but never alerts.',
        steps: [
          'Open each trigger and read the expression error in the configuration form.',
          'Fix missing items, unsupported functions, or invalid macro references.',
          'Re-test the expression and confirm the trigger state is OK, not unknown.',
        ],
        verification: 'No enabled trigger reports an expression error.',
      },
    }))
  }
  const maintenanceShare = data.hosts.length === 0 ? 0 : data.maintenanceHostIds.size / data.hosts.length
  if (data.maintenanceHostIds.size > 0 && maintenanceShare >= 0.25) {
    findings.push(makeFinding({
      id: 'alerting.maintenance',
      category: 'alerting',
      severity: 'low',
      title: `${data.maintenanceHostIds.size} of ${data.hosts.length} host(s) are in active maintenance`,
      detail: 'A large maintenance share can hide real incidents and is often left behind after planned work.',
      evidence: data.maintenance.slice(0, 4).map(window => `${window.name} (until ${timestamp(Number(window.active_till))})`),
      scoreImpact: Math.min(8, Math.round(maintenanceShare * 20)),
      action: {
        key: 'alerting.maintenance',
        title: 'Review active maintenance windows',
        why: 'Maintenance suppresses problems; stale windows are invisible outages.',
        steps: [
          'Confirm every active window matches planned work and has an end time.',
          'Remove or shorten windows that were left open after a change.',
          'Prefer host-specific windows over whole-group windows.',
        ],
        verification: 'Every active maintenance window has an owner, a reason, and an end time.',
      },
    }))
  }
  return findings
}

/**
 * Compute category and total scores from findings.
 * @param findings - all findings.
 * @returns score model.
 */
export function computeScore(findings) {
  const categories = {}
  for (const key of Object.keys(SCORE_WEIGHTS)) {
    const deductions = findings
      .filter(finding => finding.category === key)
      .reduce((sum, finding) => sum + finding.scoreImpact, 0)
    categories[key] = {
      key,
      label: CATEGORY_LABELS[key],
      score: clamp(100 - deductions, 0, 100),
      weight: SCORE_WEIGHTS[key],
      deductions: clamp(deductions, 0, 100),
    }
  }
  const total = Math.round(Object.values(categories).reduce((sum, category) => sum + category.score * category.weight, 0))
  const grade = total >= 90 ? 'A' : total >= 80 ? 'B' : total >= 70 ? 'C' : total >= 55 ? 'D' : 'F'
  return { total, grade, categories }
}

/**
 * Convert findings into deduplicated, priority-ordered recommendations.
 * @param findings - all findings.
 * @param limit - maximum number of recommendations.
 * @returns recommendations.
 */
export function buildRecommendations(findings, limit = 18) {
  const priorityFor = severity => severity === 'critical' ? 'P0'
    : severity === 'high' ? 'P1'
      : severity === 'medium' ? 'P2'
        : 'P3'
  const rank = { P0: 0, P1: 1, P2: 2, P3: 3 }
  const seen = new Set()
  const recommendations = []
  const ordered = [...findings].sort((a, b) => rank[priorityFor(a.severity)] - rank[priorityFor(b.severity)] || b.scoreImpact - a.scoreImpact)
  for (const finding of ordered) {
    const action = finding.action
    if (action === undefined || seen.has(action.key)) continue
    seen.add(action.key)
    recommendations.push({
      priority: priorityFor(finding.severity),
      severity: finding.severity,
      key: action.key,
      title: action.title,
      why: action.why,
      steps: action.steps ?? [],
      verification: action.verification ?? '',
      sourceFinding: finding.id,
    })
    if (recommendations.length >= limit) break
  }
  return recommendations
}

/**
 * Summarize the snapshot for report headers and tool output.
 * @param data - collected data.
 * @param findings - all findings.
 * @returns counters and top lists.
 */
export function summarize(data, findings) {
  const monitoredHosts = data.hosts.filter(host => String(host.status) === '0')
  const availability = { available: 0, unavailable: 0, unknown: 0 }
  for (const host of data.hosts) {
    for (const iface of host.interfaces ?? []) {
      if (Number(iface.type) !== 1) continue
      availability[availabilityLabel(iface.available)] += 1
    }
  }
  const bySeverity = [0, 0, 0, 0, 0, 0]
  for (const problem of data.problems) bySeverity[clamp(Number(problem.severity) || 0, 0, 5)] += 1
  const staleness = [...data.freshness.values()].reduce((sum, entry) => sum + entry.stale, 0)
  const unsupported = data.unsupportedItems.length
  return {
    hosts: data.hosts.length,
    monitoredHosts: monitoredHosts.length,
    unmonitoredHosts: data.hosts.length - monitoredHosts.length,
    maintenanceHosts: data.maintenanceHostIds.size,
    agentAvailable: availability.available,
    agentUnavailable: availability.unavailable,
    agentUnknown: availability.unknown,
    openProblems: data.problems.length,
    bySeverity,
    unacknowledged: data.problems.filter(problem => String(problem.acknowledged) !== '1' && Number(problem.severity) >= 3).length,
    unsupportedItems: unsupported,
    unsupportedCapped: unsupported >= 2_000,
    staleItems: staleness,
    noisyTriggers: [...data.eventCounts.values()].filter(value => value.count >= 10).length,
    failedAlerts: data.failedAlerts.length,
    failedAlertsCapped: data.failedAlerts.length >= 200,
    queuedItems: data.queue.count,
    staleProxies: data.proxies.filter(proxy => {
      const lastaccess = Number(proxy.lastaccess) || 0
      return lastaccess === 0 || data.now - lastaccess > 300
    }).length,
    items: data.items.length,
    events: data.events.length,
    slas: data.slas.length,
    criticalFindings: findings.filter(finding => finding.severity === 'critical').length,
    highFindings: findings.filter(finding => finding.severity === 'high').length,
  }
}

/**
 * Run a complete assessment.
 * @param client - Zabbix client.
 * @param options - scope, window, severity, and detail options.
 * @param config - resolved plugin configuration.
 * @param signal - caller cancellation.
 * @returns report model.
 */
export async function analyze(client, options = {}, config = {}, signal) {
  const startedAt = Date.now()
  const normalized = normalizeOptions(options)
  const scope = await resolveScope(client, normalized, signal)
  const data = await collect(client, scope, normalized, config, signal)
  await forecastDisks(client, data, signal, data.warnings)
  const findings = [
    ...availabilityFindings(data),
    ...incidentFindings(data),
    ...coverageFindings(data),
    ...capacityFindings(data),
    ...alertingFindings(data),
  ].sort((a, b) => {
    const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
    return rank[a.severity] - rank[b.severity] || b.scoreImpact - a.scoreImpact
  })
  const score = computeScore(findings)
  const recommendations = buildRecommendations(findings)
  const summary = summarize(data, findings)
  return {
    ok: true,
    generatedAt: Math.floor(Date.now() / 1_000),
    meta: {
      scope: scope.kind,
      scopeLabel: scope.label,
      target: normalized.target,
      windowDays: normalized.windowDays,
      severityMin: normalized.severityMin,
      zabbixVersion: data.version,
      durationMs: Date.now() - startedAt,
      apiCalls: client.apiCalls,
      warnings: data.warnings,
      truncated: data.truncated,
      hostLimit: config.maxHosts,
    },
    score,
    summary,
    findings,
    recommendations,
    hosts: data.hosts.map(host => {
      const freshness = data.freshness.get(host.hostid)
      const capacity = data.capacity.get(host.hostid)
      const problems = data.problems.filter(problem => (data.triggerHosts.get(problem.objectid) ?? []).some(entry => entry.hostid === host.hostid))
      return {
        hostid: host.hostid,
        host: host.host,
        name: host.name,
        status: String(host.status) === '0' ? 'monitored' : 'unmonitored',
        maintenance: data.maintenanceHostIds.has(host.hostid),
        interfaces: (host.interfaces ?? []).map(iface => ({
          type: Number(iface.type),
          available: availabilityLabel(iface.available),
          error: iface.error,
        })),
        groups: (host.hostgroups ?? []).map(group => group.name),
        templates: (host.parentTemplates ?? []).map(template => template.name),
        problems: problems.length,
        maxSeverity: problems.reduce((max, problem) => Math.max(max, Number(problem.severity) || 0), 0),
        items: freshness?.count ?? 0,
        staleItems: freshness?.stale ?? 0,
        unsupportedItems: freshness?.unsupported ?? 0,
        cpu: capacity?.cpu?.value ?? null,
        memory: capacity?.memory?.value ?? null,
        disks: capacity?.disks.slice(0, 4) ?? [],
      }
    }),
  }
}

/**
 * Return the severity label for a numeric severity.
 * @param severity - numeric severity.
 * @returns the label.
 */
export function severityLabel(severity) {
  return SEVERITY_NAMES[clamp(Number(severity) || 0, 0, 5)]
}

/**
 * Use the mean helper in this module so the public import remains stable.
 * @param values - numbers.
 * @returns the arithmetic mean.
 */
export function average(values) {
  return mean(values)
}

/**
 * Expose the linear fit helper for capacity projections.
 * @param points - timestamped samples.
 * @returns the fitted line.
 */
export function fitTrend(points) {
  return linearFit(points)
}
