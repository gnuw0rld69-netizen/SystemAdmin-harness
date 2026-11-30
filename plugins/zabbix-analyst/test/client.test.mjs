import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { ZabbixClient } from '../lib/client.js'
import { resolveConfig } from '../lib/config.js'
import { startMockZabbix } from './fixtures/mock-server.mjs'

let mock
before(async () => {
  mock = await startMockZabbix({ token: 'test-token' })
})
after(async () => {
  await mock.close()
})

function configWith(token = 'test-token') {
  return resolveConfig({ url: mock.url, token, timeoutMs: 5_000 }, { env: {}, cwd: '/tmp', home: '/tmp' })
}

test('reads the version and hosts with a bearer token', async () => {
  const client = new ZabbixClient(configWith())
  assert.equal(await client.version(), '7.0.3')
  const hosts = await client.hosts({ output: ['hostid'], limit: 3 })
  assert.equal(hosts.length, 3)
  assert.equal(client.apiCalls, 2)
  assert.ok(mock.requests.some(request => request.authorization === 'Bearer test-token'))
})

test('surfaces API errors without leaking credentials', async () => {
  const client = new ZabbixClient(configWith('wrong-token'))
  await assert.rejects(() => client.hosts({ limit: 1 }), (error) => {
    assert.equal(error.name, 'ZabbixApiError')
    assert.ok(error.message.includes('Invalid params'))
    assert.ok(!error.message.includes('wrong-token'))
    return true
  })
})

test('logs in with user/password and reuses the session', async () => {
  const loginMock = await startMockZabbix({ login: { username: 'admin', password: 'secret' } })
  try {
    const config = resolveConfig({
      url: loginMock.url,
      username: 'admin',
      password: 'secret',
      timeoutMs: 5_000,
    }, { env: {}, cwd: '/tmp', home: '/tmp' })
    const client = new ZabbixClient(config)
    const hosts = await client.hosts({ output: ['hostid'], limit: 1 })
    assert.equal(hosts.length, 1)
    assert.ok(loginMock.requests.some(request => request.method === 'user.login'))
    assert.ok(loginMock.requests.filter(request => request.method === 'host.get').every(request => request.auth === 'session-1'))
  } finally {
    await loginMock.close()
  }
})

test('maps an unreachable endpoint to a transport error', async () => {
  const config = resolveConfig({ url: 'http://127.0.0.1:1', token: 'x', timeoutMs: 1_000 }, { env: {}, cwd: '/tmp', home: '/tmp' })
  const client = new ZabbixClient(config)
  await assert.rejects(() => client.version(), (error) => {
    assert.equal(error.name, 'ZabbixTransportError')
    assert.ok(['CONNECTION_REFUSED', 'CONNECTION_FAILED'].includes(error.code))
    return true
  })
})
