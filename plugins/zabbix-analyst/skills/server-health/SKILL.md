---
name: server-health
description: Operating-system health analysis for Linux servers and the mapping between host symptoms and Zabbix monitoring. Use when a Zabbix finding needs host-level confirmation or the user asks to analyze a server's state.
whenToUse: Load after a Zabbix audit identifies a host-level problem, or when diagnosing CPU, memory, disk, network, service, or time issues on a Linux host you can inspect.
---
# Server health analysis

Zabbix tells you what the monitoring sees. This skill closes the gap between a red trigger and the state of the host. It applies to Linux servers reachable through the shell tool; for network devices, stay in `zabbix-objects` and SNMP data.

## Evidence order

Prefer data that is already collected and timestamped:

1. **Zabbix items** — `zabbix_host`, `zabbix_history`, and `zabbix_capacity` give trends and cross-host comparison. For a VPS, run `zabbix_capacity` with 7/30/90 days before touching the host: it separates recent pressure from a long-running baseline and reports how much history actually exists.
2. **Host shell** — `/proc`, `df`, `ss`, `systemctl`, `journalctl` give the current cause.
3. **Logs and process state** — only after the resource is confirmed saturated.

Never present a shell snapshot as a trend. One `df -h` is a point; `zabbix_history` over 7 days is a trend.

## Snapshot

The bundle ships `scripts/server-snapshot.sh`. Copy it to the host and run:

```sh
bash server-snapshot.sh > /tmp/server-snapshot.md
```

It prints a Markdown report with: identity and uptime, load and CPU, memory and swap, filesystems and inodes, top processes, network interfaces and listeners, failed units, recent kernel and journal errors, and time synchronization. It is read-only and makes no changes.

If the script is unavailable, run the equivalent checks directly, one block at a time, and keep raw output bounded with `head`.

## Layer checks and thresholds

### CPU
- Load per CPU above 1.5 at normal traffic means queuing; above 2 is saturation.
- Distinguish user, system, iowait, and steal. High iowait is a storage problem, not a CPU problem; high steal is a noisy hypervisor neighbour.
- A single process pegged at 100% for hours is a bug or a runaway job, not a capacity plan.

### Memory
- `MemAvailable` is the number to trust; `free` reports cache as used.
- Swap-in/out activity (`si`/`so` in `vmstat`) matters more than swap occupancy.
- Rising anonymous memory with flat traffic suggests a leak; growing page cache is normal.
- Check the OOM killer: `journalctl -k | grep -i -E 'oom|killed process'`.

### Disk and inodes
- Use `df -h` for space and `df -i` for inodes; both can exhaust independently.
- Find growth with `du -x -h --max-depth=2 / | sort -h | tail`.
- Deleted-but-open files keep space: `lsof +L1`.
- Check the filesystem type and mount options before recommending a resize; XFS grows online, ext4 usually grows online, shrinking is rarely safe.
- A full `/var` or `/` stops logging and can stop services before it stops the application.

### Network
- `ss -s` and `ss -lntp` for sockets and listeners; `ip -s link` for errors and drops.
- A rising error or drop counter points at the link, duplex, or a saturated NIC.
- For latency, measure with `ping`, `mtr`, or the application's own timing; do not infer from Zabbix alone.

### Services and logs
- `systemctl --failed` lists failed units; inspect the unit and its journal, not just the state.
- `journalctl -p err -S -1h` for recent errors; bound the output.
- Check the service's dependencies: database, DNS, certificate expiry, and disk space.

### Time
- Clock drift breaks TLS, Kerberos, logs, and Zabbix timestamps. Check `timedatectl` and the NTP/chrony source.
- A host that just rebooted (`system.uptime` low) explains missing history and should be correlated with change records.

## Correlating with Zabbix

| Zabbix symptom | First host checks |
| --- | --- |
| CPU high | top, load, iowait, steal, run queue |
| Memory high | MemAvailable, swap activity, OOM log, top RSS |
| Disk high | df -h, df -i, du, deleted-open files |
| Agent unavailable | service, port 10050, firewall, Server/ServerActive |
| Item unsupported | command exists, permissions, OID/credential, timeout |
| Host silent | agent, proxy, clock, recent reboot |
| Network errors | ip -s link, ethtool, switch port counters |

## Recommendation pattern

For each host-level finding, write:

1. **Observation** — the measured value and interval.
2. **Impact** — what stops working at the next threshold.
3. **Action** — the smallest reversible change; name the file, unit, or mount.
4. **Verification** — the command or Zabbix item that proves recovery.
5. **Rollback** — how to undo the change when it makes things worse.

Example: "web-01 /var is 91% used, growing 1.2%/day. Impact: syslog and nginx buffers fail before the app. Action: rotate `/var/log/nginx/*.log` with `logrotate -f`, then archive old journals with `journalctl --vacuum-time=14d`. Verify: `df -h /var` below 80% and `vfs.fs.size[/var,pused]` trend flat. Rollback: none needed; archived logs remain under `/var/log/archive`."

## Safety

- Read-only by default. A restart, package update, or deletion needs explicit user approval and a stated blast radius.
- Never run `rm -rf`, `mkfs`, `dd`, or a package upgrade as a diagnostic.
- Do not modify the Zabbix agent configuration just to make an item work; first confirm the metric is correct and the permission is intended.
- When the host is a production database or hypervisor, ask before any change that touches storage or networking.

## Answer shape

```
Host: <name> (<role>)
Confirmed: <measurement + time>
Cause: <evidence, or "hypothesis" with the next check>
Impact: <what fails next>
Action: <smallest reversible step>
Verify: <command or item>
Limits: <what could not be checked>
```
