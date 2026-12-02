/**
 * In-process Zabbix JSON-RPC mock server for tests.
 *
 * It implements the read methods used by the bundle and records every request
 * so tests can assert authentication and method usage.
 */

import { createServer } from 'node:http'

import { createScenario } from './scenario.mjs'

/**
 * Match a value against a Zabbix `search` condition.
 * @param value - candidate string.
 * @param condition - string or array of substrings.
 * @returns whether any substring matches case-insensitively.
 */
function matchesSearch(value, condition) {
  if (condition === undefined) return true
  const patterns = Array.isArray(condition) ? condition : [condition]
  const text = String(value ?? '').toLowerCase()
  return patterns.some(pattern => text.includes(String(pattern).toLowerCase()))
}

/**
 * Match a value against a Zabbix `filter` condition.
 * @param value - candidate value.
 * @param condition - scalar or array of allowed values.
 * @returns whether the value is allowed.
 */
function matchesFilter(value, condition) {
  if (condition === undefined) return true
  const allowed = Array.isArray(condition) ? condition : [condition]
  return allowed.some(candidate => String(candidate) === String(value))
}

/**
 * Start the mock server.
 * @param options - token or login credentials, plus a custom scenario.
 * @returns listening URL, request log, and close function.
 */
export async function startMockZabbix(options = {}) {
  const scenario = options.scenario ?? createScenario()
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: -32700, message: 'Parse error' } }))
        return
      }
      requests.push({ method: body.method, params: body.params, auth: body.auth, authorization: req.headers.authorization })
      const reply = (payload) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload }))
      }
      const fail = (message, data, code = -32602) => reply({ error: { code, message, data } })

      const method = body.method
      if (method === 'apiinfo.version') {
        reply({ result: scenario.version })
        return
      }
      if (method === 'user.login') {
        if (options.login !== undefined
          && body.params?.username === options.login.username
          && body.params?.password === options.login.password) {
          reply({ result: 'session-1' })
          return
        }
        fail('Login name or password is incorrect.', '')
        return
      }
      if (options.token !== undefined && req.headers.authorization !== `Bearer ${options.token}`) {
        fail('Invalid params.', 'Incorrect API token')
        return
      }
      if (options.login !== undefined && body.auth !== 'session-1') {
        fail('Invalid params.', 'Session terminated, re-login, please.')
        return
      }

      const params = body.params ?? {}
      if (method === 'hostgroup.get') {
        const groups = new Map()
        for (const host of scenario.hosts) {
          for (const group of host.hostgroups ?? []) groups.set(group.groupid, group)
        }
        let rows = [...groups.values()]
        if (params.filter?.name !== undefined) rows = rows.filter(group => matchesFilter(group.name, params.filter.name))
        if (params.search?.name !== undefined) rows = rows.filter(group => matchesSearch(group.name, params.search.name))
        reply({ result: params.countOutput === true ? rows.length : rows })
        return
      }
      if (method === 'host.get') {
        let rows = [...scenario.hosts]
        if (params.hostids !== undefined) rows = rows.filter(host => params.hostids.map(String).includes(host.hostid))
        if (params.groupids !== undefined) {
          rows = rows.filter(host => (host.hostgroups ?? []).some(group => params.groupids.map(String).includes(group.groupid)))
        }
        if (params.filter?.host !== undefined) rows = rows.filter(host => matchesFilter(host.host, params.filter.host))
        if (params.search?.host !== undefined) rows = rows.filter(host => matchesSearch(host.host, params.search.host))
        if (params.countOutput === true) {
          reply({ result: String(rows.length) })
          return
        }
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'problem.get') {
        const hostIdsForTrigger = (triggerid) => scenario.triggers.find(trigger => trigger.triggerid === triggerid)?.hosts?.map(host => host.hostid) ?? []
        let rows = [...scenario.problems]
        if (params.hostids !== undefined) {
          const allowed = params.hostids.map(String)
          rows = rows.filter(problem => hostIdsForTrigger(problem.objectid).some(hostid => allowed.includes(hostid)))
        }
        if (params.groupids !== undefined) {
          const allowed = params.groupids.map(String)
          rows = rows.filter(problem => hostIdsForTrigger(problem.objectid).some(hostid => {
            const host = scenario.hosts.find(candidate => candidate.hostid === hostid)
            return (host?.hostgroups ?? []).some(group => allowed.includes(group.groupid))
          }))
        }
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'trigger.get') {
        let rows = [...scenario.triggers]
        if (params.triggerids !== undefined) rows = rows.filter(trigger => params.triggerids.map(String).includes(trigger.triggerid))
        if (params.filter?.status !== undefined) rows = rows.filter(trigger => matchesFilter(trigger.status, params.filter.status))
        reply({ result: rows })
        return
      }
      if (method === 'event.get') {
        const hostIdsForTrigger = (triggerid) => scenario.triggers.find(trigger => trigger.triggerid === triggerid)?.hosts?.map(host => host.hostid) ?? []
        let rows = scenario.events.filter(event => Number(event.clock) >= Number(params.time_from ?? 0) && Number(event.clock) <= Number(params.time_till ?? Number.MAX_SAFE_INTEGER))
        if (params.hostids !== undefined) {
          const allowed = params.hostids.map(String)
          rows = rows.filter(event => hostIdsForTrigger(event.objectid).some(hostid => allowed.includes(hostid)))
        }
        if (params.groupids !== undefined) {
          const allowed = params.groupids.map(String)
          rows = rows.filter(event => hostIdsForTrigger(event.objectid).some(hostid => {
            const host = scenario.hosts.find(candidate => candidate.hostid === hostid)
            return (host?.hostgroups ?? []).some(group => allowed.includes(group.groupid))
          }))
        }
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'item.get') {
        let rows = [...scenario.items]
        if (params.hostids !== undefined) rows = rows.filter(item => params.hostids.map(String).includes(item.hostid))
        if (params.groupids !== undefined) {
          const allowed = params.groupids.map(String)
          rows = rows.filter(item => {
            const host = scenario.hosts.find(candidate => candidate.hostid === item.hostid)
            return (host?.hostgroups ?? []).some(group => allowed.includes(group.groupid))
          })
        }
        if (params.search?.key_ !== undefined) rows = rows.filter(item => matchesSearch(item.key_, params.search.key_))
        if (params.filter?.key_ !== undefined) rows = rows.filter(item => matchesFilter(item.key_, params.filter.key_))
        if (params.filter?.state !== undefined) rows = rows.filter(item => matchesFilter(item.state, params.filter.state))
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'history.get') {
        const itemid = String(params.itemids?.[0])
        const entry = scenario.history[itemid]
        if (entry === undefined || Number(params.history) !== entry.type) {
          reply({ result: [] })
          return
        }
        let rows = [...entry.series].sort((a, b) => Number(b.clock) - Number(a.clock))
        if (params.time_from !== undefined) rows = rows.filter(row => Number(row.clock) >= Number(params.time_from))
        if (params.time_till !== undefined) rows = rows.filter(row => Number(row.clock) <= Number(params.time_till))
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'trend.get') {
        const itemids = (params.itemids ?? []).map(String)
        let rows = itemids.flatMap(itemid => (scenario.trends[itemid] ?? []).map(row => ({ ...row, itemid })))
        if (params.time_from !== undefined) rows = rows.filter(row => Number(row.clock) >= Number(params.time_from))
        if (params.time_till !== undefined) rows = rows.filter(row => Number(row.clock) <= Number(params.time_till))
        rows.sort((a, b) => Number(a.clock) - Number(b.clock))
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'proxy.get') {
        reply({ result: scenario.proxies })
        return
      }
      if (method === 'queue.get') {
        reply({ result: scenario.queue.slice(0, Number(params.limit ?? scenario.queue.length)) })
        return
      }
      if (method === 'maintenance.get') {
        reply({ result: scenario.maintenance })
        return
      }
      if (method === 'alert.get') {
        let rows = scenario.alerts.filter(alert => Number(alert.clock) >= Number(params.time_from ?? 0))
        if (params.limit !== undefined) rows = rows.slice(0, Number(params.limit))
        reply({ result: rows })
        return
      }
      if (method === 'sla.get') {
        reply({ result: scenario.slas })
        return
      }
      reply({ error: { code: -32601, message: 'Method not found.', data: method } })
    })
  })

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    scenario,
    requests,
    close: () => new Promise(resolvePromise => server.close(resolvePromise)),
  }
}
