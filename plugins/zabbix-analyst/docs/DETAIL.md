# Zabbix analyst

Read-only monitoring audit for Zabbix installations, built for DeepSeek Harness.

## What it does

The bundle turns the Zabbix API into an analyst workflow. It collects a bounded snapshot of the monitored estate, applies explicit rules for availability, incidents, coverage, capacity, and alert quality, scores five categories, and returns findings with evidence plus a prioritized P0–P3 plan. Every recommendation includes a verification step.

It never writes to Zabbix. Acknowledgement, maintenance creation, and trigger changes stay with the administrator; the report describes the exact change and how to confirm it.

## Use it

- In a session, ask for an audit, a host investigation, or a report. The agent calls `zabbix_overview`, `zabbix_analyze`, `zabbix_host`, or `zabbix_history` and answers with scored findings.
- For a VPS or server capacity review, call `zabbix_capacity` with `host` and optional `periods` (default 7, 30, 90). It compares CPU, RAM, the busiest filesystem, and disk read/write using trends first and history per window, and marks short or missing history instead of presenting it as complete. On a KVM node, pass `vps` to select one libvirt guest; the node is resolved automatically when `host` is omitted. The guest comparison uses `libvirt.qemu.agent.cpu.usage`, `mem.available`/`mem.total`/`mem.pusage`, `disk.pused`, and `disk.read/write`.
- For a self-contained investigation, the root agent can delegate to `zabbix_analyst`, which runs the **Zabbix analyst** preset.
- For a durable file, `zabbix_report` writes the full Markdown report inside the session working directory.
- From a terminal, `node bin/zbx.js analyze` or `report` runs the same engine without the Harness.

## Configure

Add `ZABBIX_URL` and `ZABBIX_TOKEN` to `~/.dsh/zabbix.env` (permissions `600`) or to the Harness environment. A read-only API token is enough. The plugin reads the file on every call, so no restart is needed after adding it.

Precedence: plugin config, process environment, `$DSH_HOME` files, `~/.dsh` files, then the workspace `.env`.

## Skills

`zabbix-analysis` carries the audit workflow and diagnostic playbooks. `zabbix-objects` documents the API object model. `server-health` covers Linux host diagnosis and the bundled `server-snapshot.sh`.

## Limits

- The audit samples open problems, events, and items; a large estate is truncated with an explicit warning in the report.
- Disk projections need 30 days of trends; a new filesystem has no forecast.
- SLAs are listed but not scored, because hosts are not mapped to services by the API.
- API permissions determine which sections are available; denied sections are reported as partial, not healthy.
- The tools are read-only by design. Mutating Zabbix methods are rejected.

## Verify

`node --test test/` runs the full suite against an in-process mock. For a live check, run `node bin/zbx.js check`, compare `zabbix_overview` with **Monitoring → Problems**, and confirm that `zabbix_report` writes the returned path.
