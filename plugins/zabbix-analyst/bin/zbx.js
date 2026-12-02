#!/usr/bin/env node
/**
 * Standalone read-only Zabbix audit CLI.
 *
 * Usage:
 *   node bin/zbx.js overview [--group NAME]
 *   node bin/zbx.js problems [--host NAME] [--group NAME] [--severity 2] [--limit 20]
 *   node bin/zbx.js host NAME [--window 24]
 *   node bin/zbx.js history HOST ITEM [--window 24]
 *   node bin/zbx.js analyze [--scope instance|group|host] [--target NAME] [--days 7]
 *   node bin/zbx.js report [--scope ...] [--path report.md]
 *   node bin/zbx.js api METHOD [JSON]
 *   node bin/zbx.js check
 *
 * Credentials come from ZABBIX_URL and ZABBIX_TOKEN, or from ~/.dsh/zabbix.env.
 */

import { createTools } from '../lib/tools.js'
import { createClient } from '../lib/tools.js'
import { describeConfig } from '../lib/config.js'
import { errorMessage } from '../lib/util.js'

const HELP = `Zabbix analyst (read-only)

Commands:
  overview [--group NAME]
  problems [--host NAME] [--group NAME] [--severity 0-5] [--unacked] [--age-days N] [--limit N]
  host NAME [--window HOURS]
  history HOST ITEM [--window HOURS] [--limit N]
  capacity [HOST] [--vps GUEST] [--periods 7,30,90]
  metrics [HOST] [--vps GUEST] [--category NAME] [--query TEXT]
  metric-history ITEM_ID [--window HOURS] [--source auto|history|trend]
  analyze [--scope instance|group|host] [--target NAME] [--days N] [--detail summary|full]
  report  [--scope instance|group|host] [--target NAME] [--days N] [--path FILE] [--overwrite]
  api METHOD [JSON_PARAMS]
  check

Configuration:
  ZABBIX_URL, ZABBIX_TOKEN (or ZABBIX_USER/ZABBIX_PASSWORD)
  Files: ~/.dsh/zabbix.env, ~/.dsh/.env, $DSH_HOME/zabbix.env, ./.env

Examples:
  node bin/zbx.js check
  node bin/zbx.js analyze --scope group --target "Linux servers" --days 7
  node bin/zbx.js report --path reports/zabbix.md --overwrite
`

/**
 * Parse `--key=value`, `--key value`, and boolean flags.
 * @param argv - arguments after the command.
 * @returns positional arguments and flags.
 */
function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const [rawKey, inline] = token.slice(2).split('=', 2)
    const key = rawKey.replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())
    if (inline !== undefined) {
      flags[key] = inline
      continue
    }
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      index += 1
    } else {
      flags[key] = 'true'
    }
  }
  return { positional, flags }
}

/**
 * Convert a flag to an integer.
 * @param value - raw flag value.
 * @param fallback - fallback when absent.
 * @returns the integer.
 */
function integerFlag(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isSafeInteger(parsed) ? parsed : fallback
}

/**
 * Run a tool and print its text result.
 * @param tools - tool definitions.
 * @param name - tool name.
 * @param args - tool arguments.
 * @returns the tool text.
 */
async function runTool(tools, name, args) {
  const tool = tools.find(candidate => candidate.name === name)
  if (tool === undefined) throw new Error(`Unknown command: ${name}`)
  return tool.execute(args, { signal: AbortSignal.timeout(300_000) })
}

/**
 * CLI entry point.
 * @returns the process exit code.
 */
async function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(HELP)
    return 0
  }
  const command = argv[0]
  const { positional, flags } = parseArgs(argv.slice(1))
  const tools = createTools({ rowConfig: {}, getCwd: () => process.cwd() })

  if (command === 'check') {
    const { config, client } = createClient({})
    const version = await client.version()
    const hosts = await client.hostCount({})
    process.stdout.write([
      'Zabbix connection OK',
      `Endpoint: ${describeConfig(config)}`,
      `Version: ${version}`,
      `Hosts: ${hosts}`,
      `Credential sources: ${config.sources.join(', ')}`,
    ].join('\n') + '\n')
    return 0
  }

  if (command === 'overview') {
    process.stdout.write(await runTool(tools, 'zabbix_overview', {
      ...flags.group === undefined ? {} : { group: flags.group },
    }) + '\n')
    return 0
  }
  if (command === 'problems') {
    process.stdout.write(await runTool(tools, 'zabbix_problems', {
      ...flags.host === undefined ? {} : { host: flags.host },
      ...flags.group === undefined ? {} : { group: flags.group },
      severity_min: integerFlag(flags.severity, 0),
      ...flags.unacked === 'true' ? { unacknowledged_only: true } : {},
      ...flags.ageDays === undefined ? {} : { age_days: integerFlag(flags.ageDays, 0) },
      limit: integerFlag(flags.limit, 20),
      ...flags.sort === undefined ? {} : { sort: flags.sort },
    }) + '\n')
    return 0
  }
  if (command === 'host') {
    if (positional[0] === undefined) throw new Error('host requires a host name')
    process.stdout.write(await runTool(tools, 'zabbix_host', {
      host: positional[0],
      window_hours: integerFlag(flags.window, 24),
    }) + '\n')
    return 0
  }
  if (command === 'history') {
    if (positional[0] === undefined || positional[1] === undefined) throw new Error('history requires HOST and ITEM')
    process.stdout.write(await runTool(tools, 'zabbix_history', {
      host: positional[0],
      item: positional[1],
      window_hours: integerFlag(flags.window, 24),
      limit: integerFlag(flags.limit, 300),
    }) + '\n')
    return 0
  }
  if (command === 'metrics') {
    if (positional[0] === undefined && flags.vps === undefined) throw new Error('metrics requires a host name or --vps GUEST')
    process.stdout.write(await runTool(tools, 'zabbix_metrics', {
      host: positional[0] ?? '',
      ...flags.vps === 'true' || flags.vps === undefined ? {} : { vps: flags.vps },
      ...flags.category === undefined ? {} : { category: flags.category },
      ...flags.query === undefined ? {} : { query: flags.query },
      ...flags.limit === undefined ? {} : { limit: integerFlag(flags.limit, 100) },
      ...flags.includeUnsupported === 'true' ? { include_unsupported: true } : {},
    }) + '\n')
    return 0
  }
  if (command === 'metric-history') {
    if (positional[0] === undefined) throw new Error('metric-history requires an item id')
    process.stdout.write(await runTool(tools, 'zabbix_metric_history', {
      item_id: positional[0],
      window_hours: integerFlag(flags.window, 24),
      limit: integerFlag(flags.limit, 5_000),
      source: flags.source ?? 'auto',
    }) + '\n')
    return 0
  }
  if (command === 'capacity') {
    if (positional[0] === undefined && (flags.vps === undefined || flags.vps === 'true')) {
      throw new Error('capacity requires a host name or --vps GUEST')
    }
    const periods = typeof flags.periods === 'string'
      ? flags.periods.split(',').map(value => Number.parseInt(value.trim(), 10)).filter(Number.isSafeInteger)
      : undefined
    process.stdout.write(await runTool(tools, 'zabbix_capacity', {
      host: positional[0] ?? '',
      ...flags.vps === 'true' || flags.vps === undefined ? {} : { vps: flags.vps },
      ...periods === undefined || periods.length === 0 ? {} : { periods },
    }) + '\n')
    return 0
  }
  if (command === 'analyze') {
    process.stdout.write(await runTool(tools, 'zabbix_analyze', {
      scope: flags.scope ?? 'instance',
      ...flags.target === undefined ? {} : { target: flags.target },
      window_days: integerFlag(flags.days, 7),
      detail: flags.detail === 'full' ? 'full' : 'summary',
    }) + '\n')
    return 0
  }
  if (command === 'report') {
    process.stdout.write(await runTool(tools, 'zabbix_report', {
      scope: flags.scope ?? 'instance',
      ...flags.target === undefined ? {} : { target: flags.target },
      window_days: integerFlag(flags.days, 7),
      ...flags.path === undefined ? {} : { path: flags.path },
      ...flags.overwrite === 'true' ? { overwrite: true } : {},
    }) + '\n')
    return 0
  }
  if (command === 'api') {
    if (positional[0] === undefined) throw new Error('api requires a method name')
    let params = {}
    if (positional[1] !== undefined) {
      try {
        params = JSON.parse(positional[1])
      } catch {
        throw new Error('API params must be valid JSON')
      }
    }
    process.stdout.write(await runTool(tools, 'zabbix_api', {
      method: positional[0],
      params,
      max_chars: integerFlag(flags.maxChars, 20_000),
    }) + '\n')
    return 0
  }
  throw new Error(`Unknown command: ${command}`)
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write(`zbx: ${errorMessage(error)}\n`)
  process.exitCode = 1
})
