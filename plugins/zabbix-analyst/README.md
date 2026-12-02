# Zabbix analyst for DeepSeek Harness

Read-only Zabbix monitoring audit, packaged as a DSH bundle. It adds seven model tools, a `zabbix` agent preset, a `zabbix_analyst` subagent tool, three skills, a standalone CLI, and a Linux server snapshot script.

The output is an evidence-backed assessment: category scores, findings with host/problem/item evidence, and a P0–P3 action plan with a verification step for every recommendation.

## What it adds

| Surface | Name | Purpose |
| --- | --- | --- |
| Tool | `zabbix_overview` | Fleet and agent availability, problems by severity, maintenance, proxies, queue |
| Tool | `zabbix_problems` | Open problems by host, group, severity, age, acknowledgement |
| Tool | `zabbix_host` | One host: interfaces, templates, problems, coverage, CPU/memory/disk/load, short history |
| Tool | `zabbix_capacity` | CPU, RAM, disk space, disk read/write (IOPS, await, utilization), and network traffic over 7/30/90-day windows |
| Tool | `zabbix_metrics` | Discover every available metric on a server or KVM/VPS, grouped by category, with exact item ids and keys |
| Tool | `zabbix_metric_history` | Read history/trends for any metric by exact item id or key, including custom KVM, Prometheus, and application metrics |
| Tool | `zabbix_history` | Item history or trend with last/min/max/average/p95 and a trend line |
| Tool | `zabbix_analyze` | Scored audit of the instance, a host group, or one host |
| Tool | `zabbix_report` | Full Markdown report written inside the session working directory |
| Tool | `zabbix_api` | Read-only `*.get` escape hatch for other Zabbix objects |
| Preset | `Zabbix analyst` | Monitoring-focused agent with the audit workflow baked into its persona |
| Subagent | `zabbix_analyst` | Delegates an audit to a child running the `zabbix` preset |
| Skills | `zabbix-analysis`, `zabbix-objects`, `server-health` | Audit workflow, API/object reference, host-level diagnosis |
| CLI | `bin/zbx.js` | The same audit from a terminal, without the Harness |
| Script | `scripts/server-snapshot.sh` | Read-only Linux host snapshot for the server-health workflow |

## Requirements

- DeepSeek Harness 0.2.2-rc.5 or newer (Desktop or Web).
- Node.js 20+ on the Harness host.
- Zabbix 6.0+ recommended. Zabbix 5.4+ works for the core tools; older releases lack some sections and the audit reports them as unavailable.
- A read-only Zabbix API token or a user with read access to hosts, items, triggers, problems, events, proxies, and maintenance.

## Install

### From the Plugins page

1. Open **Plugins**.
2. Choose **Add plugin** and select this directory (`plugins/zabbix-analyst`).
3. Confirm the installation. The bundle has no dependencies and runs no build scripts.
4. Open a new session. The `zabbix_*` tools, the `Zabbix analyst` preset, and the `zabbix_analyst` subagent tool are available.

### From the command line

The supported installation path is **Plugins → Add plugin → local directory**. A CLI equivalent depends on the installed release; run `dsh --help` and use the profile plugin command that release documents.

## Configure credentials

The plugin reads its settings on every call, so adding credentials does not require a restart.

Precedence, highest first:

1. the plugin row's `config` object,
2. the process environment,
3. `$DSH_HOME/zabbix.env`, then `$DSH_HOME/.env`,
4. `~/.dsh/zabbix.env`, then `~/.dsh/.env`,
5. `<working-directory>/.env` (only `ZABBIX_*` keys are read).

### Recommended: a dedicated credential file

```sh
install -m 600 /dev/null ~/.dsh/zabbix.env
cat > ~/.dsh/zabbix.env <<'EOF'
ZABBIX_URL=https://zabbix.example.com
ZABBIX_TOKEN=your-api-token
EOF
chmod 600 ~/.dsh/zabbix.env
```

The URL may include `/api_jsonrpc.php`; the plugin strips it. A value without a scheme defaults to `https://`; write `http://` explicitly for a plain-HTTP endpoint. Use `https://` whenever the endpoint crosses a network you do not control.

### Environment variables

| Variable | Required | Meaning |
| --- | --- | --- |
| `ZABBIX_URL` | yes | Base URL of the Zabbix frontend or API |
| `ZABBIX_TOKEN` | yes* | API token, sent as `Authorization: Bearer` |
| `ZABBIX_USER` / `ZABBIX_PASSWORD` | yes* | Legacy user login when no token is available |
| `ZABBIX_TIMEOUT_MS` | no | Per-request timeout, default 60000, max 120000 |
| `ZABBIX_TLS_INSECURE` | no | `1` disables certificate verification **for this client only** |
| `ZABBIX_MAX_HOSTS` | no | Host cap for an audit, default 2000 |
| `ZABBIX_MAX_ITEMS` | no | Item cap for coverage, default 50000 |
| `ZABBIX_MAX_EVENTS` | no | Event cap for noise analysis, default 5000 |

\* One authentication mode is required.

The plugin row also accepts `url`, `token`, `username`, `password`, `apiPath`, `timeoutMs`, `maxHosts`, `maxItems`, `maxEvents`, and `insecureTls`, but a credential file is safer than editing the profile patch.

### Zabbix permissions

Create a dedicated API user or token with read-only access to the audited host groups. The audit degrades gracefully when a section is denied and reports it as partial instead of claiming the section is healthy. A token with write access is unnecessary: the bundle rejects every mutating method.

## Use

Ask in natural language:

```text
Проведи аудит Zabbix по группе "Linux servers" за последние 7 дней и дай план P0-P3.
```

```text
Why is the queue backed up, and which hosts are affected?
```

```text
Сделай отчёт по хосту db-01 и проверь, не закончится ли место на /var.
```

The root agent uses `zabbix_overview`/`zabbix_analyze` directly. For a self-contained investigation, it can call `zabbix_analyst`; the child runs the `Zabbix analyst` preset and returns its final answer.

To use the preset for the whole session, create a new session and select **Zabbix analyst** in the preset roster.

## Tools

All tools are read-only except `zabbix_report`, which writes one Markdown file under the session working directory.

### `zabbix_overview`

Parameters: `group` (optional host group).

Returns host and agent counts, open problems by severity, affected hosts, maintenance windows, proxy health, queue depth, and the top host groups and problems.

### `zabbix_problems`

Parameters: `host`, `group`, `severity_min` (0–5), `unacknowledged_only`, `age_days`, `limit` (1–50), `sort` (`severity` or `age`).

### `zabbix_host`

Parameters: `host` (required), `window_hours` (1–168), `include_history` (default true).

Returns interfaces, groups, templates, open problems, item coverage, unsupported items, capacity values, and histories for CPU, memory, and the busiest filesystem.

### `zabbix_capacity`

Parameters: `host` (optional when `vps` is given), `periods` (array of day windows, default `[7, 30, 90]`), `vps` (optional libvirt guest id), `source` (`auto`, `history`, `trend`).

Compares CPU, RAM, the busiest filesystem, disk read/write IOPS, read/write await, device utilization, queue depth, and network RX/TX over each window. For a VPS on a KVM node, it reads the guest's own libvirt CPU, memory (available, total, pusage), disk usage, disk size, disk read/write, and vCPU/status counters. Every metric is fetched once and reused across windows, with bounded concurrency.

Compares CPU, RAM, the busiest filesystem, and disk read/write over each window. It reads Zabbix trends first, falls back to raw history per window, and reports the source plus coverage so an incomplete 90-day row is visible. The result includes averages, p95 of per-bucket maxima, min/max, change per day, and projected days to a full filesystem.

Disk I/O is read from `vfs.dev.read.rate`, `vfs.dev.write.rate`, `vfs.dev.read.await`, `vfs.dev.write.await`, `vfs.dev.util`, and `vfs.dev.queue_size` on the busiest device.

For a VPS on a KVM node, pass `vps: "kvm234681"` (the node can be omitted; it is resolved from the item key). The tool then uses the guest's own series: `libvirt.qemu.agent.cpu.usage`, `libvirt.qemu.agent.mem.available` (plus `.mem.total`/`.mem.pusage`), `libvirt.qemu.agent.disk.pused`, and `libvirt.qemu.agent.disk.read/write`. The report compares CPU p95 with used and available memory, so CPU-bound and memory-bound guests are distinguishable.

Supported item families include classic agent keys (`system.cpu.util`, `vm.memory.utilization`, `vfs.fs.size[...,pused]`), node_exporter-style keys (`node.metrics.pcpu.util`, `node.metrics.fs.mountpoints.pused`), dependent filesystem items (`vfs.fs.dependent.size[...,pused]`), and available/total byte pairs.

### `zabbix_metrics`

Parameters: `host`/`vps`, `query`, `category` (`cpu`, `memory`, `disk-io`, `network`, `filesystem`, `kvm`, `temperature`, `power`, `database`, `other`), `limit`, `include_unsupported`.

Lists every discovered metric family with exact item ids and keys, so the agent can inspect anything beyond the built-in capacity set.

### `zabbix_metric_history`

Parameters: `item_id` or `item_key` (exact, preferred), `host`/`vps` (restrict to a host or guest), `window_hours` (1-8760), `limit` (1-50000), `source` (`auto`, `history`, `trend`).

Reads any numeric metric with full statistics (last, avg, min, max, p95, samples, coverage) and any text metric with a timestamped tail. Use it for custom KVM, Prometheus, network, storage, and application metrics that the capacity tool does not name explicitly.

### `zabbix_history`

Parameters: `host` and `item` (required), `window_hours` (1–720), `limit` (1–500).

`item` is a key or a name substring. History is preferred; trends are used when history is no longer retained; a single last value is returned when neither exists.

### `zabbix_analyze`

Parameters: `scope` (`instance`, `group`, `host`), `target`, `window_days` (1–90), `severity_min`, `detail` (`summary` or `full`).

Runs the full engine and renders the summary. Use `detail: "full"` only when one response must contain every finding; the standard preset prunes long tool results.

### `zabbix_report`

Parameters: `scope`, `target`, `window_days`, `path` (relative `.md`), `overwrite`.

Runs the audit, writes the complete report, and returns the path, byte count, score, and top recommendations. The path must stay inside the session working directory; traversal and non-`.md` paths are rejected.

### `zabbix_api`

Parameters: `method`, `params` (object), `max_chars`.

Only `*.get` methods and `apiinfo.version` are allowed. Mutating methods are rejected before a request is made.

## How the score works

Five categories are scored from findings, then weighted:

| Category | Weight | What it measures |
| --- | --- | --- |
| Incidents | 30% | Open problems, severity, age, unacknowledged incidents |
| Availability | 20% | Agent, SNMP, IPMI, and JMX interfaces, proxies, queue |
| Coverage | 20% | Unmonitored hosts, templates, empty hosts, unsupported and stale items |
| Capacity | 15% | Disk, inode, memory, CPU, swap, load, projected exhaustion |
| Alerting | 15% | Failed delivery, noisy triggers, broken expressions, maintenance |

Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 55, F below 55. The score is a prioritization aid, not a compliance certificate: a single unowned disaster problem is an emergency regardless of the total.

Every finding carries a `scoreImpact`; a category score is `100 - min(100, sum(impacts))`, so the report can always explain its own number.

## CLI

```sh
node bin/zbx.js check
node bin/zbx.js overview
node bin/zbx.js problems --severity 4 --limit 10
node bin/zbx.js host db-01
node bin/zbx.js capacity db-01 --periods 7,30,90
node bin/zbx.js capacity kvm-node --vps kvm234681 --periods 7,30,90
node bin/zbx.js capacity --vps kvm234681 --periods 7,30,90
node bin/zbx.js metrics --vps kvm234681 --category disk-io
node bin/zbx.js metric-history 6686034 --window 168
node bin/zbx.js history db-01 'vfs.fs.size[/var,pused]' --window 168
node bin/zbx.js analyze --scope group --target 'Linux servers' --days 7
node bin/zbx.js report --scope instance --path reports/zabbix.md --overwrite
node bin/zbx.js api host.get '{"output":["hostid"],"limit":5}'
```

The CLI uses the same configuration and engine. Exit code 1 means the request failed; the message is printed on stderr.

## Skills

- **`zabbix-analysis`** — end-to-end audit workflow, diagnostic playbooks, scoring interpretation, and answer format.
- **`zabbix-objects`** — object model, field semantics, method selection, and common API errors.
- **`server-health`** — Linux host diagnosis, thresholds, correlation with Zabbix, and the snapshot script.
- **`zabbix-metrics`** — Metric catalog, history reader, and interpretation for KVM/VPS, network, and custom metrics.

Skills are model-invocable. The agent loads them on demand; they are not injected into every request.

## Security model

- The client exposes named reads and rejects mutating methods at the generic tool.
- No `problem.acknowledge`, `trigger.update`, `maintenance.create`, `host.delete`, or configuration import/export is reachable.
- Tokens are never returned in tool output or error messages; messages are redacted before display.
- The report tool confines writes to the session working directory and refuses to overwrite without `overwrite: true`.
- `ZABBIX_TLS_INSECURE` affects only this plugin's requests; it does not change process-wide TLS behavior.
- The plugin sends only `apiinfo.version` and read methods; it does not poll in the background.

## Verification

```sh
cd plugins/zabbix-analyst
node --test test/
```

The suite runs against an in-process Zabbix JSON-RPC mock and covers authentication, field parsing, every finding family, scoring, tool rendering, report path confinement, and mutating-method rejection. It does not require a live Zabbix.

Live checklist:

1. `node bin/zbx.js check` prints the version and host count.
2. `zabbix_overview` matches **Monitoring → Problems** at that moment.
3. `zabbix_analyze` on one host matches the host's problem list.
4. `zabbix_report` creates the file at the returned path.
5. In a new session, the plugin row is active and the `Zabbix analyst` preset is selectable.

## Limitations

- Read-only by design. Acknowledgement, maintenance creation, and trigger changes must be done by an administrator; each recommendation gives the verification step.
- The audit samples open problems (up to 1,000), events (5,000 by default), and items (50,000 by default). Large estates are truncated with an explicit warning.
- Disk projections use 30-day hourly trends when they exist; a new filesystem has no forecast.
- Service-level SLAs are listed but not scored, because the host-to-service mapping is not part of the host object.
- Zabbix versions before 6.0 may lack some fields; the affected sections are reported as unavailable rather than guessed.
- The CLI and scripts run with the permissions of the current user; the plugin itself performs no privilege escalation.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Zabbix is not configured` | Create `~/.dsh/zabbix.env` with `ZABBIX_URL` and `ZABBIX_TOKEN`. |
| `Zabbix connection failed` | Check URL, port, proxy, and whether the frontend allows API access from this host. |
| `TLS_FAILED` | Use a valid certificate or set `ZABBIX_TLS_INSECURE=1` for a lab instance. |
| `Invalid params: Incorrect API token` | Regenerate the token in **Users → API tokens**. |
| Partial report | The API user lacks read access to the named section, or the request timed out; see the warnings in the report. |
| Empty report | The scope has no monitored hosts or the user cannot see them. Check the target name and permissions. |

## Layout

```
plugins/zabbix-analyst/
  index.js              Host plugin: tools + embedded skills
  cordis.patch.yml      Bundle rows and the zabbix preset
  lib/
    capacity.js         7/30/90-day CPU, RAM, and disk comparison
    client.js           JSON-RPC client and read helpers
    config.js           env/file precedence and validation
    http.js             node:http(s) transport with TLS/timeout control
    analyze.js          collectors, rules, scoring, recommendations
    render.js           Markdown renderers
    tools.js            model-facing tool definitions
  bin/zbx.js            standalone CLI
  skills/               three embedded skills
  scripts/              server-snapshot.sh
  test/                 mock server and tests
  docs/                 detail page and example report
```

## License

MIT. The bundle is original work; it contains no Zabbix trademarks or copied artwork.
