import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { compareCapacity, discoverGuest, discoverIo, renderCapacity } from '../lib/capacity.js'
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
  assert.equal(result.io.readIops.label, 'Disk read sda')
  assert.equal(result.io.readIops.periods['90'].samples, 90)
  assert.equal(result.io.writeIops.periods['30'].samples > 0, true)
  assert.ok(result.notes.some(note => note.includes('Disk I/O (sda)')))
})

test('respects a custom period list and renders a comparison table', async () => {
  const result = await compareCapacity(client, { host: 'web-01', periods: [7, 30] })
  assert.deepEqual(result.periods, [7, 30])
  const text = renderCapacity(result)
  assert.match(text, /Capacity comparison: web-01/u)
  assert.match(text, /7d avg/u)
  assert.match(text, /30d avg/u)
  assert.match(text, /Disk I\/O \(sda\)/u)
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

test('discovers per-VPS libvirt read/write and disk usage', () => {
  const items = [
    { key_: 'libvirt.qemu.agent.disk.read[kvm1]', lastvalue: '1048576', value_type: '3', lastclock: '1', itemid: '1' },
    { key_: 'libvirt.qemu.agent.disk.write[kvm1]', lastvalue: '2097152', value_type: '3', lastclock: '1', itemid: '2' },
    { key_: 'libvirt.qemu.agent.disk.read[kvm2]', lastvalue: '10', value_type: '3', lastclock: '1', itemid: '3' },
    { key_: 'libvirt.qemu.agent.disk.write[kvm2]', lastvalue: '20', value_type: '3', lastclock: '1', itemid: '4' },
    { key_: 'libvirt.qemu.agent.disk.pused[kvm1]', lastvalue: '63', value_type: '0', lastclock: '1', itemid: '5' },
  ]
  const io = discoverIo(items, { vps: 'kvm1' })
  assert.equal(io.target, 'kvm1')
  assert.equal(io.source, 'libvirt')
  assert.equal(io.metrics.readBytes.item.itemid, '1')
  assert.equal(io.metrics.writeBytes.item.itemid, '2')
  const automatic = discoverIo(items)
  assert.equal(automatic.target, 'kvm1')
})

test('per-VPS audit uses libvirt CPU, memory, disk, and read/write series', async () => {
  const result = await compareCapacity(client, { host: 'web-01', vps: 'kvm999' })
  assert.equal(result.metrics.cpu.label, 'VPS kvm999 CPU')
  assert.equal(result.metrics.memory.label, 'VPS kvm999 RAM')
  assert.equal(result.metrics.disk.label, 'VPS kvm999 disk')
  assert.equal(result.io.readBytes.label, 'VPS kvm999 read')
  assert.equal(result.guest.cpu.periods['90'].samples, 90)
  assert.equal(result.guest.memAvailable.unit, 'size')
  assert.equal(result.guest.memUsed.unit, 'percent')
  const text = renderCapacity(result)
  assert.match(text, /VPS CPU and memory \(kvm999\)/u)
  assert.match(text, /memory available/u)
  assert.ok(result.notes.some(note => note.includes('VPS kvm999')))
})

test('resolves the KVM node from a vps id when host is omitted', async () => {
  const result = await compareCapacity(client, { vps: 'kvm999' })
  assert.equal(result.host.host, 'web-01')
  assert.equal(result.host.vps, 'kvm999')
})

test('guest discovery recognizes the exact libvirt keys', () => {
  const guest = discoverGuest([
    { key_: 'libvirt.qemu.agent.cpu.usage[kvm1]', lastvalue: '45', value_type: '0', itemid: '1' },
    { key_: 'libvirt.qemu.agent.mem.available[kvm1]', lastvalue: '1024', value_type: '3', itemid: '2' },
    { key_: 'libvirt.qemu.agent.mem.pusage[kvm1]', lastvalue: '50', value_type: '0', itemid: '3' },
  ], 'kvm1')
  assert.equal(guest.cpu.item.itemid, '1')
  assert.equal(guest.memAvailable.item.itemid, '2')
  assert.equal(guest.memUsed.item.itemid, '3')
})
