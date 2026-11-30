> Example produced by the bundled test fixture, not from a real Zabbix server.
> Host names, problems, and metrics below are synthetic. The structure, scoring, and
> recommendation format are exactly what `zabbix_report` writes.

# Zabbix health assessment: 47/100 (F)

**Scope:** whole instance · **Zabbix:** 7.0.3 · **Window:** 7 day(s) · **Generated:** 2026-11-30 23:36

| Category | Score | Weight | Deduction |
| --- | --- | --- | --- |
| Incidents | 26/100 | 30% | -74 |
| Availability | 51/100 | 20% | -49 |
| Coverage | 62/100 | 20% | -38 |
| Capacity | 38/100 | 15% | -62 |
| Alerting | 72/100 | 15% | -28 |

## Key numbers

| Area | Value |
| --- | --- |
| Hosts | 8 total · 7 monitored · 1 unmonitored |
| Agents | 5 available · 1 unavailable · 2 unknown |
| Open problems | 6 total · 3 unacknowledged warning+ |
| Problems by severity | 1 disaster · 2 high · 1 average · 1 warning · 1 info |
| Coverage | 36 items · 2 unsupported · 5 stale |
| Alerting | 2 failed alerts · 1 noisy triggers · 120 queued items |
| Maintenance | 2 host(s) in maintenance · 1 stale proxy(ies) |

## Findings

### 1. CRITICAL — 1 open disaster problem(s)

Disaster-severity problems are active now and should be owned before any other work.

Evidence:
- Website is down (2h 0m)

Action: **Resolve or explicitly own every disaster problem**
Verification: No unacknowledged disaster problems remain; acknowledged ones have a named owner.

### 2. CRITICAL — 2 filesystem(s) are at or above 90% used

Filesystems near full can stop services, corrupt databases, and prevent logging.

Evidence:
- web-01:/ 91.0%
- app-02:/data 92.0%

Action: **Free filesystem space on critical hosts**
Verification: Filesystem usage is below 80% or a capacity plan with a date owns the difference.

### 3. HIGH — 1 host(s) not reachable by Zabbix agent

The agent interface reports unavailable. Metrics, triggers, and problem correlation for these hosts are missing.

Evidence:
- web-02: Get value from agent failed: connection refused

Action: **Restore Zabbix agent connectivity on 1 host(s)**
Verification: Every agent interface reports available and agent.ping returns 1.

### 4. HIGH — 2 open high-severity problem(s)

High-severity problems degrade service or leave no headroom; they need a same-day owner.

Evidence:
- nginx: 502 responses above 5% (4h 0m)
- PostgreSQL replication lag above 60s (9h 0m)

Action: **Assign and work the open high-severity problems**
Verification: Every high problem has an acknowledgement with an owner and a next action.

### 5. HIGH — 2 item(s) are unsupported (5.6% of collected items)

Unsupported items silently reduce coverage and often indicate expired credentials, missing OIDs, or timeouts.

Evidence:
- 2× Timeout while executing a shell script

Action: **Resolve unsupported item errors**
Verification: Unsupported items fall below 1% of collected items and the top error no longer occurs.

### 6. HIGH — 1 Zabbix proxy(ies) have not checked in for 5 minutes

Hosts behind an unavailable proxy stop reporting and their triggers may flap or stay stale.

Evidence:
- proxy-b: last access 20m ago

Action: **Restore Zabbix proxy connectivity**
Verification: Proxy last-access time is under one minute and queued values drain.

### 7. HIGH — 3 warning-or-higher problem(s) are unacknowledged

No responder has claimed these problems, so ownership and escalation are unclear.

Evidence:
- DIS Website is down (2h 0m)
- HIGH PostgreSQL replication lag above 60s (9h 0m)
- AVG Filesystem /var is low on free space (2d 0h)

Action: **Acknowledge and assign active problems**
Verification: No warning-or-higher problem stays unacknowledged for more than 15 minutes.

### 8. HIGH — 1 filesystem(s) will fill within 14 days at the current growth rate

The 30-day trend projects the filesystem reaching 100% before the next capacity review.

Evidence:
- app-02:/data 92.0% → full in ~13d

Action: **Prevent projected filesystem exhaustion**
Verification: The 7-day trend is flat or negative and projected days-to-full exceeds 30.

### 9. HIGH — 1 host(s) use 90% or more memory

High memory pressure triggers swapping, OOM kills, and latency spikes.

Evidence:
- db-01 92.0%

Action: **Reduce memory pressure on saturated hosts**
Verification: Memory utilization stays below 85% during peak load for a week.

### 10. HIGH — 2 alert(s) failed to deliver in the last 24 hours

Notification delivery is the last hop of monitoring; a failure here means nobody was told.

Evidence:
- 1× SMTP connection refused
- 1× SMTP timeout

Action: **Repair alert delivery**
Verification: A test alert reaches the responder and no new failed alerts appear for 24 hours.

### 11. HIGH — 1 filesystem(s) are between 80% and 90% used

Warning-level capacity leaves little room for logs, snapshots, or a failed cleanup.

Evidence:
- db-01:/var 84.0%

Action: **Plan capacity for filesystems above 80%**
Verification: A dated cleanup or expansion plan exists for each filesystem above 80%.

### 12. HIGH — 1 monitored host(s) have no linked template

Hosts without templates usually have no standard item, trigger, or discovery coverage.

Evidence:
- app-01

Action: **Link monitoring templates to uncovered hosts**
Verification: Every monitored host reports at least one supported item from its template.

### 13. MEDIUM — Some hosts or items stopped reporting

Detected 5 stale item(s), 0 item(s) that never received data, and 1 host(s) with no update in the last hour.

Evidence:
- silent: app-01
- stale items: 5

Action: **Restore freshness for stale hosts and items**
Verification: No monitored host is silent for more than one hour and stale items keep falling.

### 14. MEDIUM — Zabbix queue holds 120 delayed item(s)

The oldest delayed item is 16m late. A growing queue means data loss or delayed alerting.

Evidence:
- Oldest nextcheck: 2026-11-30 23:19 (16m ago)
- Queue size: 120 item(s)

Action: **Drain the Zabbix item queue**
Verification: Queue length is below 10 and the oldest delayed item is under two minutes late.

### 15. MEDIUM — 1 enabled trigger(s) have expression errors

A trigger with an expression error cannot fire, so its condition is unmonitored.

Evidence:
- Broken trigger expression: Cannot evaluate function: item is not supported

Action: **Fix broken trigger expressions**
Verification: No enabled trigger reports an expression error.

### 16. MEDIUM — 1 problem(s) have been open for more than 7 days

Long-lived problems train responders to ignore the problem list and hide new incidents.

Evidence:
- Application version is obsolete (10d 0h)

Action: **Triage long-lived problems**
Verification: No problem remains open beyond its agreed review date without an owner.

### 17. MEDIUM — 1 trigger(s) produced repeated problems in the last 7 day(s)

Repeated problem events indicate a threshold that is too tight, a flapping dependency, or missing hysteresis.

Evidence:
- 40× Cache hit ratio is low

Action: **Tune or suppress noisy triggers**
Verification: No trigger produces more than two problems per day without a documented reason.

### 18. MEDIUM — 1 host(s) are not monitored

Unmonitored hosts are invisible: no items, triggers, or problems are produced for them.

Evidence:
- db-02

Action: **Enable or retire unmonitored hosts**
Verification: No host is left in the unmonitored state without a documented reason.

### 19. LOW — 2 of 8 host(s) are in active maintenance

A large maintenance share can hide real incidents and is often left behind after planned work.

Evidence:
- Cache upgrade (until 2026-12-01 00:36)
- Bastion patching (until 2026-12-01 01:36)

Action: **Review active maintenance windows**
Verification: Every active maintenance window has an owner, a reason, and an end time.

### 20. LOW — 1 host(s) report network errors or drops

Interface errors point to bad links, duplex mismatches, or saturated NICs.

Evidence:
- app-02: eth0 errors=4

Action: **Investigate network errors and drops**
Verification: Interface error counters stop increasing over a 24-hour window.

## Action plan

1. **P0 — Resolve or explicitly own every disaster problem**
   Why: Disaster problems represent active user-visible outages or imminent data loss.
   - [ ] Open each disaster problem and confirm the affected host, trigger, and start time in Zabbix.
   - [ ] Acknowledge it with an owner and a short diagnosis, then fix the underlying cause or restore service.
   - [ ] Record the incident reference in the acknowledgement message so the next responder can follow it.
   - [ ] Close the problem only after the trigger returns to OK for a full evaluation interval.
   - Verify: No unacknowledged disaster problems remain; acknowledged ones have a named owner.

2. **P0 — Free filesystem space on critical hosts**
   Why: Disk exhaustion is one of the fastest ways to turn a healthy service into an outage.
   - [ ] Find the largest consumers with du -x -h --max-depth=2 <mount> | sort -h.
   - [ ] Clear rotated logs, package caches, and old backups; do not delete active data files.
   - [ ] Move data or resize the volume when the growth is legitimate.
   - [ ] Verify free space with df -h and confirm the Zabbix trigger returns to OK.
   - Verify: Filesystem usage is below 80% or a capacity plan with a date owns the difference.

3. **P1 — Restore Zabbix agent connectivity on 1 host(s)**
   Why: Unreachable agents hide incidents and capacity trends on the affected hosts.
   - [ ] Check the agent service on each affected host (systemctl status zabbix-agent2) and restart it when stopped.
   - [ ] Verify TCP 10050 from the Zabbix server or proxy and that Server/ServerActive in the agent configuration name the correct endpoint.
   - [ ] Run zabbix_get -s <host> -k agent.ping from the Zabbix server to confirm reachability.
   - [ ] Confirm the interface shows Available in Monitoring → Hosts and no new agent-unavailable events appear.
   - Verify: Every agent interface reports available and agent.ping returns 1.

4. **P1 — Assign and work the open high-severity problems**
   Why: Unassigned high problems tend to age into outages and duplicate alerts.
   - [ ] Group the high problems by host and trigger to find shared root causes.
   - [ ] Acknowledge each with an owner and either fix it or create a tracked task.
   - [ ] Suppress only duplicates with a documented dependency, never to hide the primary problem.
   - Verify: Every high problem has an acknowledgement with an owner and a next action.

5. **P1 — Resolve unsupported item errors**
   Why: Unsupported items are coverage that exists on paper but produces no data.
   - [ ] Open Monitoring → Latest data → Unsupported items and group errors by cause.
   - [ ] Fix the dominant cause first: credentials, OID availability, command timeout, or a missing dependency.
   - [ ] After the fix, run "Check now" and confirm the item becomes supported.
   - Verify: Unsupported items fall below 1% of collected items and the top error no longer occurs.

6. **P1 — Restore Zabbix proxy connectivity**
   Why: A proxy outage silently removes monitoring for every host it serves.
   - [ ] Check the proxy service and its log on the proxy host.
   - [ ] Verify proxy-to-server TCP 10051 connectivity and the Server address in the proxy configuration.
   - [ ] Confirm the proxy version matches the server and appears active in Administration → Proxies.
   - Verify: Proxy last-access time is under one minute and queued values drain.

7. **P1 — Acknowledge and assign active problems**
   Why: Acknowledgement is the only signal that a human owns an alert.
   - [ ] Acknowledge each problem with a concise message that names the owner and the next check.
   - [ ] Escalate anything older than 30 minutes that has no owner through the on-call path.
   - [ ] Review whether missing escalation is caused by media types, user groups, or action conditions.
   - Verify: No warning-or-higher problem stays unacknowledged for more than 15 minutes.

8. **P1 — Prevent projected filesystem exhaustion**
   Why: A dated projection turns capacity work into planned maintenance instead of an outage.
   - [ ] Confirm the growth source: logs, database, backups, or user data.
   - [ ] Free or archive the expected growth before the projected date.
   - [ ] Expand the volume when growth is legitimate, then confirm the trend flattens.
   - Verify: The 7-day trend is flat or negative and projected days-to-full exceeds 30.

9. **P1 — Reduce memory pressure on saturated hosts**
   Why: Memory exhaustion is often invisible until the OOM killer terminates the busiest service.
   - [ ] Identify the top consumers with ps aux --sort=-rss | head and correlate with the deployment.
   - [ ] Check for a leak, unbounded cache, or a container limit that is too low.
   - [ ] Add memory or set a right-sized limit; do not rely on swap for production workloads.
   - Verify: Memory utilization stays below 85% during peak load for a week.

10. **P1 — Repair alert delivery**
   Why: A silent notification path makes every trigger above it useless.
   - [ ] Open Alerts → Failed alerts and group errors by media type.
   - [ ] Test the media type with a manual test message from Users → Media.
   - [ ] Fix SMTP, webhook, or token configuration and confirm a retry succeeds.
   - Verify: A test alert reaches the responder and no new failed alerts appear for 24 hours.

11. **P1 — Plan capacity for filesystems above 80%**
   Why: Growth is easier to absorb before the filesystem is full.
   - [ ] Review the 30-day usage trend and confirm whether growth is linear or a one-off.
   - [ ] Schedule cleanup or expansion before the projected 90% date.
   - [ ] Keep at least 15% free for database and log headroom.
   - Verify: A dated cleanup or expansion plan exists for each filesystem above 80%.

12. **P1 — Link monitoring templates to uncovered hosts**
   Why: Templates provide the baseline checks and triggers that make a host observable.
   - [ ] Choose the template that matches the operating system or device class.
   - [ ] Link it in Host → Templates, then run discovery and wait for the first data.
   - [ ] Confirm that items, triggers, and graphs are created and that unsupported items stay near zero.
   - Verify: Every monitored host reports at least one supported item from its template.

13. **P2 — Restore freshness for stale hosts and items**
   Why: Stale data produces false OK states and masks real incidents.
   - [ ] Identify whether the host, proxy, or individual item is stale, starting with hosts that are completely silent.
   - [ ] Check the agent or SNMP endpoint, the update interval, and recent configuration changes.
   - [ ] For intentionally slow items, align the trigger "no data" interval with the real update cadence.
   - [ ] Verify lastclock advances for the affected items after the fix.
   - Verify: No monitored host is silent for more than one hour and stale items keep falling.

14. **P2 — Drain the Zabbix item queue**
   Why: Delayed checks delay every alert that depends on them.
   - [ ] Inspect Reports → Queue for the affected item types and proxies.
   - [ ] Check Zabbix server and database load, then raise poller/preprocessing workers only when CPU and DB latency allow it.
   - [ ] Temporarily disable non-critical high-frequency items while the backlog drains.
   - [ ] Recheck queue length after 15 minutes and confirm it returns near zero.
   - Verify: Queue length is below 10 and the oldest delayed item is under two minutes late.

15. **P2 — Fix broken trigger expressions**
   Why: A broken trigger looks enabled but never alerts.
   - [ ] Open each trigger and read the expression error in the configuration form.
   - [ ] Fix missing items, unsupported functions, or invalid macro references.
   - [ ] Re-test the expression and confirm the trigger state is OK, not unknown.
   - Verify: No enabled trigger reports an expression error.

16. **P2 — Triage long-lived problems**
   Why: Permanent red entries destroy the signal value of the problem list.
   - [ ] Decide for each problem: fix it, convert it to a maintenance window, or retire the trigger.
   - [ ] When the condition is acceptable, replace the trigger with a documented threshold or dependency.
   - [ ] Add a review date to the acknowledgement so the decision is revisited.
   - Verify: No problem remains open beyond its agreed review date without an owner.

17. **P2 — Tune or suppress noisy triggers**
   Why: Alert fatigue is the main reason real incidents are missed.
   - [ ] Review the trigger expression and the event timeline for the noisiest entries.
   - [ ] Add hysteresis, a longer evaluation window, or a dependency on the real root-cause trigger.
   - [ ] Use maintenance windows only for planned work; document them with an expiry.
   - [ ] Confirm the event rate falls in the next 7-day window.
   - Verify: No trigger produces more than two problems per day without a documented reason.

18. **P2 — Enable or retire unmonitored hosts**
   Why: Every unmonitored host is a blind spot that looks intentional in the inventory.
   - [ ] Decide whether each host is still in service.
   - [ ] For live hosts, set status to Monitored, link the correct template, and confirm items appear.
   - [ ] For retired hosts, delete or disable them and remove stale DNS or inventory entries.
   - Verify: No host is left in the unmonitored state without a documented reason.

## Host inventory

| Host | Status | Maint. | Probs | Max sev | CPU | Mem | Top disk | Stale | Unsupp. |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| web-01 | monitored | no | 1 | high | 45% | 62% | / 91% | 0 | 0 |
| web-02 | monitored | no | 1 | disaster | 20% | 50% | / 70% | 3 | 0 |
| db-01 | monitored | no | 2 | high | 30% | 92% | /var 84% | 0 | 0 |
| db-02 | unmonitored | no | 0 | not classified | n/a | n/a | n/a | 0 | 0 |
| cache-01 | monitored | yes | 1 | warning | 55% | 70% | / 60% | 0 | 0 |
| app-01 | monitored | no | 0 | not classified | 12% | 40% | n/a | 2 | 0 |
| app-02 | monitored | no | 1 | information | 33% | 58% | /data 92% | 0 | 2 |
| bastion-01 | monitored | yes | 0 | not classified | 5% | 30% | / 45% | 0 | 0 |

## Scope and limits

- Analyzed 32 API call(s) in 24 ms; 44 problem events and 36 items were inspected.
- Times are local to the Harness host; Zabbix stores them in UTC.
