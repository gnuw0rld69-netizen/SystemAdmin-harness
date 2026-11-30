# Changelog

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
