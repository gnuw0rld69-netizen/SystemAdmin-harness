import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { createTools } from '../lib/tools.js'
import { startMockZabbix } from './fixtures/mock-server.mjs'

let mock
let cwd
let tools
before(async () => {
  mock = await startMockZabbix({ token: 'test-token' })
  cwd = await mkdtemp(join(tmpdir(), 'zbx-tools-'))
  tools = createTools({
    rowConfig: { url: mock.url, token: 'test-token', timeoutMs: 10_000 },
    runtime: { env: {}, cwd, home: cwd },
    getCwd: () => cwd,
  })
})
after(async () => {
  await mock.close()
  await rm(cwd, { recursive: true, force: true })
})

function tool(name) {
  return tools.find(candidate => candidate.name === name)
}

async function run(name, args = {}) {
  return tool(name).execute(args, { signal: AbortSignal.timeout(60_000) })
}

test('registers the documented tool set with valid schemas', () => {
  assert.deepEqual(tools.map(candidate => candidate.name).sort(), [
    'zabbix_analyze',
    'zabbix_api',
    'zabbix_capacity',
    'zabbix_history',
    'zabbix_host',
    'zabbix_metric_history',
    'zabbix_metrics',
    'zabbix_overview',
    'zabbix_problems',
    'zabbix_report',
  ])
  for (const candidate of tools) {
    assert.equal(candidate.parameters.type, 'object')
    assert.equal(candidate.output.schema.type, 'string')
  }
})

test('overview returns the version and host counts', async () => {
  const text = await run('zabbix_overview')
  assert.match(text, /Zabbix overview/u)
  assert.match(text, /7\.0\.3/u)
  assert.match(text, /8 total/u)
  assert.match(text, /Website is down/u)
})

test('problems filter by severity and host', async () => {
  const text = await run('zabbix_problems', { severity_min: 4, limit: 10 })
  assert.match(text, /Website is down/u)
  assert.match(text, /PostgreSQL replication lag/u)
  assert.doesNotMatch(text, /Cache hit ratio is low/u)
})

test('host detail includes capacity and coverage', async () => {
  const text = await run('zabbix_host', { host: 'db-01' })
  assert.match(text, /db-01/u)
  assert.match(text, /92/u)
  assert.match(text, /\/var/u)
  assert.match(text, /PostgreSQL replication lag/u)
})

test('capacity compares CPU, RAM, and disk windows', async () => {
  const text = await run('zabbix_capacity', { host: 'web-01', periods: [7, 30, 90] })
  assert.match(text, /Capacity comparison: web-01/u)
  assert.match(text, /90d avg/u)
  assert.match(text, /Disk \//u)
})

test('history returns statistics for a matching item', async () => {
  const text = await run('zabbix_history', { host: 'db-01', item: 'vfs.fs.size[/var', window_hours: 48 })
  assert.match(text, /FS \[\/var\] used/u)
  assert.match(text, /Samples/u)
  assert.match(text, /Trend/u)
})

test('analyze renders a scored report with recommendations', async () => {
  const text = await run('zabbix_analyze', { scope: 'instance', window_days: 7 })
  assert.match(text, /Zabbix health assessment/u)
  assert.match(text, /Action plan/u)
  assert.match(text, /P0/u)
})

test('report writes inside the workspace and refuses traversal or overwrite', async () => {
  const text = await run('zabbix_report', { scope: 'instance', path: 'reports/audit.md' })
  assert.match(text, /Report written to/u)
  const content = await readFile(join(cwd, 'reports', 'audit.md'), 'utf8')
  assert.match(content, /Zabbix health assessment/u)
  assert.match(content, /Host inventory/u)

  await assert.rejects(() => run('zabbix_report', { path: 'reports/audit.md' }), /already exists/u)
  await assert.rejects(() => run('zabbix_report', { path: '../escape.md' }), /working directory/u)
  await assert.rejects(() => run('zabbix_report', { path: 'notes.txt' }), /\.md/u)
})

test('generic API tool rejects mutating methods before any request', async () => {
  await assert.rejects(() => run('zabbix_api', { method: 'host.create', params: {} }), /not allowed/u)
  await assert.rejects(() => run('zabbix_api', { method: 'problem.acknowledge' }), /not allowed/u)
  const text = await run('zabbix_api', { method: 'host.get', params: { output: ['hostid'], limit: 1 } })
  assert.match(text, /host\.get/u)
  assert.match(text, /"hostid"/u)
})
