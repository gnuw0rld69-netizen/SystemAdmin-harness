---
name: zabbix-metrics
description: Metric discovery, history reading, and interpretation for KVM/VPS, network traffic, disk I/O, CPU, memory, and custom metrics. Use when the agent needs metrics beyond the built-in capacity set or exact item ids for a history query.
whenToUse: Load before any metric-specific question, custom item lookup, or when the user asks for a metric the built-in capacity tool does not name.
---
# Metric discovery and history

The bundle ships two tools for metrics the built-in capacity tool does not name:

- `zabbix_metrics` — catalog every available item on a host or KVM/VPS, grouped by category, with exact item ids and keys.
- `zabbix_metric_history` — read history or trends for any item by exact id or key, with full statistics and coverage.

## Workflow

1. **Discover first.** Call `zabbix_metrics` with `host` or `vps`. Narrow with `query` or `category` when the catalog is large.
2. **Read by exact key.** Copy the item id or key from the catalog into `zabbix_metric_history`. Prefer `item_id` when several hosts share a key.
3. **Choose the window.** Use 24 h for a live incident, 168 h (7 d) for a weekly pattern, 720 h (30 d) for a monthly baseline, 8760 h (1 y) for a yearly trend.
4. **Choose the source.** `auto` tries trends first, then history. `history` forces raw samples; `trend` forces hourly buckets. Report which source answered.
5. **Read the statistics.** Last, average, min, max, p95, samples, and coverage. A low coverage means the window is partial, not empty.

## KVM/VPS metrics

For a libvirt guest, the item parameter is the guest id, not a separate host. The catalog resolves the KVM node automatically from the guest id.

| Key | Meaning |
| --- | --- |
| `libvirt.qemu.agent.cpu.usage[<vps>]` | guest CPU usage, percent |
| `libvirt.qemu.agent.cpu.vcpus[<vps>]` | raw vCPU count |
| `libvirt.qemu.agent.mem.available[<vps>]` | guest memory available, bytes |
| `libvirt.qemu.agent.mem.total[<vps>]` | guest memory total, bytes |
| `libvirt.qemu.agent.mem.usage[<vps>]` | guest memory used, bytes |
| `libvirt.qemu.agent.mem.pusage[<vps>]` | guest memory used, percent |
| `libvirt.qemu.agent.disk.pused[<vps>]` | guest disk used, percent |
| `libvirt.qemu.agent.disk.size[<vps>]` | guest disk size, bytes |
| `libvirt.qemu.agent.disk.used[<vps>]` | guest disk used, bytes |
| `libvirt.qemu.agent.disk.read[<vps>]` | guest disk read rate, bytes per second |
| `libvirt.qemu.agent.disk.write[<vps>]` | guest disk write rate, bytes per second |
| `libvirt.qemu.agent.bits.rx[<vps>.<nic>]` | guest network receive rate, bytes per second |
| `libvirt.qemu.agent.bits.tx[<vps>.<nic>]` | guest network transmit rate, bytes per second |
| `libvirt.qemu.agent.status[<vps>]` | guest agent status (1 = running) |
| `libvirt.kvm.domain.status[<vps>]` | libvirt domain state string |
| `libvirt.qemu.os.name[<vps>]` | guest operating-system name |

## Network traffic

Traffic rate is bytes per second. Compare RX and TX separately; a saturated link shows high rates in both directions. The tool does not know the link capacity, so it reports volume without claiming saturation unless the rate itself is high.

## Disk I/O

- `vfs.dev.read.rate[<dev>]` / `write.rate` — IOPS.
- `vfs.dev.read.await` / `write.await` — latency in milliseconds.
- `vfs.dev.util` — device utilization, percent.
- `vfs.dev.queue_size` — average queue depth.
- `vfs.dev.read.bytes.rate` / `write.bytes.rate` — throughput, bytes per second.

Read IOPS together with await and utilization: high IOPS alone is workload, high await or utilization is saturation.

## Custom metrics

Any item key works: `node.metrics.*`, `prometheus.*`, `vfs.fs.*`, `vm.memory.*`, application-specific keys, and log items. The tool returns exact item ids so the agent can follow up with `zabbix_metric_history` without guessing.

## Safety

All reads are read-only. No metric is created, updated, or deleted. The tool does not change the host, the agent, or the Zabbix configuration.
