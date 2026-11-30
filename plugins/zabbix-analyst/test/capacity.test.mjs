import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { compareCapacity, renderCapacity } from '../lib/capacity.js'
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

test('compares CPU, RAM, and disk over the default 7/30/90-day windows', async () => {
  const result = await compareCapacity(client, { host: 'web-01' })
  assert.deepEqual(result.periods, [7, 30, 90])
  assert.equal(result.metrics.cpu.label, 'CPU')
  assert.equal(result.metrics.memory.label, 'RAM')
  assert.match(result.metrics.disk.label, /^Disk \/$/u)
  for (const metric of ['cpu', 'memory', 'disk']) {
    assert.equal(result.metrics[metric].periods['7'].samples > 0, true)
    assert.equal(result.metrics[metric].periods['30'].samples > 0, true)
    assert.equal(result.metrics[metric].periods['90'].samples > 0, true)
    assert.equal(result.metrics[metric].periods['90'].source, 'trend')
  }
  assert.ok(result.metrics.disk.periods['90'].daysToFull > 0)
  assert.ok(result.notes.some(note => note.includes('Disk /')))
})

test('respects a custom period list and renders a comparison table', async () => {
  const result = await compareCapacity(client, { host: 'web-01', periods: [7, 30] })
  assert.deepEqual(result.periods, [7, 30])
  const text = renderCapacity(result)
  assert.match(text, /Capacity comparison: web-01/u)
  assert.match(text, /7d avg/u)
  assert.match(text, /30d avg/u)
  assert.doesNotMatch(text, /90d avg/u)
})

test('reports missing metrics instead of inventing values', async () => {
  const result = await compareCapacity(client, { host: 'db-02' })
  assert.equal(result.metrics.cpu, null)
  assert.equal(result.metrics.memory, null)
  assert.equal(result.metrics.disk, null)
  const text = renderCapacity(result)
  assert.match(text, /No CPU, RAM, or disk series/u)
})
