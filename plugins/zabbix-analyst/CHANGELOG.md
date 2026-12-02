# Changelog

## 1.4.0

- Add universal metric catalog (`zabbix_metrics`) and history reader (`zabbix_metric_history`) for any item, including KVM/VPS, Prometheus, network, storage, and custom metrics.
- Add network RX/TX traffic to capacity reports for libvirt guests.
- Add guest vCPU count, memory total/used bytes, disk size/used bytes, and agent/domain status to the VPS capacity view.
- Fix capacity fallback in VPS mode so node metrics are never silently substituted for missing guest metrics.
- Fix ratio join direction and fallback so used/total and available/total series are computed correctly and history fallback works when trends are sparse.
- Fix sparse-window coverage: two samples at the edges no longer report 100% coverage.
- Fix cancellation propagation through all collectors; pre-aborted signals no longer create new requests.
- Fix concurrent user-login deduplication so parallel calls share one session.
- Fix report path containment to reject symlinked escapes outside the workspace.
- Fix problem severity filtering to push the floor into the API instead of filtering after a 1,000-row cap.
- Fix overview group problem counts by joining problem hosts against the host inventory.
- Fix scoped maintenance to require active_since <= now < active_till and intersect with the scope.
- Add the `zabbix-metrics` skill and CLI commands `metrics` and `metric-history`.

## 1.3.1

- Resolve a VPS to its KVM node with an exact item-key filter instead of a full-text search, avoiding 60-second scans on large estates.

## 1.3.0

- Per-VPS capacity uses `libvirt.qemu.agent.cpu.usage`, `mem.available`, `mem.total`, `mem.pusage`, `disk.pused`, and `disk.read/write`.
- Compare CPU p95 against used and available guest memory; classify CPU-bound versus memory-bound guests.
- Resolve the KVM node automatically when only `vps` is supplied.

## 1.2.0

- Add disk read/write IOPS, await, utilization, queue depth, and optional throughput to `zabbix_capacity`.
- Add per-VPS libvirt selection: `zabbix_capacity` accepts `vps` and reads `libvirt.qemu.agent.disk.read/write/pused`.
- Clamp percentage series to 0–100 so trend counter resets cannot produce negative utilization.

## 1.1.0

- Add `zabbix_capacity`: CPU, RAM, and busiest-filesystem comparison over 7/30/90-day windows.
- Read trends first and fall back to history per window; report source, sample count, and coverage.
- Add disk growth per day and projected days to a full filesystem.
- Support `vfs.fs.dependent.size[...,pused]` (Zabbix 7 dependent items) and available/total byte pairs.
- Add the `capacity` CLI command and capacity guidance to the skills.

## 1.0.0

- Initial read-only Zabbix audit bundle: seven tools, `Zabbix analyst` preset, `zabbix_analyst` subagent, three skills, CLI, and tests.
