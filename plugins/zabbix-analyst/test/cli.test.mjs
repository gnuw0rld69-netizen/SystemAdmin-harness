import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { startMockZabbix } from './fixtures/mock-server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '..', 'bin', 'zbx.js')
let mock
before(async () => {
  mock = await startMockZabbix({ token: 'cli-token' })
})
after(async () => {
  await mock.close()
})

function run(args, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ZABBIX_URL: mock.url, ZABBIX_TOKEN: 'cli-token', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', code => resolvePromise({ code, stdout, stderr }))
  })
}

test('CLI check reports the endpoint and version', async () => {
  const result = await run(['check'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, /Zabbix connection OK/u)
  assert.match(result.stdout, /7\.0\.3/u)
})

test('CLI capacity compares 7/30-day windows', async () => {
  const result = await run(['capacity', 'web-01', '--periods', '7,30'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, /Capacity comparison: web-01/u)
  assert.match(result.stdout, /30d avg/u)
  assert.doesNotMatch(result.stdout, /90d avg/u)
})

test('CLI analyze renders a report and rejects an unknown scope', async () => {
  const result = await run(['analyze', '--scope', 'host', '--target', 'db-01'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, /Zabbix health assessment/u)

  const bad = await run(['analyze', '--scope', 'host', '--target', 'missing-host'])
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /host not found/iu)
})
