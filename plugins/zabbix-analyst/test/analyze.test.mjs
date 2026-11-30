import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { analyze, capacityByHost, computeScore, freshnessByHost } from '../lib/analyze.js'
import { ZabbixClient } from '../lib/client.js'
import { resolveConfig } from '../lib/config.js'
import { startMockZabbix } from './fixtures/mock-server.mjs'

let mock
let client
before(async () => {
  mock = await startMockZabbix({ token: 'test-token' })
  const config = resolveConfig({ url: mock.url, token: 'test-token', timeoutMs: 10_000 }, { env: {}, cwd: '/tmp', home: '/tmp' })
  client = new ZabbixClient(config)
})
after(async () => {
  await mock.close()
})

function config() {
  return resolveConfig({ url: mock.url, token: 'test-token', timeoutMs: 10_000 }, { env: {}, cwd: '/tmp', home: '/tmp' })
}

test('whole-instance audit finds the seeded estate problems', async () => {
  const report = await analyze(client, { scope: 'instance', windowDays: 7 }, config())
  const ids = new Set(report.findings.map(finding => finding.id))
  for (const expected of [
    'availability.agent_unavailable',
    'availability.proxy_stale',
    'availability.queue_backlog',
    'incidents.disaster',
    'incidents.high',
    'incidents.unacknowledged',
    'coverage.unmonitored',
    'coverage.no_templates',
    'coverage.unsupported_items',
    'coverage.stale_data',
    'capacity.disk_critical',
    'capacity.disk_warning',
    'capacity.disk_forecast',
    'capacity.memory_high',
    'alerting.failed_delivery',
    'alerting.noisy_triggers',
    'alerting.trigger_errors',
  ]) {
    assert.ok(ids.has(expected), `missing finding ${expected}; got ${[...ids].join(', ')}`)
  }
  assert.ok(report.score.total >= 0 && report.score.total <= 100)
  assert.ok(report.recommendations.length > 0)
  assert.equal(report.recommendations[0].priority, 'P0')
  assert.equal(report.summary.hosts, 8)
  assert.equal(report.summary.unmonitoredHosts, 1)
  assert.equal(report.summary.bySeverity[5], 1)
  assert.equal(report.meta.zabbixVersion, '7.0.3')
})

test('host scope limits every collector to one host', async () => {
  const report = await analyze(client, { scope: 'host', target: 'db-01', windowDays: 7 }, config())
  assert.equal(report.summary.hosts, 1)
  assert.ok(report.hosts.every(host => host.host === 'db-01'))
  const ids = new Set(report.findings.map(finding => finding.id))
  assert.ok(ids.has('capacity.memory_high'))
  assert.ok(ids.has('capacity.disk_warning'))
  assert.ok(!ids.has('availability.agent_unavailable'))
})

test('group scope accepts an exact host group name', async () => {
  const report = await analyze(client, { scope: 'group', target: 'Databases', windowDays: 7 }, config())
  assert.equal(report.summary.hosts, 2)
  const ids = new Set(report.findings.map(finding => finding.id))
  assert.ok(ids.has('coverage.unmonitored'))
  assert.ok(ids.has('capacity.memory_high'))
})

test('unknown scope targets fail loudly instead of silently auditing everything', async () => {
  await assert.rejects(() => analyze(client, { scope: 'host', target: 'does-not-exist' }, config()), /host not found/iu)
  await assert.rejects(() => analyze(client, { scope: 'group', target: 'missing-group' }, config()), /host group not found/iu)
})

test('score model rewards a clean finding list', () => {
  const clean = computeScore([])
  assert.equal(clean.total, 100)
  assert.equal(clean.grade, 'A')
  const degraded = computeScore([
    { category: 'incidents', scoreImpact: 40 },
    { category: 'coverage', scoreImpact: 30 },
  ])
  assert.ok(degraded.total < clean.total)
  assert.equal(degraded.categories.incidents.score, 60)
  assert.equal(degraded.categories.coverage.score, 70)
})

test('capacity and freshness helpers classify item keys', () => {
  const now = 1_000_000
  const items = [
    { itemid: '1', hostid: 'h1', key_: 'system.cpu.util', lastvalue: '42', lastclock: String(now) },
    { itemid: '2', hostid: 'h1', key_: 'system.cpu.util[,idle]', lastvalue: '90', lastclock: String(now) },
    { itemid: '3', hostid: 'h1', key_: 'vfs.fs.size[/,pused]', lastvalue: '91.5', lastclock: String(now) },
    { itemid: '4', hostid: 'h1', key_: 'vm.memory.size[pused]', lastvalue: '88', lastclock: String(now) },
  ]
  const capacity = capacityByHost(items).get('h1')
  assert.equal(capacity.cpu.value, 42)
  assert.equal(capacity.memory.value, 88)
  assert.equal(capacity.disks[0].value, 91.5)

  const freshness = freshnessByHost([
    { hostid: 'h1', lastclock: String(now - 7_200), delay: '60s', state: '0' },
    { hostid: 'h1', lastclock: '0', delay: '60s', state: '1' },
  ], now).get('h1')
  assert.equal(freshness.stale, 1)
  assert.equal(freshness.never, 1)
  assert.equal(freshness.unsupported, 1)
  assert.equal(freshness.silent, true)
})
