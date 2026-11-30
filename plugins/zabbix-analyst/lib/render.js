/**
 * Markdown renderers for every model-facing Zabbix tool.
 *
 * Outputs stay compact by default: the model gets the decisive numbers, the
 * strongest findings, and the next actions, while the full report is written
 * to a file by `zabbix_report`.
 */

import { SEVERITY_NAMES } from './constants.js'
import {
  age,
  cell,
  clamp,
  duration,
  num,
  pct,
  table,
  timestamp,
  truncate,
} from './util.js'

/** Visual badge for a finding severity. */
const SEVERITY_BADGE = {
  critical: 'CRITICAL',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
  info: 'INFO',
}

/**
 * Render an ASCII sparkline.
 * @param values - numeric series in chronological order.
 * @param width - maximum number of points.
 * @returns the sparkline, or an empty string.
 */
export function sparkline(values, width = 60) {
  const series = values.filter(value => Number.isFinite(value))
  if (series.length === 0) return ''
  const sampled = series.length <= width
    ? series
    : Array.from({ length: width }, (_, index) => series[Math.round(index * (series.length - 1) / (width - 1))])
  const min = Math.min(...sampled)
  const max = Math.max(...sampled)
  const glyphs = '▁▂▃▄▅▆▇█'
  if (max === min) return glyphs[3].repeat(sampled.length)
  return sampled.map(value => glyphs[clamp(Math.round((value - min) / (max - min) * (glyphs.length - 1)), 0, glyphs.length - 1)]).join('')
}

/**
 * Render the category score table.
 * @param score - score model.
 * @returns Markdown.
 */
function renderScoreTable(score) {
  const rows = Object.values(score.categories).map(category => [
    category.label,
    `${Math.round(category.score)}/100`,
    `${Math.round(category.weight * 100)}%`,
    category.deductions === 0 ? 'no deductions' : `-${Math.round(category.deductions)}`,
  ])
  return table(['Category', 'Score', 'Weight', 'Deduction'], rows)
}

/**
 * Render the key metric table.
 * @param summary - summary counters.
 * @returns Markdown.
 */
function renderSummaryTable(summary) {
  const rows = [
    ['Hosts', `${summary.hosts} total · ${summary.monitoredHosts} monitored · ${summary.unmonitoredHosts} unmonitored`],
    ['Agents', `${summary.agentAvailable} available · ${summary.agentUnavailable} unavailable · ${summary.agentUnknown} unknown`],
    ['Open problems', `${summary.openProblems} total · ${summary.unacknowledged} unacknowledged warning+`],
    ['Problems by severity', `${summary.bySeverity[5]} disaster · ${summary.bySeverity[4]} high · ${summary.bySeverity[3]} average · ${summary.bySeverity[2]} warning · ${summary.bySeverity[1]} info`],
    ['Coverage', `${summary.items} items · ${summary.unsupportedItems}${summary.unsupportedCapped ? '+' : ''} unsupported · ${summary.staleItems} stale`],
    ['Alerting', `${summary.failedAlerts}${summary.failedAlertsCapped ? '+' : ''} failed alerts · ${summary.noisyTriggers} noisy triggers · ${summary.queuedItems} queued items`],
    ['Maintenance', `${summary.maintenanceHosts} host(s) in maintenance · ${summary.staleProxies} stale proxy(ies)`],
  ]
  return table(['Area', 'Value'], rows)
}

/**
 * Render one finding.
 * @param finding - finding model.
 * @param index - display index.
 * @returns Markdown.
 */
function renderFinding(finding, index) {
  const lines = [
    `### ${index + 1}. ${SEVERITY_BADGE[finding.severity]} — ${finding.title}`,
    '',
    finding.detail,
  ]
  if (finding.evidence.length > 0) {
    lines.push('', 'Evidence:')
    for (const item of finding.evidence) lines.push(`- ${item}`)
  }
  if (finding.action !== undefined) {
    lines.push('', `Action: **${finding.action.title}**`)
    if (finding.action.verification !== '') lines.push(`Verification: ${finding.action.verification}`)
  }
  return lines.join('\n')
}

/**
 * Render one recommendation.
 * @param recommendation - recommendation model.
 * @param index - display index.
 * @param detailed - whether to include steps.
 * @returns Markdown.
 */
function renderRecommendation(recommendation, index, detailed) {
  const lines = [`${index + 1}. **${recommendation.priority} — ${recommendation.title}**`]
  if (detailed) {
    lines.push(`   Why: ${recommendation.why}`)
    for (const step of recommendation.steps) lines.push(`   - [ ] ${step}`)
    if (recommendation.verification !== '') lines.push(`   - Verify: ${recommendation.verification}`)
  } else {
    lines.push(`   ${recommendation.why}`)
  }
  return lines.join('\n')
}

/**
 * Render the assessment as Markdown.
 * @param report - result of `analyze`.
 * @param options - detail level and row caps.
 * @returns Markdown report.
 */
export function renderAnalysis(report, options = {}) {
  const detail = options.detail === 'full' || report.meta?.detail === 'full'
  const maxFindings = options.maxFindings ?? (detail ? report.findings.length : 6)
  const maxRecommendations = options.maxRecommendations ?? (detail ? report.recommendations.length : 6)
  const meta = report.meta ?? {}
  const score = report.score
  const summary = report.summary
  const lines = [
    `# Zabbix health assessment: ${score.total}/100 (${score.grade})`,
    '',
    `**Scope:** ${meta.scopeLabel ?? meta.scope ?? 'instance'} · **Zabbix:** ${meta.zabbixVersion ?? 'unknown'} · **Window:** ${meta.windowDays ?? 7} day(s) · **Generated:** ${timestamp(report.generatedAt)}`,
    '',
    renderScoreTable(score),
    '',
    '## Key numbers',
    '',
    renderSummaryTable(summary),
    '',
  ]
  const findings = report.findings.slice(0, maxFindings)
  lines.push('## Findings', '')
  if (findings.length === 0) {
    lines.push('No rule-based findings were produced for this scope. Verify that the scope contains monitored hosts and that the API user can read problems, items, and triggers.')
  } else {
    findings.forEach((finding, index) => {
      lines.push(renderFinding(finding, index), '')
    })
    if (report.findings.length > findings.length) {
      lines.push(`_${report.findings.length - findings.length} more finding(s) are included in the full report file._`, '')
    }
  }
  lines.push('## Action plan', '')
  if (report.recommendations.length === 0) {
    lines.push('No action is required by the current thresholds.')
  } else {
    report.recommendations.slice(0, maxRecommendations).forEach((recommendation, index) => {
      lines.push(renderRecommendation(recommendation, index, detail), '')
    })
    if (report.recommendations.length > maxRecommendations) {
      lines.push(`_${report.recommendations.length - maxRecommendations} more recommendation(s) are included in the full report file._`, '')
    }
  }
  if (detail) {
    lines.push('## Host inventory', '')
    const hostRows = report.hosts.slice(0, 100).map(host => [
      host.host,
      host.status,
      host.maintenance ? 'yes' : 'no',
      host.problems,
      SEVERITY_NAMES[host.maxSeverity] ?? 'none',
      host.cpu === null ? 'n/a' : pct(host.cpu, 0),
      host.memory === null ? 'n/a' : pct(host.memory, 0),
      host.disks.length === 0 ? 'n/a' : `${host.disks[0].mount} ${pct(host.disks[0].value, 0)}`,
      host.staleItems,
      host.unsupportedItems,
    ])
    lines.push(table(['Host', 'Status', 'Maint.', 'Probs', 'Max sev', 'CPU', 'Mem', 'Top disk', 'Stale', 'Unsupp.'], hostRows))
    if (report.hosts.length > 100) lines.push('', `_Host table truncated to 100 of ${report.hosts.length} rows._`)
    lines.push('')
  }
  lines.push('## Scope and limits', '')
  lines.push(`- Analyzed ${meta.apiCalls ?? 0} API call(s) in ${meta.durationMs ?? 0} ms; ${summary.events} problem events and ${summary.items} items were inspected.`)
  lines.push(`- Times are local to the Harness host; Zabbix stores them in UTC.`)
  if (meta.truncated?.length > 0) lines.push(`- Truncation: ${meta.truncated.join('; ')}.`)
  if (meta.warnings?.length > 0) {
    lines.push(`- Partial data: ${meta.warnings.length} collector(s) failed; the score covers the sections that succeeded.`)
    for (const warning of meta.warnings.slice(0, 6)) lines.push(`  - ${warning}`)
    if (meta.warnings.length > 6) lines.push(`  - … ${meta.warnings.length - 6} more`)
  }
  if (!detail) lines.push('- This is the summary view. Use `zabbix_report` to write the complete report with all findings and steps.')
  return lines.join('\n')
}

/**
 * Render the overview payload.
 * @param overview - data collected by the overview tool.
 * @returns Markdown.
 */
export function renderOverview(overview) {
  const lines = [
    `# Zabbix overview${overview.group === undefined ? '' : ` — ${overview.group}`}`,
    '',
    `**Zabbix:** ${overview.version} · **Endpoint:** ${overview.baseUrl} · **Generated:** ${timestamp(overview.generatedAt)}`,
    '',
  ]
  lines.push(table(['Metric', 'Value'], [
    ['Hosts', `${overview.hosts.total} total · ${overview.hosts.monitored} monitored · ${overview.hosts.unmonitored} unmonitored`],
    ['Agent interfaces', `${overview.agents.available} available · ${overview.agents.unavailable} unavailable · ${overview.agents.unknown} unknown`],
    ['Open problems', `${overview.problems.total}${overview.problems.capped ? '+' : ''} · ${overview.problems.unacknowledged} unacknowledged`],
    ['Severity mix', `${overview.problems.bySeverity[5]} disaster · ${overview.problems.bySeverity[4]} high · ${overview.problems.bySeverity[3]} average · ${overview.problems.bySeverity[2]} warning · ${overview.problems.bySeverity[1]} info`],
    ['Affected hosts', String(overview.problems.affectedHosts)],
    ['Maintenance', `${overview.maintenance.hosts} host(s) in ${overview.maintenance.windows} active window(s)`],
    ['Proxies', `${overview.proxies.total} total · ${overview.proxies.stale} stale`],
    ['Queue', `${overview.queue.count} delayed item(s)`],
  ]))
  if (overview.warnings?.length > 0) {
    lines.push('', `Partial data: ${overview.warnings.join('; ')}`)
  }
  if (overview.groups.length > 0) {
    lines.push('', '## Groups with the most open problems', '')
    lines.push(table(['Group', 'Hosts', 'Problem hosts'], overview.groups.slice(0, 8).map(group => [group.name, group.hosts, group.problems])))
  }
  if (overview.problems.top.length > 0) {
    lines.push('', '## Highest-severity open problems', '')
    lines.push(renderProblemTable(overview.problems.top, overview.generatedAt, 8))
  }
  if (overview.proxies.stale > 0) lines.push('', `Stale proxies: ${overview.proxies.names.join(', ')}`)
  lines.push('', `Use \`zabbix_analyze\` for a scored assessment, or \`zabbix_host\` for one host.`)
  return lines.join('\n')
}

/**
 * Render a problem table.
 * @param problems - problem rows enriched with `hosts` and `triggerName`.
 * @param now - current Unix seconds.
 * @param limit - maximum rows.
 * @returns Markdown table.
 */
export function renderProblemTable(problems, now, limit = 20) {
  const rows = problems.slice(0, limit).map(problem => [
    SEVERITY_NAMES[clamp(Number(problem.severity) || 0, 0, 5)],
    age(problem.clock, now),
    (problem.hosts ?? []).map(host => host.host).join(', ') || 'n/a',
    truncate(problem.name, 90),
    String(problem.acknowledged) === '1' ? 'yes' : 'no',
    truncate(problem.tags ?? '', 40),
  ])
  return table(['Severity', 'Age', 'Hosts', 'Problem', 'Ack', 'Tags'], rows)
}

/**
 * Render the problems result.
 * @param result - problems tool payload.
 * @returns Markdown.
 */
export function renderProblems(result) {
  const lines = [
    `# Open problems${result.hostFilter === undefined ? '' : ` on ${result.hostFilter}`}`,
    '',
    `${result.total} problem(s) matched; showing ${Math.min(result.rows.length, result.limit)}. Generated ${timestamp(result.generatedAt)}.`,
    '',
  ]
  if (result.rows.length === 0) {
    lines.push('No open problems matched the filters.')
  } else {
    lines.push(renderProblemTable(result.rows, result.generatedAt, result.limit))
    lines.push('', 'Acknowledged problems still count as open until the trigger recovers. Use `zabbix_analyze` to see whether the pattern indicates a coverage or alerting problem.')
  }
  return lines.join('\n')
}

/**
 * Render host detail.
 * @param result - host tool payload.
 * @returns Markdown.
 */
export function renderHost(result) {
  const host = result.host
  const lines = [
    `# ${host.host}${host.name !== host.host ? ` — ${host.name}` : ''}`,
    '',
    `**Status:** ${host.status} · **Availability:** ${host.interfaces.map(iface => `${iface.type} ${iface.available}`).join(', ') || 'no interfaces'}${host.maintenance ? ' · **Maintenance:** yes' : ''}`,
    `**Groups:** ${host.groups.join(', ') || 'none'} · **Templates:** ${host.templates.join(', ') || 'none'}`,
    '',
  ]
  lines.push(table(['Metric', 'Value'], [
    ['Open problems', String(result.problems.length)],
    ['Items', `${result.coverage.items} total · ${result.coverage.unsupported} unsupported · ${result.coverage.stale} stale`],
    ['Last item update', result.coverage.lastUpdate === 0 ? 'never' : `${age(result.coverage.lastUpdate, result.generatedAt)} ago`],
    ['CPU', result.capacity.cpu === null ? 'n/a' : pct(result.capacity.cpu, 1)],
    ['Memory', result.capacity.memory === null ? 'n/a' : pct(result.capacity.memory, 1)],
    ['Swap', result.capacity.swap === null ? 'n/a' : pct(result.capacity.swap, 1)],
    ['Load per CPU', result.capacity.load === null ? 'n/a' : num(result.capacity.load, 2)],
    ['Uptime', result.capacity.uptime === null ? 'n/a' : duration(result.capacity.uptime)],
  ]))
  if (result.capacity.disks.length > 0) {
    lines.push('', '## Filesystems', '')
    lines.push(table(['Mount', 'Used'], result.capacity.disks.map(disk => [disk.mount, pct(disk.value, 1)])))
  }
  if (result.problems.length > 0) {
    lines.push('', '## Open problems', '')
    lines.push(renderProblemTable(result.problems, result.generatedAt, 15))
  }
  if (result.unsupported.length > 0) {
    lines.push('', '## Unsupported items', '')
    lines.push(table(['Item', 'Error'], result.unsupported.slice(0, 10).map(item => [truncate(item.name, 50), truncate(item.error, 80)])))
  }
  if (result.historySummary.length > 0) {
    lines.push('', '## Key metrics', '')
    lines.push(table(['Item', 'Last', 'Min', 'Max', 'Avg', 'Points'], result.historySummary.map(row => [
      truncate(row.name, 45),
      num(row.last, 2),
      num(row.min, 2),
      num(row.max, 2),
      num(row.avg, 2),
      row.points,
    ])))
  }
  return lines.join('\n')
}

/**
 * Render item history statistics.
 * @param result - history tool payload.
 * @returns Markdown.
 */
export function renderHistory(result) {
  const lines = [
    `# ${result.item.name} on ${result.host.host}`,
    '',
    `**Key:** \`${result.item.key}\` · **Units:** ${result.item.units || 'none'} · **Window:** ${result.windowHours} h · **Source:** ${result.source}`,
    '',
  ]
  if (result.numeric === false) {
    lines.push(table(['Time', 'Value'], result.series.slice(-20).map(point => [timestamp(point.clock), String(point.value)])))
    if (result.alternatives.length > 0) {
      lines.push('', `Other matching items: ${result.alternatives.slice(0, 5).map(item => `\`${item.key}\``).join(', ')}`)
    }
    return lines.join('\n')
  }
  lines.push(
    table(['Statistic', 'Value'], [
      ['Last', num(result.stats.last, 2)],
      ['Min', num(result.stats.min, 2)],
      ['Max', num(result.stats.max, 2)],
      ['Average', num(result.stats.avg, 2)],
      ['P95', num(result.stats.p95, 2)],
      ['Samples', String(result.stats.count)],
    ]))
  if (result.series.length > 1) {
    lines.push('', `Trend: \`${sparkline(result.series.map(point => point.value))}\``)
    lines.push('', '| Time | Value |', '| --- | --- |')
    for (const point of result.series.slice(-10)) lines.push(`| ${timestamp(point.clock)} | ${num(point.value, 2)} |`)
  }
  if (result.alternatives.length > 0) {
    lines.push('', `Other matching items: ${result.alternatives.slice(0, 5).map(item => `\`${item.key}\``).join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Render a generic API result with bounded size.
 * @param result - API tool payload.
 * @returns Markdown.
 */
export function renderApiResult(result) {
  const body = JSON.stringify(result.result, null, 2)
  const max = result.maxChars ?? 20_000
  const text = body.length <= max ? body : `${body.slice(0, max)}\n… truncated ${body.length - max} characters`
  return [
    `# ${result.method}`,
    '',
    `${result.elapsedMs} ms · ${result.itemCount === undefined ? '' : `${result.itemCount} row(s) · `}read-only call`,
    '',
    '```json',
    text,
    '```',
  ].join('\n')
}
