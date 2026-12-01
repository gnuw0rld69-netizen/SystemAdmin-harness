---
name: zabbix-analysis
description: End-to-end Zabbix monitoring audit and recommendation workflow. Use when asked to assess Zabbix health, explain alerts, find monitoring gaps, or produce remediation priorities.
whenToUse: Load before any multi-host Zabbix audit, before writing a monitoring report, or when the user asks why monitoring is noisy, blind, or unreliable.
---
# Zabbix monitoring audit

This skill turns Zabbix data into an evidence-backed assessment and a prioritized action plan. Load `zabbix-objects` when you need field-level API semantics; load `server-health` when the question moves from monitoring to the operating system itself.

## Non-negotiable rules

1. **Read-only.** Never acknowledge problems, create maintenance, edit triggers, or change configuration. Recommend the change and how to verify it.
2. **Evidence over opinion.** Every finding cites host names, problem names, item keys, or counts. If a section failed to load, say so and do not score it as healthy.
3. **Observed vs inferred.** Mark causal explanations as hypotheses until a second data point confirms them.
4. **Time is explicit.** Report ages and timestamps. "Recently" is not evidence.
5. **One scope at a time.** Start with the requested host or group; do not silently widen to the whole instance.
6. **Safety of recommendations.** Prefer reversible steps, name the blast radius, and never recommend deleting history, hosts, or triggers as the first response.

## Workflow

### 1. Establish scope and access
Ask only when the target is genuinely ambiguous. Otherwise:
- whole instance → `zabbix_analyze` with `scope: "instance"`;
- one group or host → `scope: "group"` or `"host"` with `target`.
Confirm the returned Zabbix version. Versions below 6.0 lack some coverage signals; say so instead of inventing them.

### 2. Read the overview
Call `zabbix_overview`. Record: host count (monitored/unmonitored), agent availability, open problems by severity, unacknowledged count, maintenance hosts, stale proxies, queue depth. If the queue is deep or agents are down, fix data collection before interpreting anything else: every downstream number is suspect.

### 3. Run the scored audit
Call `zabbix_analyze` for the scope. Use `window_days: 7` by default; widen to 30 for capacity questions, narrow to 1 for a live incident.
Read `score.categories`:
- **Incidents** — active user impact. Highest weight: do not spend the first paragraph on disk trends when a disaster is open.
- **Availability** — can data reach Zabbix at all (agents, proxies, queue).
- **Coverage** — does the monitored estate actually collect and alert (templates, items, unsupported, stale).
- **Capacity** — headroom on CPU, memory, filesystems, inodes.
- **Alerting** — can Zabbix tell a human (delivery failures, noisy triggers, broken expressions).

A high total with a low category is not "healthy"; name the weak category.

### 4. Verify the strongest finding
For the top finding, inspect the raw objects before recommending:
- host problems → `zabbix_problems` with `host` and `unacknowledged_only`;
- one host → `zabbix_host`;
- a metric or trend → `zabbix_history` (use 168 h for a weekly pattern);
- a VPS/server capacity question → `zabbix_capacity` with `periods: [7, 30, 90]`; it reports coverage, p95 peaks, change per day, disk read/write IOPS and await, device utilization, and a disk forecast;
- anything else → `zabbix_api` with a read-only `.get` method.

Cross-check at least one number from the report against a raw call. If they disagree, report the discrepancy rather than picking the convenient one.

### 5. Build the action plan
Order by user impact and reversibility, not by category order:

- **P0 — now (minutes).** Active outage, disaster/high problem without an owner, monitoring blind on a critical host, disk at 90%+.
- **P1 — this week.** Agent/proxy outage, failed alert delivery, filesystem above 80%, unsupported items above 5%, unacknowledged warning+ problems.
- **P2 — this month.** Coverage gaps, noisy triggers, capacity forecasts under 30 days, stale low-priority items.
- **P3 — backlog.** Hygiene: unmonitored hosts, orphan templates, maintenance clean-up, tuning.

Each action must state: what to change, on which hosts, why it matters, the exact verification, and rollback or blast radius when the change is risky. Deduplicate: one action may close several findings.

### 6. Write the answer
Use the user's language. Structure:

```
Score: NN/100 (grade) — one sentence on the dominant risk
What is happening: 3–6 bullets with evidence (host, problem, age)
What I recommend: P0 → P3 actions, each with a verification line
What I could not verify: failed sections, truncation, permissions
```

For a durable report, call `zabbix_report`; it writes the full Markdown file and returns the path. Do not paste a 15 KB report into chat.

## Diagnostic playbooks

### Agents unavailable
Check: agent interface error text, whether one proxy or one subnet explains all failures, whether the hosts rebooted. Verify with `zabbix_get -s <host> -k agent.ping` from the server/proxy. Do not blame the network until the agent service and port 10050 are confirmed.

### Queue backlog
Check: queue length and oldest delay, proxy health, database load, poller/preprocessor saturation. A queue over 500 or older than 15 minutes is an incident: alerts are delayed even if every trigger is correct.

### Stale or never-received items
Separate three cases: host silent (agent/proxy), item unsupported (credentials, OID, timeout), and item interval slower than the check. A host with items that never received data is usually a broken key or a missing dependency, not a network issue.

### Noisy triggers
Count problems per trigger over the window. Look for a tight threshold, a missing hysteresis, a dependency that should suppress children, or a flapping link. Recommend expression changes with the exact new condition, not "tune the trigger".

### VPS and server capacity
Use `zabbix_capacity` instead of stacking three `zabbix_history` calls. Read the 7/30/90 comparison together: a rising 7-day average with a flat 90-day average means a recent change, while a flat 7-day average with a high 90-day p95 means recurring bursts. Check disk read/write IOPS together with await and utilization: high IOPS alone is workload, high await or utilization is saturation. On a KVM node, pass `vps` to select one libvirt guest (or omit `host` and pass only `vps`); the tool compares that guest's `libvirt.qemu.agent.cpu.usage` with `mem.available`/`mem.pusage` and reads `libvirt.qemu.agent.disk.read/write` for I/O. Without `vps`, the busiest guest is used as a fallback. Treat a window below 50% coverage as partial. For disks, trust the forecast only when the long-window coverage is high; a one-off cleanup can invert a positive slope.

### Disk growth
Use `zabbix_history` on `vfs.fs.size[<mount>,pused]` for 30 days, or `zabbix_capacity` for a 7/30/90 view. A linear slope gives days-to-full. Distinguish log growth (cleanup), database growth (capacity plan), and one-off artifacts (delete with owner approval).

### Memory pressure
Check swap, OOM events, cache vs anonymous memory, and container limits. High cache is not a leak; rising anonymous memory with stable traffic is.

### Failed alerts
Fix delivery before tuning triggers. Test the media type, inspect the failure reason, and confirm the action condition matches the severity and host group.

## Scoring interpretation

| Score | Meaning | Expected response |
| --- | --- | --- |
| 90–100 | Healthy | Keep the current review cadence |
| 80–89 | Good with gaps | Close P1 items this week |
| 70–79 | Degraded | Named owner and dated plan required |
| 55–69 | At risk | Treat as an incident-prevention project |
| <55 | Critical | Stabilize monitoring first, then the estate |

Do not average away a P0. A 95 with one unowned disaster problem is still an emergency.

## Quality bar

- No finding without a host, object, or count behind it.
- No recommendation without a verification step.
- No claim about a section that failed to load.
- No more than 12 recommendations; merge related ones.
- Explicitly list truncation and permission limits.
