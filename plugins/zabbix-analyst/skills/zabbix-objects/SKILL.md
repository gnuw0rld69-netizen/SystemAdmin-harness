---
name: zabbix-objects
description: Zabbix object model and read-only API reference for hosts, items, triggers, problems, events, history, trends, proxies, maintenance, and queue. Use when a tool result needs interpretation or a custom read-only query is required.
whenToUse: Load when you need to map a symptom to the right Zabbix object, choose an API method, or explain field values in a finding.
---
# Zabbix object model

Zabbix stores monitoring configuration and recent state in a relational database and exposes it through JSON-RPC at `/api_jsonrpc.php`. Every call in this bundle is a read; the generic tool rejects anything that is not a read-only `*.get` method or `apiinfo.version`.

## Relationships

```
host ──link──> template ──> item ──> history / trend
  │                            │
  ├── interface (agent/SNMP/IPMI/JMX)
  ├── host group                └── trigger ──> event ──> problem
  └── macro / inventory                         │
                                                └── acknowledgement
proxy ──serves──> hosts          maintenance ──suppresses──> problems
```

- A **trigger** references one or more **items** through functions.
- A **problem** is an open event with `r_eventid = 0`; resolving the trigger sets the recovery link.
- A **host** has technical `host` (unique, used in the API and DNS) and visible `name`.
- An **item** is identified by its `key_`; the key's parameters carry the filesystem, interface, or OID.

## Identifiers and time

- IDs are decimal strings. Do not do arithmetic on them.
- `clock`, `lastclock`, `lastchange` are Unix seconds (UTC).
- `lastvalue` is a string even for numbers; cast before comparing.
- `now` for a window is `Math.floor(Date.now() / 1000)`.

## Severities

| Value | Name |
| --- | --- |
| 0 | Not classified |
| 1 | Information |
| 2 | Warning |
| 3 | Average |
| 4 | High |
| 5 | Disaster |

Check against `severity >= 2` for warning and above. `problem.get` returns only open problems; `event.get` with `value: 1` returns problem events, including resolved ones unless you filter by `r_eventid`.

## Hosts and availability

`host.get` fields worth requesting:
- `status`: `0` monitored, `1` unmonitored.
- `selectInterfaces`: `type` (1 agent, 2 SNMP, 3 IPMI, 4 JMX), `available` (`0` unknown, `1` available, `2` unavailable), `error`, `main_`.
- `selectHostGroups`, `selectParentTemplates`: names for reports.
- `maintenance_status` and `maintenance_type` describe host maintenance in newer releases; verify the field exists before relying on it.

Use `countOutput: true` for totals. Pair `output` with only the fields you need; `output: "extend"` on a large host set is expensive.

## Items and data

- `state`: `0` normal, `1` unsupported. An unsupported item keeps its last value and produces no new data.
- `value_type`: `0` float, `1` character, `2` log, `3` unsigned, `4` text.
- `delay`: update interval such as `60s`, `1m`, `1h`, or `0` for a non-scheduled item. Flexible intervals use `;`.
- `lastclock = 0` means the item never received a value.
- `history.get` requires the numeric `history` field matching `value_type`; `trend.get` works for numeric items after the trend retention window. Trends are hourly buckets (`value_avg`, `value_min`, `value_max`) and are the only source that survives a 90-day comparison; raw history is usually shorter. Always report which source and how much of the requested window was covered.

Freshness rule of thumb: an item is stale when `now - lastclock > max(3 × delay, 15 minutes)`. A host is silent when no item updated in the last hour.

Common keys used by the audit:

| Key | Meaning |
| --- | --- |
| `agent.ping` | `1` when the agent answers |
| `system.cpu.util` | total CPU utilization (`[,idle]` is inverted) |
| `system.cpu.load[percpu,avg1]` | load per CPU |
| `vm.memory.utilization` | memory used, percent |
| `vm.memory.size[pused]` | memory used, percent |
| `system.swap.size[,pused]` | swap used, percent |
| `vfs.fs.size[/,pused]` | filesystem used, percent |
| `vfs.fs.inode[/,pused]` | inode used, percent |
| `net.if.in[eth0,errors]` | receive errors |
| `system.uptime` | uptime in seconds |

### KVM guest keys

On a KVM node, the guest is the item parameter, not a separate host:

| Key | Meaning |
| --- | --- |
| `libvirt.qemu.agent.cpu.usage[<vps>]` | guest CPU usage, percent |
| `libvirt.qemu.agent.mem.available[<vps>]` | guest memory available, bytes |
| `libvirt.qemu.agent.mem.total[<vps>]` | guest memory total, bytes |
| `libvirt.qemu.agent.mem.pusage[<vps>]` | guest memory used, percent |
| `libvirt.qemu.agent.disk.pused[<vps>]` | guest disk used, percent |
| `libvirt.qemu.agent.disk.read[<vps>]` | guest disk read rate, bytes per second |
| `libvirt.qemu.agent.disk.write[<vps>]` | guest disk write rate, bytes per second |

Compare CPU usage with memory pressure, not with the node's memory: a guest can be CPU-bound while the node has plenty of free RAM. `zabbix_capacity` with `vps` reads these keys and resolves the node automatically.

## Triggers, events, problems

- `trigger.get`: `value` (`0` OK, `1` problem), `state` (`0` normal, `1` unknown), `status` (`0` enabled, `1` disabled), `error` (non-empty means the expression is broken), `lastchange`, `priority`.
- `problem.get`: open problems only; `acknowledged` and `suppressed` are `"0"`/`"1"`; `objectid` is the trigger id for trigger problems.
- `event.get`: `source: 0` + `object: 0` selects trigger events; `value: 1` selects problem creation; `r_eventid` links to recovery.
- Acknowledgements are events, not edits to the problem: `acknowledgeid`, `clock`, `message`, `action`.

For a problem's hosts, resolve `objectid` through `trigger.get` with `selectHosts`. Do not guess the host from the problem name.

## Proxies, queue, maintenance

- `proxy.get`: `lastaccess` (0 = never), `version`, `state`; a proxy silent for five minutes is stale.
- `queue.get`: items delayed by more than the server's threshold; the count and the oldest `nextcheck` indicate data loss risk.
- `maintenance.get`: `active_since`, `active_till`, `hosts`; only windows with `active_till > now` are active. `problem.suppressed` marks problems hidden by maintenance.

## SLAs

`sla.get` lists service level agreements; `sla.getsli` computes the indicator for a period. Service-to-host mapping is not part of the host object, so an SLA number is only actionable when the service tree is configured. Do not infer an SLA from host uptime.

## Read-only query pattern

```
method: "item.get"
params: {
  output: ["itemid", "hostid", "key_", "lastvalue", "lastclock", "state"],
  hostids: ["10501"],
  search: { key_: "vfs.fs.size" },
  limit: 100
}
```

Prefer `hostids`/`groupids` over fetching everything and filtering in the model. Always set `limit`; always request the fields you will use.

## Common errors

| Message | Meaning | Action |
| --- | --- | --- |
| `Incorrect user name or password` | Bad token or credentials | Fix configuration; do not retry in a loop |
| `No permissions to referred object` | API user lacks the object group | Report the permission gap; do not work around it |
| `Invalid params` | Unsupported field or method | Remove the field and retry once |
| `Session terminated` | Session expired | The client re-logs in once when using user/password |
| `Connection refused` / `timeout` | Endpoint or network | Check URL, port, proxy, and firewall |

## Boundaries

The bundle cannot create, acknowledge, suppress, or delete anything. When a recommendation requires a write, state the exact API method and parameters the user's administrator should run, and the verification call that proves it worked.
