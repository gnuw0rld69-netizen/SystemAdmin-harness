import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  parseBoolean,
  parseEnvFile,
  redact,
  normalizeBaseUrl,
  resolveConfig,
} from '../lib/config.js'
import {
  bytes,
  duration,
  itemKeyParams,
  itemKeyRoot,
  linearFit,
  parseDelay,
  percentile,
  table,
  timestamp,
} from '../lib/util.js'
import { sparkline } from '../lib/render.js'
import { parseSkillFile } from '../index.js'

test('dotenv parser keeps only Zabbix keys and strips quotes', () => {
  const values = parseEnvFile([
    '# comment',
    'ZABBIX_URL="https://zabbix.example.com"',
    'export ZABBIX_TOKEN=abc123',
    'UNRELATED_KEY=ignored',
    'ZABBIX_TLS_INSECURE=yes',
  ].join('\n'))
  assert.equal(values.ZABBIX_URL, 'https://zabbix.example.com')
  assert.equal(values.ZABBIX_TOKEN, 'abc123')
  assert.equal(values.ZABBIX_TLS_INSECURE, 'yes')
  assert.equal(values.UNRELATED_KEY, undefined)
})

test('configuration precedence prefers explicit config over environment and files', () => {
  const resolved = resolveConfig({
    url: 'https://config.example.com',
    token: 'config-token',
    timeoutMs: 33_000,
  }, {
    env: { ZABBIX_URL: 'https://env.example.com', ZABBIX_TOKEN: 'env-token' },
    cwd: '/tmp/does-not-exist',
    home: '/tmp/does-not-exist',
  })
  assert.equal(resolved.baseUrl, 'https://config.example.com')
  assert.equal(resolved.authMode, 'token')
  assert.equal(resolved.timeoutMs, 33_000)
  assert.equal(resolved.token, 'config-token')
})

test('normalizes base URLs and detects insecure TLS', () => {
  assert.equal(normalizeBaseUrl('zabbix.example.com/'), 'https://zabbix.example.com')
  assert.equal(normalizeBaseUrl('https://zabbix.example.com/api_jsonrpc.php'), 'https://zabbix.example.com')
  const resolved = resolveConfig({}, {
    env: { ZABBIX_URL: 'https://zabbix.example.com', ZABBIX_USER: 'admin', ZABBIX_PASSWORD: 'p', ZABBIX_TLS_INSECURE: '1' },
    cwd: '/tmp/does-not-exist',
    home: '/tmp/does-not-exist',
  })
  assert.equal(resolved.authMode, 'user-login')
  assert.equal(resolved.insecureTls, true)
  assert.equal(parseBoolean('off'), false)
})

test('redaction removes every secret occurrence', () => {
  assert.equal(redact('token abc123 and abc123 again', ['abc123']), 'token *** and *** again')
})

test('delay and item key parsing handle Zabbix syntax', () => {
  assert.equal(parseDelay('60'), 60)
  assert.equal(parseDelay('5m'), 300)
  assert.equal(parseDelay('1h;wd1-5'), 3_600)
  assert.equal(parseDelay('0'), 0)
  assert.equal(itemKeyRoot('vfs.fs.size[/var,pused]'), 'vfs.fs.size')
  assert.deepEqual(itemKeyParams('vfs.fs.size[/var,pused]'), ['/var', 'pused'])
  assert.deepEqual(itemKeyParams('net.if.in["eth0",errors]'), ['eth0', 'errors'])
})

test('statistics helpers are deterministic', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(duration(90_061), '1d 1h')
  assert.equal(bytes(2_048), '2.0 KiB')
  assert.match(timestamp(1_700_000_000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u)
  const fit = linearFit([{ x: 0, y: 10 }, { x: 86_400, y: 12 }])
  assert.equal(fit.slopePerDay, 2)
})

test('markdown tables and sparklines stay readable', () => {
  assert.equal(table(['A', 'B'], [['1', '2']]), '| A | B |\n| --- | --- |\n| 1 | 2 |')
  assert.equal(sparkline([1, 2, 3]).length, 3)
  assert.equal(sparkline([]), '')
})

test('skill frontmatter parses name, description, and body', () => {
  const parsed = parseSkillFile('---\nname: demo-skill\ndescription: A demo.\nwhenToUse: When testing.\n---\n# Body\nText.\n')
  assert.equal(parsed.metadata.name, 'demo-skill')
  assert.equal(parsed.metadata.whenToUse, 'When testing.')
  assert.equal(parsed.body, '# Body\nText.')
})
