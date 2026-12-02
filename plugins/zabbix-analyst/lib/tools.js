/**
 * Model-facing Zabbix tools.
 *
 * Every tool is read-only except `zabbix_report`, which writes a Markdown file
 * inside the session working directory and refuses paths outside it.
 */

import { access, mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { ZabbixClient } from './client.js'
import { assertConfigured, resolveConfig } from './config.js'
import { EXTRA_READ_METHODS, READ_ONLY_METHOD_PATTERN } from './constants.js'
import { analyze, capacityByHost, freshnessByHost, readQueue } from './analyze.js'
import { compareCapacity, renderCapacity } from './capacity.js'
import { catalogMetrics, readMetricHistory, renderMetricCatalog, renderMetricHistory } from './metrics.js'
import {
  renderAnalysis,
  renderApiResult,
  renderHistory,
  renderHost,
  renderOverview,
  renderProblemTable,
  renderProblems,
} from './render.js'
import {
  clamp,
  errorMessage,
  mean,
  percentile,
} from './util.js'

/** Shared text output declaration. */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

/** An empty object parameter schema. */
const EMPTY_PARAMS = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
}

/**
 * Build a JSON object parameter schema with a closed property set.
 * @param properties - property schemas.
 * @param required - required property names.
 * @returns the object schema.
 */
function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * Resolve the effective runtime client for one call.
 * @param rowConfig - plugin row configuration.
 * @param options - environment overrides used by tests.
 * @returns resolved config and client.
 */
export function createClient(rowConfig, options = {}) {
  const config = assertConfigured(resolveConfig(rowConfig, options))
  return { config, client: new ZabbixClient(config) }
}

/**
 * Resolve a host group name to its id.
 * @param client - Zabbix client.
 * @param name - group name.
 * @param signal - cancellation.
 * @returns the group row.
 */
async function resolveGroup(client, name, signal) {
  const exact = await client.hostGroups({ output: ['groupid', 'name'], filter: { name: [name] } }, { signal })
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) throw new Error(`Host group name is ambiguous: ${name}`)
  const matches = await client.hostGroups({ output: ['groupid', 'name'], search: { name }, limit: 20 }, { signal })
  const selected = matches.find(group => group.name.toLowerCase() === name.toLowerCase())
  if (selected !== undefined) return selected
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) throw new Error(`Host group not found: ${name}`)
  throw new Error(`Host group name is ambiguous: ${name} matches ${matches.map(group => group.name).join(', ')}`)
}

/**
 * Resolve a host name to one host row.
 * @param client - Zabbix client.
 * @param name - host technical name.
 * @param signal - cancellation.
 * @returns the host row.
 */
async function resolveHost(client, name, signal) {
  let rows = await client.hosts({ output: ['hostid', 'host', 'name'], filter: { host: [name] } }, { signal })
  if (rows.length === 0) {
    rows = await client.hosts({ output: ['hostid', 'host', 'name'], search: { host: name }, limit: 20 }, { signal })
  }
  if (rows.length === 0) throw new Error(`Host not found: ${name}`)
  const exact = rows.find(row => row.host.toLowerCase() === name.toLowerCase())
  if (exact !== undefined) return exact
  if (rows.length === 1) return rows[0]
  throw new Error(`Host name is ambiguous: ${name} matches ${rows.map(row => row.host).join(', ')}`)
}

/**
 * Enrich problems with trigger names and host rows.
 * @param client - Zabbix client.
 * @param problems - `problem.get` rows.
 * @param signal - cancellation.
 * @returns enriched rows.
 */
async function enrichProblems(client, problems, signal) {
  const ids = [...new Set(problems.map(problem => problem.objectid).filter(Boolean))]
  const triggers = ids.length === 0 ? [] : await client.triggers({
    output: ['triggerid', 'description', 'priority'],
    selectHosts: ['hostid', 'host', 'name'],
    triggerids: ids,
  }, { signal })
  const byId = new Map(triggers.map(trigger => [trigger.triggerid, trigger]))
  return problems.map(problem => {
    const trigger = byId.get(problem.objectid)
    return {
      ...problem,
      triggerName: trigger?.description ?? problem.name,
      hosts: trigger?.hosts ?? [],
      tags: (problem.tags ?? []).slice(0, 3).map(tag => `${tag.tag}:${tag.value}`).join(', '),
    }
  })
}

/**
 * Read one item series, preferring history and falling back to trends.
 * @param client - Zabbix client.
 * @param item - item row.
 * @param windowHours - lookback window.
 * @param limit - maximum points.
 * @param signal - cancellation.
 * @returns source and chronological points.
 */
async function readSeries(client, item, windowHours, limit, signal) {
  const now = Math.floor(Date.now() / 1_000)
  const timeFrom = now - windowHours * 3_600
  const numeric = String(item.value_type) === '0' || String(item.value_type) === '3'
  const history = await client.history({
    itemids: [item.itemid],
    history: Number(item.value_type),
    time_from: timeFrom,
    time_till: now,
    sortfield: ['clock'],
    sortorder: 'DESC',
    limit,
  }, { signal })
  if (history.length > 0) {
    const points = history
      .map(row => ({ clock: Number(row.clock), value: numeric ? Number(row.value) : row.value }))
      .filter(point => Number.isFinite(point.clock) && (numeric ? Number.isFinite(point.value) : true))
      .sort((a, b) => a.clock - b.clock)
    return { source: 'history', points }
  }
  if (numeric) {
    const trends = await client.trends({
      itemids: [item.itemid],
      time_from: timeFrom,
      time_till: now,
      output: ['clock', 'value_avg', 'value_min', 'value_max'],
      limit,
    }, { signal })
    if (trends.length > 0) {
      const points = trends
        .map(row => ({ clock: Number(row.clock), value: Number(row.value_avg) }))
        .filter(point => Number.isFinite(point.clock) && Number.isFinite(point.value))
        .sort((a, b) => a.clock - b.clock)
      return { source: 'trend', points }
    }
  }
  const last = Number(item.lastvalue)
  return {
    source: 'lastvalue',
    points: Number.isFinite(last) ? [{ clock: Number(item.lastclock) || now, value: numeric ? last : item.lastvalue }] : [],
  }
}

/**
 * Compute descriptive statistics for numeric points.
 * @param points - series points.
 * @returns statistic object.
 */
function statistics(points) {
  const values = points.map(point => Number(point.value)).filter(value => Number.isFinite(value))
  if (values.length === 0) {
    return { count: 0, min: 0, max: 0, avg: 0, p95: 0, last: 0 }
  }
  return {
    count: values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    avg: mean(values),
    p95: percentile(values, 0.95),
    last: values[values.length - 1],
  }
}

/**
 * Downsample points for rendering.
 * @param points - chronological points.
 * @param max - maximum count.
 * @returns sampled points.
 */
function downsample(points, max = 60) {
  if (points.length <= max) return points
  return Array.from({ length: max }, (_, index) => points[Math.round(index * (points.length - 1) / (max - 1))])
}

/**
 * Build the overview payload.
 * @param client - Zabbix client.
 * @param config - resolved configuration.
 * @param group - optional host group filter.
 * @param signal - cancellation.
 * @returns overview data.
 */
async function buildOverview(client, config, group, signal) {
  const version = await client.version({ signal })
  let groupIds
  let groupName
  if (group !== undefined && group !== '') {
    const resolved = await resolveGroup(client, group, signal)
    groupIds = [resolved.groupid]
    groupName = resolved.name
  }
  const scopeFilter = groupIds === undefined ? {} : { groupids: groupIds }
  const warnings = []
  const safe = async (label, fn, fallback) => {
    try {
      return await fn()
    } catch (error) {
      warnings.push(`${label}: ${errorMessage(error)}`)
      return fallback
    }
  }
  const [hosts, problemsRaw, proxies, queue, maintenanceRows] = await Promise.all([
    client.hosts({
      output: ['hostid', 'host', 'status'],
      selectInterfaces: ['type', 'available'],
      selectHostGroups: ['groupid', 'name'],
      ...scopeFilter,
    }, { signal }),
    safe('problems', () => client.problems({
      output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged'],
      sortfield: ['eventid'],
      sortorder: 'DESC',
      limit: 1_000,
      ...scopeFilter,
    }, { signal }), []),
    safe('proxies', () => client.proxies({ output: 'extend' }, { signal }), []),
    safe('queue', () => readQueue(client, signal), { count: 0, oldest: 0, source: 'unavailable' }),
    safe('maintenance', () => client.maintenance({
      output: ['maintenanceid', 'name', 'active_since', 'active_till'],
      selectHosts: ['hostid'],
    }, { signal }), []),
  ])

  const now = Math.floor(Date.now() / 1_000)
  const problems = await enrichProblems(client, problemsRaw, signal)
  problems.sort((a, b) => Number(b.severity) - Number(a.severity) || Number(b.clock) - Number(a.clock))
  const agents = { available: 0, unavailable: 0, unknown: 0 }
  for (const host of hosts) {
    for (const iface of host.interfaces ?? []) {
      if (Number(iface.type) !== 1) continue
      if (String(iface.available) === '1') agents.available += 1
      else if (String(iface.available) === '2') agents.unavailable += 1
      else agents.unknown += 1
    }
  }
  const bySeverity = [0, 0, 0, 0, 0, 0]
  for (const problem of problems) bySeverity[clamp(Number(problem.severity) || 0, 0, 5)] += 1
  const affected = new Set()
  for (const problem of problems) for (const host of problem.hosts) affected.add(host.hostid)

  const hostById = new Map(hosts.map(host => [host.hostid, host]))
  const groupStats = new Map()
  for (const host of hosts) {
    for (const hostGroup of host.hostgroups ?? []) {
      const entry = groupStats.get(hostGroup.groupid) ?? { name: hostGroup.name, hosts: 0, problemHosts: new Set() }
      entry.hosts += 1
      groupStats.set(hostGroup.groupid, entry)
    }
  }
  for (const problem of problems) {
    for (const problemHost of problem.hosts) {
      const host = hostById.get(problemHost.hostid)
      for (const hostGroup of host?.hostgroups ?? []) {
        groupStats.get(hostGroup.groupid)?.problemHosts.add(host.hostid)
      }
    }
  }
  const candidateHostIds = new Set(hosts.map(host => host.hostid))
  const activeMaintenance = maintenanceRows
    .filter(row => Number(row.active_since) <= now && Number(row.active_till) > now)
    .filter(window => (window.hosts ?? []).some(host => candidateHostIds.has(host.hostid)))
  const maintenanceHostIds = new Set()
  for (const window of activeMaintenance) for (const host of window.hosts ?? []) maintenanceHostIds.add(host.hostid)
  const staleProxies = proxies.filter(proxy => {
    const lastaccess = Number(proxy.lastaccess) || 0
    return lastaccess === 0 || now - lastaccess > 300
  })

  return {
    version,
    baseUrl: config.baseUrl,
    generatedAt: now,
    group: groupName,
    hosts: {
      total: hosts.length,
      monitored: hosts.filter(host => String(host.status) === '0').length,
      unmonitored: hosts.filter(host => String(host.status) !== '0').length,
    },
    agents,
    problems: {
      total: problems.length,
      capped: problemsRaw.length >= 1_000,
      unacknowledged: problems.filter(problem => String(problem.acknowledged) !== '1').length,
      bySeverity,
      affectedHosts: affected.size,
      top: problems.slice(0, 8),
    },
    groups: [...groupStats.values()]
      .map(entry => ({ name: entry.name, hosts: entry.hosts, problems: entry.problemHosts.size }))
      .filter(entry => entry.problems > 0)
      .sort((a, b) => b.problems - a.problems),
    maintenance: { windows: activeMaintenance.length, hosts: maintenanceHostIds.size },
    proxies: { total: proxies.length, stale: staleProxies.length, names: staleProxies.map(proxy => proxy.host) },
    queue: { count: queue.count, oldest: queue.oldest, source: queue.source },
    warnings,
  }
}

/**
 * Build the problems payload.
 * @param client - Zabbix client.
 * @param args - tool arguments.
 * @param signal - cancellation.
 * @returns problems payload.
 */
async function buildProblems(client, args, signal) {
  const now = Math.floor(Date.now() / 1_000)
  let scopeFilter = {}
  let hostFilter
  if (typeof args.host === 'string' && args.host !== '') {
    const host = await resolveHost(client, args.host, signal)
    scopeFilter = { hostids: [host.hostid] }
    hostFilter = host.host
  } else if (typeof args.group === 'string' && args.group !== '') {
    const group = await resolveGroup(client, args.group, signal)
    scopeFilter = { groupids: [group.groupid] }
    hostFilter = `group ${group.name}`
  }
  const severityMin = clamp(Number(args.severity_min ?? 0), 0, 5)
  const limit = clamp(Number(args.limit ?? 20), 1, 50)
  const rows = await client.problems({
    output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged', 'suppressed'],
    selectTags: 'extend',
    selectAcknowledges: ['acknowledgeid', 'clock'],
    sortfield: ['eventid'],
    sortorder: 'DESC',
    limit: 1_000,
    // Push the severity floor into the API so a 1,000-row page is not filled
    // with lower-severity problems that would be filtered away locally.
    severities: severityMin > 0 ? [severityMin, 5] : undefined,
    ...scopeFilter,
  }, { signal })
  let filtered = rows.filter(problem => Number(problem.severity) >= severityMin)
  if (args.sort === 'age') filtered.sort((a, b) => Number(a.clock) - Number(b.clock))
  else filtered.sort((a, b) => Number(b.severity) - Number(a.severity) || Number(b.clock) - Number(a.clock))
  if (args.unacknowledged_only === true) {
    filtered = filtered.filter(problem => String(problem.acknowledged) !== '1')
  }
  if (Number(args.age_days) > 0) {
    filtered = filtered.filter(problem => now - Number(problem.clock) > Number(args.age_days) * 86_400)
  }
  const enriched = await enrichProblems(client, filtered.slice(0, Math.max(limit, 200)), signal)
  return {
    generatedAt: now,
    hostFilter,
    total: filtered.length,
    limit,
    rows: enriched.slice(0, limit),
  }
}

/**
 * Build the host detail payload.
 * @param client - Zabbix client.
 * @param args - tool arguments.
 * @param signal - cancellation.
 * @returns host payload.
 */
async function buildHost(client, args, signal) {
  const now = Math.floor(Date.now() / 1_000)
  const hostRow = await resolveHost(client, args.host, signal)
  const [host] = await client.hosts({
    output: ['hostid', 'host', 'name', 'status', 'description'],
    selectInterfaces: ['interfaceid', 'type', 'main', 'available', 'error', 'ip', 'dns', 'port'],
    selectHostGroups: ['groupid', 'name'],
    selectParentTemplates: ['templateid', 'name'],
    hostids: [hostRow.hostid],
  }, { signal })
  const problemsRaw = await client.problems({
    output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged', 'suppressed'],
    selectTags: 'extend',
    selectAcknowledges: ['acknowledgeid', 'clock'],
    hostids: [hostRow.hostid],
    sortfield: ['eventid'],
    sortorder: 'DESC',
    limit: 200,
  }, { signal })
  const problems = await enrichProblems(client, problemsRaw, signal)
  problems.sort((a, b) => Number(b.severity) - Number(a.severity) || Number(b.clock) - Number(a.clock))
  let maintenance = false
  try {
    const windows = await client.maintenance({ output: ['maintenanceid', 'active_till'], hostids: [hostRow.hostid] }, { signal })
    maintenance = windows.some(window => Number(window.active_till) > now)
  } catch (error) {
    // Maintenance visibility is optional; the host view stays useful without it.
    if (error?.code === 'ABORTED' || error?.name === 'AbortError') throw error
  }
  const items = await client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'lastvalue', 'prevvalue', 'units', 'value_type', 'state', 'error', 'lastclock', 'delay'],
    hostids: [hostRow.hostid],
    monitored: true,
    limit: 3_000,
  }, { signal })
  const freshness = freshnessByHost(items, now).get(hostRow.hostid) ?? { count: 0, stale: 0, unsupported: 0, lastUpdate: 0 }
  const rawCapacity = capacityByHost(items).get(hostRow.hostid)
  const capacity = {
    cpu: rawCapacity?.cpu?.value ?? null,
    memory: rawCapacity?.memory?.value ?? null,
    swap: rawCapacity?.swap?.value ?? null,
    load: rawCapacity?.load?.value ?? null,
    uptime: rawCapacity?.uptime?.value ?? null,
    ping: rawCapacity?.ping?.value ?? null,
    disks: rawCapacity?.disks ?? [],
    inodes: rawCapacity?.inodes ?? [],
    interfaceErrors: rawCapacity?.interfaceErrors ?? [],
  }
  const unsupported = items.filter(item => String(item.state) === '1').slice(0, 10)
  const historySummary = []
  if (args.include_history !== false) {
    const candidates = []
    if (capacity.cpu !== null) candidates.push(items.find(item => item.itemid === capacity.cpu.itemid))
    candidates.push(items.find(item => item.key_?.startsWith('vm.memory.utilization')))
    if (capacity.disks.length > 0) candidates.push(items.find(item => item.itemid === capacity.disks[0].itemid))
    for (const item of candidates.filter(Boolean).slice(0, 3)) {
      try {
        const series = await readSeries(client, item, clamp(Number(args.window_hours ?? 24), 1, 168), 200, signal)
        const stats = statistics(series.points)
        if (stats.count > 0) {
          historySummary.push({
            name: item.name,
            key: item.key_,
            last: stats.last,
            min: stats.min,
            max: stats.max,
            avg: stats.avg,
            points: stats.count,
          })
        }
      } catch (error) {
        // A single unavailable series must not fail the whole host view.
        if (error?.code === 'ABORTED' || error?.name === 'AbortError') throw error
      }
    }
  }
  return {
    generatedAt: now,
    host: {
      host: host.host,
      name: host.name,
      status: String(host.status) === '0' ? 'monitored' : 'unmonitored',
      maintenance,
      groups: (host.hostgroups ?? []).map(group => group.name),
      templates: (host.parentTemplates ?? []).map(template => template.name),
      interfaces: (host.interfaces ?? []).map(iface => ({
        type: { 1: 'agent', 2: 'SNMP', 3: 'IPMI', 4: 'JMX' }[Number(iface.type)] ?? 'unknown',
        available: String(iface.available) === '1' ? 'available' : String(iface.available) === '2' ? 'unavailable' : 'unknown',
        address: iface.ip || iface.dns,
        error: iface.error,
      })),
    },
    problems,
    coverage: {
      items: freshness.count,
      stale: freshness.stale,
      unsupported: unsupported.length,
      lastUpdate: freshness.lastUpdate,
    },
    capacity,
    unsupported,
    historySummary,
  }
}

/**
 * Build the history payload.
 * @param client - Zabbix client.
 * @param args - tool arguments.
 * @param signal - cancellation.
 * @returns history payload.
 */
async function buildHistory(client, args, signal) {
  const host = await resolveHost(client, args.host, signal)
  const search = String(args.item)
  let items = await client.items({
    output: ['itemid', 'hostid', 'key_', 'name', 'units', 'value_type', 'lastvalue', 'lastclock'],
    hostids: [host.hostid],
    search: { key_: search },
    limit: 20,
  }, { signal })
  if (items.length === 0) {
    items = await client.items({
      output: ['itemid', 'hostid', 'key_', 'name', 'units', 'value_type', 'lastvalue', 'lastclock'],
      hostids: [host.hostid],
      search: { name: search },
      limit: 20,
    }, { signal })
  }
  if (items.length === 0) throw new Error(`No item matching "${search}" on ${host.host}`)
  const exact = items.find(item => item.key_ === search)
  const item = exact ?? items[0]
  const windowHours = clamp(Number(args.window_hours ?? 24), 1, 720)
  const series = await readSeries(client, item, windowHours, clamp(Number(args.limit ?? 300), 1, 500), signal)
  const numeric = ['0', '3'].includes(String(item.value_type))
  const stats = numeric
    ? statistics(series.points)
    : { count: series.points.length, min: 0, max: 0, avg: 0, p95: 0, last: 0 }
  return {
    generatedAt: Math.floor(Date.now() / 1_000),
    host,
    numeric,
    item: { itemid: item.itemid, key: item.key_, name: item.name, units: item.units ?? '', valueType: item.value_type },
    windowHours,
    source: series.source,
    stats,
    series: downsample(series.points, 60),
    alternatives: items.filter(candidate => candidate.itemid !== item.itemid).slice(0, 5).map(candidate => ({ key: candidate.key_, name: candidate.name })),
  }
}

/**
 * Write a Markdown report under the session working directory.
 * @param cwd - absolute working directory.
 * @param requested - requested relative or absolute path.
 * @param content - report body.
 * @param overwrite - whether an existing file may be replaced.
 * @returns absolute path and byte length.
 */
export async function writeReportFile(cwd, requested, content, overwrite = false) {
  const target = requested === undefined || requested === ''
    ? resolve(cwd, `zabbix-report-${new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 16)}.md`)
    : isAbsolute(requested) ? resolve(requested) : resolve(cwd, requested)
  const rel = relative(cwd, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Report path must stay inside the session working directory')
  }
  if (!target.toLowerCase().endsWith('.md')) throw new Error('Report path must end with .md')
  await mkdir(dirname(target), { recursive: true })
  // Validate physical locations after directory creation: a workspace symlink
  // must not move the write outside the approved directory.
  const [realCwd, realParent] = await Promise.all([realpath(cwd), realpath(dirname(target))])
  if (realParent !== realCwd && !realParent.startsWith(`${realCwd}${sep}`)) {
    throw new Error('Report path must stay inside the session working directory')
  }
  let existingTarget
  try {
    existingTarget = await realpath(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (existingTarget !== undefined) {
    if (existingTarget !== realParent && !existingTarget.startsWith(`${realParent}${sep}`)) {
      throw new Error('Report path must stay inside the session working directory')
    }
    if (overwrite !== true) throw new Error(`Report already exists: ${target}. Pass overwrite=true to replace it.`)
  } else if (overwrite !== true) {
    try {
      await access(target)
      throw new Error(`Report already exists: ${target}. Pass overwrite=true to replace it.`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  await writeFile(target, content, 'utf8')
  return { path: target, bytes: Buffer.byteLength(content, 'utf8') }
}

/**
 * Create every tool definition.
 * @param options - plugin context accessors and row configuration.
 * @returns tool definitions.
 */
export function createTools(options) {
  const { rowConfig, getCwd } = options
  const clientFor = (callOptions = {}) => createClient(rowConfig, callOptions)
  return [
    {
      name: 'zabbix_overview',
      description: 'Read a compact health overview of the Zabbix installation: host and agent availability, open problems by severity, maintenance, proxies, and queue depth. Start here before a deeper audit.',
      parameters: objectSchema({
        group: { type: 'string', description: 'Optional host group name; omit for the whole instance.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 90_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { config, client } = clientFor(options.runtime)
        const overview = await buildOverview(client, config, args.group, exec.signal)
        return renderOverview(overview)
      },
    },
    {
      name: 'zabbix_problems',
      description: 'List open Zabbix problems with severity, age, affected hosts, acknowledgement state, and tags. Filter by host, host group, severity, age, or acknowledgement.',
      parameters: objectSchema({
        host: { type: 'string', description: 'Host technical name; narrows results to one host.' },
        group: { type: 'string', description: 'Host group name; used when host is omitted.' },
        severity_min: { type: 'integer', enum: [0, 1, 2, 3, 4, 5], description: 'Minimum severity: 0 not classified, 1 info, 2 warning, 3 average, 4 high, 5 disaster. Default 0.' },
        unacknowledged_only: { type: 'boolean', description: 'Return only problems without an acknowledgement.' },
        age_days: { type: 'integer', description: 'Return only problems older than this many days. Omit for all ages.' },
        limit: { type: 'integer', description: 'Rows to return, 1-50. Default 20.' },
        sort: { type: 'string', enum: ['severity', 'age'], description: 'Sort by severity (default) or oldest first.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        const result = await buildProblems(client, args, exec.signal)
        return renderProblems(result)
      },
    },
    {
      name: 'zabbix_host',
      description: 'Inspect one Zabbix host: interfaces and agent availability, groups, templates, open problems, item coverage, unsupported items, CPU/memory/disk/load capacity, and short history for key metrics.',
      parameters: objectSchema({
        host: { type: 'string', description: 'Host technical name.' },
        window_hours: { type: 'integer', description: 'History window for key metrics, 1-168. Default 24.' },
        include_history: { type: 'boolean', description: 'Read short histories for CPU, memory, and the busiest filesystem. Default true.' },
      }, ['host']),
      output: TEXT_OUTPUT,
      timeoutMs: 90_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        const result = await buildHost(client, args, exec.signal)
        return renderHost(result)
      },
    },
    {
      name: 'zabbix_history',
      description: 'Read one Zabbix item history or trend series by host and item key or name, with last/min/max/average/p95 and a compact trend line. Use it to confirm a spike, a trend, or a recovery.',
      parameters: objectSchema({
        host: { type: 'string', description: 'Host technical name.' },
        item: { type: 'string', description: 'Item key (for example system.cpu.util) or a substring of the item name.' },
        window_hours: { type: 'integer', description: 'Lookback window in hours, 1-720. Default 24.' },
        limit: { type: 'integer', description: 'Maximum raw points to request, 1-500. Default 300.' },
      }, ['host', 'item']),
      output: TEXT_OUTPUT,
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        const result = await buildHistory(client, args, exec.signal)
        return renderHistory(result)
      },
    },
    {
      name: 'zabbix_capacity',
      description: 'Compare CPU, RAM, disk space, and disk read/write (IOPS, await, utilization) on one server or VPS over 7/30/90-day windows. Reads Zabbix trends first and raw history per window, reports coverage, growth per day, and projected disk exhaustion. On a KVM node, pass vps to analyze one libvirt guest; when host is omitted, vps is resolved to its node automatically.',
      parameters: objectSchema({
        host: { type: 'string', description: 'Host technical name; optional when vps is provided.' },
        vps: { type: 'string', description: 'Libvirt guest id (for example kvm234681); selects libvirt CPU, memory, disk, and read/write metrics.' },
        periods: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Day windows to compare, for example [7, 30, 90]. Defaults to 7, 30, and 90.',
        },
        source: { type: 'string', enum: ['auto', 'history', 'trend'], description: 'History source. auto prefers trends, then raw history.' },
      }, []),
      output: TEXT_OUTPUT,
      timeoutMs: 120_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        const result = await compareCapacity(client, {
          host: args.host,
          vps: args.vps,
          periods: args.periods,
          source: args.source,
          signal: exec.signal,
        })
        return renderCapacity(result)
      },
    },
    {
      name: 'zabbix_metrics',
      description: 'Discover every available metric on a server or KVM/VPS, grouped by CPU, memory, disk I/O, network traffic, filesystem, temperature, database, and other categories. Returns exact item ids and keys for zabbix_metric_history; use filters to avoid a large catalog.',
      parameters: objectSchema({
        host: { type: 'string', description: 'Host technical name; optional when vps is supplied.' },
        vps: { type: 'string', description: 'Libvirt guest id; selects only that guest’s metrics and resolves its KVM node.' },
        query: { type: 'string', description: 'Case-insensitive substring of item key or name.' },
        category: { type: 'string', enum: ['cpu', 'memory', 'disk-io', 'network', 'filesystem', 'kvm', 'temperature', 'power', 'database', 'other'], description: 'Metric family to list.' },
        limit: { type: 'integer', description: 'Maximum examples per category, 1-500. Default 100.' },
        include_unsupported: { type: 'boolean', description: 'Include unsupported items with their state. Default false.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 120_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        return renderMetricCatalog(await catalogMetrics(client, {
          ...args, includeUnsupported: args.include_unsupported, signal: exec.signal,
        }))
      },
    },
    {
      name: 'zabbix_metric_history',
      description: 'Read history or trends for any Zabbix metric by exact item id or key, including libvirt/KVM CPU, memory, disk read/write, network RX/TX, temperature, and custom metrics. Supports host/VPS checks, a 1-hour-to-1-year window, and auto/history/trend selection.',
      parameters: objectSchema({
        item_id: { type: 'string', description: 'Exact Zabbix item id; preferred when known.' },
        item_key: { type: 'string', description: 'Exact item key, including parameters, for example libvirt.qemu.agent.disk.read[kvm234681].' },
        host: { type: 'string', description: 'Restrict an item id/key to this host.' },
        vps: { type: 'string', description: 'Require the item parameter to match this libvirt guest id.' },
        window_hours: { type: 'integer', description: 'Lookback window, 1-8760 hours. Default 24.' },
        limit: { type: 'integer', description: 'Raw rows to read, 1-50000. Default 5000; truncation is reported.' },
        source: { type: 'string', enum: ['auto', 'history', 'trend'], description: 'auto tries trends then history for numeric metrics; default auto.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 120_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { client } = clientFor(options.runtime)
        return renderMetricHistory(await readMetricHistory(client, { ...args, signal: exec.signal }))
      },
    },
    {
      name: 'zabbix_analyze',
      description: 'Run a scored Zabbix monitoring audit over the whole instance, a host group, or one host. Returns category scores, evidence-backed findings, and a prioritized P0-P3 action plan. Use detail "full" only when a single response must contain every finding.',
      parameters: objectSchema({
        scope: { type: 'string', enum: ['instance', 'group', 'host'], description: 'Audit scope. Default instance.' },
        target: { type: 'string', description: 'Host group or host name; required for group and host scope.' },
        window_days: { type: 'integer', description: 'Event and trend window in days, 1-90. Default 7.' },
        severity_min: { type: 'integer', enum: [0, 1, 2, 3, 4, 5], description: 'Minimum problem severity considered for incident findings. Default 2.' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'summary returns the top findings; full returns every finding and host row.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 180_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { config, client } = clientFor(options.runtime)
        const report = await analyze(client, args, config, exec.signal)
        return renderAnalysis(report, { detail: args.detail === 'full' ? 'full' : 'summary' })
      },
    },
    {
      name: 'zabbix_report',
      description: 'Run the full Zabbix audit and write the complete Markdown report to a file inside the session working directory. Returns the path and the executive summary. Use this when the user wants a durable report instead of a chat answer.',
      parameters: objectSchema({
        scope: { type: 'string', enum: ['instance', 'group', 'host'], description: 'Audit scope. Default instance.' },
        target: { type: 'string', description: 'Host group or host name; required for group and host scope.' },
        window_days: { type: 'integer', description: 'Event and trend window in days, 1-90. Default 7.' },
        path: { type: 'string', description: 'Relative .md path inside the working directory. Omit for a timestamped name.' },
        overwrite: { type: 'boolean', description: 'Replace an existing report file. Default false.' },
      }),
      output: TEXT_OUTPUT,
      timeoutMs: 180_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const { config, client } = clientFor(options.runtime)
        const report = await analyze(client, args, config, exec.signal)
        const cwd = getCwd(exec)
        const rendered = renderAnalysis(report, { detail: 'full' })
        const written = await writeReportFile(cwd, args.path, rendered, args.overwrite === true)
        const summary = [
          `Report written to ${written.path} (${written.bytes} bytes).`,
          '',
          `Score: ${report.score.total}/100 (${report.score.grade}) for ${report.meta.scopeLabel}.`,
          `Findings: ${report.findings.length} · recommendations: ${report.recommendations.length}.`,
          report.recommendations.slice(0, 3).map((recommendation, index) => `${index + 1}. ${recommendation.priority} — ${recommendation.title}`).join('\n'),
        ].filter(Boolean).join('\n')
        return summary
      },
    },
    {
      name: 'zabbix_api',
      description: 'Call a read-only Zabbix API method and return bounded JSON. Only *.get methods and apiinfo.version are allowed; mutating methods are rejected. Use it for object models that the purpose-built tools do not cover.',
      parameters: objectSchema({
        method: { type: 'string', description: 'Read-only API method, for example host.get or trigger.get.' },
        params: { type: 'object', additionalProperties: true, description: 'JSON object of method parameters. Default {}.' },
        max_chars: { type: 'integer', description: 'Maximum characters of formatted JSON, 1000-50000. Default 20000.' },
      }, ['method']),
      output: TEXT_OUTPUT,
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const method = String(args.method)
        if (!(method === 'apiinfo.version' || EXTRA_READ_METHODS.has(method) || (READ_ONLY_METHOD_PATTERN.test(method) && method.endsWith('.get')))) {
          throw new Error(`Method ${method} is not allowed. Only read-only *.get methods and apiinfo.version are available.`)
        }
        const { client } = clientFor(options.runtime)
        const started = Date.now()
        const result = await client.call(method, args.params ?? {}, { signal: exec.signal })
        return renderApiResult({
          method,
          result,
          elapsedMs: Date.now() - started,
          itemCount: Array.isArray(result) ? result.length : undefined,
          maxChars: clamp(Number(args.max_chars ?? 20_000), 1_000, 50_000),
        })
      },
    },
  ]
}
