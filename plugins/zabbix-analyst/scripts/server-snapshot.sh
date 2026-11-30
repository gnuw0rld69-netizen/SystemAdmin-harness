#!/usr/bin/env bash
# Read-only Linux server snapshot for the server-health skill.
#
# Usage: bash server-snapshot.sh > /tmp/server-snapshot.md
# The script never writes to the system, restarts services, or deletes files.

set -u

section() { printf '\n## %s\n\n' "$1"; }
block() {
  printf '```\n'
  "$@" 2>/dev/null || printf '(command failed or unavailable)\n'
  printf '```\n'
}
kv() {
  printf -- '- %s: `%s`\n' "$1" "$2"
}

printf '# Server snapshot: %s\n\n' "$(hostname 2>/dev/null || echo unknown)"
printf -- '- Generated: `%s`\n' "$(date -Is 2>/dev/null || date)"
kv "Kernel" "$(uname -srm 2>/dev/null || echo unknown)"
kv "Uptime" "$(uptime -p 2>/dev/null || uptime 2>/dev/null || echo unknown)"
if [ -r /sys/class/dmi/id/product_name ]; then
  kv "Product" "$(cat /sys/class/dmi/id/product_name)"
fi
if command -v systemd-detect-virt >/dev/null 2>&1; then
  kv "Virtualization" "$(systemd-detect-virt 2>/dev/null || echo none)"
fi
kv "CPU count" "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo unknown)"
kv "Reboot required" "$([ -f /var/run/reboot-required ] && echo yes || echo no)"

section "Load and CPU"
block cat /proc/loadavg
if command -v mpstat >/dev/null 2>&1; then
  block mpstat 1 2
elif command -v vmstat >/dev/null 2>&1; then
  block vmstat 1 2
else
  block cat /proc/stat
fi

section "Memory and swap"
if command -v free >/dev/null 2>&1; then
  block free -h
fi
block cat /proc/meminfo
if command -v vmstat >/dev/null 2>&1; then
  block sh -c 'vmstat 1 2 | tail -1'
fi

section "Filesystems"
block df -hPT
block df -iPT
printf '\n### Largest directories\n\n'
for path in /var/log /var/lib /var/cache /home /opt /srv; do
  [ -d "$path" ] || continue
  printf -- '- `%s`: `%s`\n' "$path" "$(du -x -sh "$path" 2>/dev/null | awk '{print $1}' | head -1)"
done

section "Top processes by CPU"
block sh -c "ps aux --sort=-%cpu 2>/dev/null | head -12"

section "Top processes by memory"
block sh -c "ps aux --sort=-%mem 2>/dev/null | head -12"

section "Network"
if command -v ip >/dev/null 2>&1; then
  block ip -s link
else
  block ifconfig
fi
if command -v ss >/dev/null 2>&1; then
  block sh -c "ss -s; echo; ss -lntup 2>/dev/null | head -40"
else
  block netstat -lntup
fi

section "Services"
if command -v systemctl >/dev/null 2>&1; then
  block systemctl --failed --no-pager
  printf -- '- Running units: `%s`\n' "$(systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | wc -l | tr -d ' ')"
else
  printf 'systemctl is not available on this host.\n'
fi

section "Recent errors"
if command -v journalctl >/dev/null 2>&1; then
  block sh -c "journalctl -p err -S -1h --no-pager 2>/dev/null | tail -40"
  block sh -c "journalctl -k -S -24h --no-pager 2>/dev/null | tail -30"
else
  printf 'journalctl is not available on this host.\n'
fi

section "Time"
if command -v timedatectl >/dev/null 2>&1; then
  block timedatectl
else
  block date -Is
fi

printf '\n---\nSnapshot complete. Treat every line as a point-in-time observation, not a trend.\n'
