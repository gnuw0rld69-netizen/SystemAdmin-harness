/**
 * Deterministic Zabbix API fixture used by tests and the example report.
 *
 * The scenario models a small but unhealthy estate: an unreachable web host,
 * an unmonitored database host, stale application data, unsupported items, a
 * filesystem projected to fill, a noisy trigger, a stale proxy, a queue
 * backlog, and failed alert delivery.
 */

/** Current time captured once per fixture instance. */
export const NOW = Math.floor(Date.now() / 1_000)

const HOUR = 3_600
const DAY = 86_400

/**
 * Build the trigger list.
 * @returns trigger rows.
 */
function triggers() {
  return [
    { triggerid: '2001', description: 'Website is down', priority: '5', value: '1', state: '0', status: '0', lastchange: String(NOW - 2 * HOUR), error: '', hosts: [{ hostid: '1001', host: 'web-02', name: 'web-02' }] },
    { triggerid: '2002', description: 'nginx: 502 responses above 5%', priority: '4', value: '1', state: '0', status: '0', lastchange: String(NOW - 4 * HOUR), error: '', hosts: [{ hostid: '1000', host: 'web-01', name: 'web-01' }] },
    { triggerid: '2003', description: 'PostgreSQL replication lag above 60s', priority: '4', value: '1', state: '0', status: '0', lastchange: String(NOW - 9 * HOUR), error: '', hosts: [{ hostid: '1002', host: 'db-01', name: 'db-01' }] },
    { triggerid: '2004', description: 'Filesystem /var is low on free space', priority: '3', value: '1', state: '0', status: '0', lastchange: String(NOW - 2 * DAY), error: '', hosts: [{ hostid: '1002', host: 'db-01', name: 'db-01' }] },
    { triggerid: '2005', description: 'Cache hit ratio is low', priority: '2', value: '1', state: '0', status: '0', lastchange: String(NOW - 30 * 60), error: '', hosts: [{ hostid: '1004', host: 'cache-01', name: 'cache-01' }] },
    { triggerid: '2006', description: 'Application version is obsolete', priority: '1', value: '1', state: '0', status: '0', lastchange: String(NOW - 10 * DAY), error: '', hosts: [{ hostid: '1006', host: 'app-02', name: 'app-02' }] },
    { triggerid: '2007', description: 'Broken trigger expression', priority: '3', value: '0', state: '1', status: '0', lastchange: String(NOW - 3 * DAY), error: 'Cannot evaluate function: item is not supported', hosts: [{ hostid: '1005', host: 'app-01', name: 'app-01' }] },
  ]
}

/**
 * Build host rows.
 * @returns host rows.
 */
function hosts() {
  const groups = {
    linux: { groupid: '10', name: 'Linux servers' },
    db: { groupid: '11', name: 'Databases' },
    cache: { groupid: '12', name: 'Cache' },
    apps: { groupid: '13', name: 'Applications' },
    access: { groupid: '14', name: 'Access' },
  }
  const template = name => [{ templateid: `9${name.length}`, name }]
  const iface = (type, available, error = '') => ({ interfaceid: `7${type}${available}`, type: String(type), main: '1', available: String(available), error, ip: '10.0.0.1', dns: '', port: '10050' })
  return [
    { hostid: '1000', host: 'web-01', name: 'web-01', status: '0', interfaces: [iface(1, 1)], hostgroups: [groups.linux], parentTemplates: template('Linux by Zabbix agent') },
    { hostid: '1001', host: 'web-02', name: 'web-02', status: '0', interfaces: [iface(1, 2, 'Get value from agent failed: connection refused')], hostgroups: [groups.linux], parentTemplates: template('Linux by Zabbix agent') },
    { hostid: '1002', host: 'db-01', name: 'db-01', status: '0', interfaces: [iface(1, 1)], hostgroups: [groups.db], parentTemplates: template('PostgreSQL by Zabbix agent') },
    { hostid: '1003', host: 'db-02', name: 'db-02', status: '1', interfaces: [iface(1, 0)], hostgroups: [groups.db], parentTemplates: [] },
    { hostid: '1004', host: 'cache-01', name: 'cache-01', status: '0', interfaces: [iface(1, 1)], hostgroups: [groups.cache], parentTemplates: template('Redis by Zabbix agent') },
    { hostid: '1005', host: 'app-01', name: 'app-01', status: '0', interfaces: [iface(1, 1)], hostgroups: [groups.apps], parentTemplates: [] },
    { hostid: '1006', host: 'app-02', name: 'app-02', status: '0', interfaces: [iface(1, 0)], hostgroups: [groups.apps], parentTemplates: template('Linux by Zabbix agent') },
    { hostid: '1007', host: 'bastion-01', name: 'bastion-01', status: '0', interfaces: [iface(1, 1)], hostgroups: [groups.access], parentTemplates: template('Linux by Zabbix agent') },
  ]
}

/**
 * Build item rows.
 * @returns item rows.
 */
function items() {
  const row = (itemid, hostid, key, name, value, lastclock, extra = {}) => ({
    itemid,
    hostid,
    key_: key,
    name,
    lastvalue: String(value),
    prevvalue: String(value),
    units: extra.units ?? '',
    value_type: String(extra.valueType ?? 0),
    state: String(extra.state ?? 0),
    error: extra.error ?? '',
    lastclock: String(lastclock),
    delay: extra.delay ?? '60s',
  })
  const now = NOW
  return [
    row('3000', '1000', 'system.cpu.util', 'CPU utilization', 45, now - 60),
    row('3001', '1000', 'vm.memory.utilization', 'Memory utilization', 62, now - 60, { units: '%' }),
    row('3002', '1000', 'vfs.fs.size[/,pused]', 'FS [/] used', 91, now - 60, { units: '%' }),
    row('3003', '1000', 'vfs.fs.inode[/,pused]', 'Inodes [/] used', 40, now - 60, { units: '%' }),
    row('3004', '1000', 'system.cpu.load[percpu,avg1]', 'Load per CPU', 1.2, now - 60),
    row('3005', '1000', 'system.uptime', 'Uptime', 120_000, now - 60, { units: 's' }),
    row('3200', '1000', 'vfs.dev.read.rate[sda]', 'sda: Disk read rate', 10, now - 60, { units: '!r/s' }),
    row('3201', '1000', 'vfs.dev.write.rate[sda]', 'sda: Disk write rate', 80, now - 60, { units: '!w/s' }),
    row('3202', '1000', 'vfs.dev.read.await[sda]', 'sda: Disk read request avg waiting time', 1.2, now - 60, { units: '!ms' }),
    row('3203', '1000', 'vfs.dev.write.await[sda]', 'sda: Disk write request avg waiting time', 2.5, now - 60, { units: '!ms' }),
    row('3204', '1000', 'vfs.dev.util[sda]', 'sda: Disk utilization', 12.5, now - 60, { units: '%' }),
    row('3205', '1000', 'vfs.dev.queue_size[sda]', 'sda: Disk average queue size', 0.3, now - 60),
    row('3206', '1000', 'vfs.dev.read.rate[sdb]', 'sdb: Disk read rate', 2, now - 60, { units: '!r/s' }),
    row('3207', '1000', 'vfs.dev.write.rate[sdb]', 'sdb: Disk write rate', 4, now - 60, { units: '!w/s' }),
    row('3300', '1000', 'libvirt.qemu.agent.cpu.usage[kvm999]', 'VPS kvm999 CPU usage', 45, now - 60, { units: '%' }),
    row('3301', '1000', 'libvirt.qemu.agent.mem.available[kvm999]', 'VPS kvm999 memory available', 4_294_967_296, now - 60, { units: 'B' }),
    row('3302', '1000', 'libvirt.qemu.agent.mem.total[kvm999]', 'VPS kvm999 memory total', 8_589_934_592, now - 60, { units: 'B' }),
    row('3303', '1000', 'libvirt.qemu.agent.mem.pusage[kvm999]', 'VPS kvm999 memory used', 50, now - 60, { units: '%' }),
    row('3304', '1000', 'libvirt.qemu.agent.disk.read[kvm999]', 'VPS kvm999 disk read', 1_048_576, now - 60, { units: 'B' }),
    row('3305', '1000', 'libvirt.qemu.agent.disk.write[kvm999]', 'VPS kvm999 disk write', 2_097_152, now - 60, { units: 'B' }),
    row('3306', '1000', 'libvirt.qemu.agent.disk.pused[kvm999]', 'VPS kvm999 disk used', 63, now - 60, { units: '%' }),
    row('3010', '1001', 'system.cpu.util', 'CPU utilization', 20, now - 3_600),
    row('3011', '1001', 'vm.memory.utilization', 'Memory utilization', 50, now - 3_600, { units: '%' }),
    row('3012', '1001', 'vfs.fs.size[/,pused]', 'FS [/] used', 70, now - 3_600, { units: '%' }),
    row('3020', '1002', 'system.cpu.util', 'CPU utilization', 30, now - 60),
    row('3021', '1002', 'vm.memory.utilization', 'Memory utilization', 92, now - 60, { units: '%' }),
    row('3022', '1002', 'vfs.fs.size[/var,pused]', 'FS [/var] used', 84, now - 60, { units: '%' }),
    row('3023', '1002', 'system.swap.size[,pused]', 'Swap used', 20, now - 60, { units: '%' }),
    row('3024', '1002', 'system.cpu.load[percpu,avg1]', 'Load per CPU', 0.8, now - 60),
    row('3030', '1004', 'system.cpu.util', 'CPU utilization', 55, now - 60),
    row('3031', '1004', 'vm.memory.utilization', 'Memory utilization', 70, now - 60, { units: '%' }),
    row('3032', '1004', 'vfs.fs.size[/,pused]', 'FS [/] used', 60, now - 60, { units: '%' }),
    row('3040', '1005', 'system.cpu.util', 'CPU utilization', 12, now - 7_200),
    row('3041', '1005', 'vm.memory.utilization', 'Memory utilization', 40, now - 7_200, { units: '%' }),
    row('3050', '1006', 'system.cpu.util', 'CPU utilization', 33, now - 60),
    row('3051', '1006', 'vm.memory.utilization', 'Memory utilization', 58, now - 60, { units: '%' }),
    row('3052', '1006', 'vfs.fs.size[/data,pused]', 'FS [/data] used', 92, now - 60, { units: '%' }),
    row('3053', '1006', 'net.if.in[eth0,errors]', 'Interface eth0 errors in', 4, now - 60),
    row('3060', '1007', 'system.cpu.util', 'CPU utilization', 5, now - 60),
    row('3061', '1007', 'vm.memory.utilization', 'Memory utilization', 30, now - 60, { units: '%' }),
    row('3062', '1007', 'vfs.fs.size[/,pused]', 'FS [/] used', 45, now - 60, { units: '%' }),
    row('3054', '1006', 'vfs.file.time[/tmp/app.lock,modify]', 'App lock mtime', 1, now - 60, { state: 1, error: 'Timeout while executing a shell script' }),
    row('3055', '1006', 'system.run[custom_check]', 'Custom check', 1, now - 60, { state: 1, error: 'Timeout while executing a shell script' }),
  ]
}

/**
 * Build the fixture consumed by the mock server.
 * @returns fixture object.
 */
export function createScenario() {
  const now = NOW
  return {
    now,
    version: '7.0.3',
    hosts: hosts(),
    triggers: triggers(),
    problems: [
      { eventid: '4001', objectid: '2001', clock: String(now - 2 * HOUR), name: 'Website is down', severity: '5', acknowledged: '0', suppressed: '0', tags: [{ tag: 'service', value: 'web' }] },
      { eventid: '4002', objectid: '2002', clock: String(now - 4 * HOUR), name: 'nginx: 502 responses above 5%', severity: '4', acknowledged: '1', suppressed: '0', tags: [] },
      { eventid: '4003', objectid: '2003', clock: String(now - 9 * HOUR), name: 'PostgreSQL replication lag above 60s', severity: '4', acknowledged: '0', suppressed: '0', tags: [{ tag: 'db', value: 'postgres' }] },
      { eventid: '4004', objectid: '2004', clock: String(now - 2 * DAY), name: 'Filesystem /var is low on free space', severity: '3', acknowledged: '0', suppressed: '0', tags: [] },
      { eventid: '4005', objectid: '2005', clock: String(now - 30 * 60), name: 'Cache hit ratio is low', severity: '2', acknowledged: '1', suppressed: '0', tags: [] },
      { eventid: '4006', objectid: '2006', clock: String(now - 10 * DAY), name: 'Application version is obsolete', severity: '1', acknowledged: '1', suppressed: '0', tags: [] },
    ],
    items: items(),
    events: [
      ...Array.from({ length: 40 }, (_, index) => ({
        eventid: String(5000 + index),
        objectid: '2005',
        clock: String(now - index * HOUR),
        severity: '2',
        name: 'Cache hit ratio is low',
        r_eventid: '0',
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        eventid: String(5100 + index),
        objectid: '2002',
        clock: String(now - (index + 1) * DAY),
        severity: '4',
        name: 'nginx: 502 responses above 5%',
        r_eventid: '0',
      })),
    ],
    proxies: [
      { proxyid: '1', host: 'proxy-a', lastaccess: String(now - 60), version: '7.0.3', state: '1' },
      { proxyid: '2', host: 'proxy-b', lastaccess: String(now - 1_200), version: '6.0.1', state: '1' },
    ],
    queue: Array.from({ length: 120 }, (_, index) => ({ itemid: String(6000 + index), nextcheck: String(now - 900 - index) })),
    maintenance: [
      { maintenanceid: '1', name: 'Cache upgrade', active_since: String(now - 3_600), active_till: String(now + 3_600), hosts: [{ hostid: '1004' }] },
      { maintenanceid: '2', name: 'Bastion patching', active_since: String(now - 7_200), active_till: String(now + 7_200), hosts: [{ hostid: '1007' }] },
    ],
    alerts: [
      { alertid: '1', clock: String(now - 600), subject: 'Website is down', status: '2', error: 'SMTP connection refused', sendto: 'oncall@example.com' },
      { alertid: '2', clock: String(now - 120), subject: 'Replication lag', status: '2', error: 'SMTP timeout', sendto: 'dba@example.com' },
    ],
    slas: [{ slaid: '1', name: 'Website availability', status: '1', period: '1' }],
    history: {
      '3000': { type: 0, series: Array.from({ length: 48 }, (_, index) => ({ clock: now - (47 - index) * HOUR, value: String(40 + Math.round(15 * Math.sin(index / 6))) })) },
      '3022': { type: 0, series: Array.from({ length: 48 }, (_, index) => ({ clock: now - (47 - index) * HOUR, value: String(80 + index * 0.1) })) },
      '3005': { type: 3, series: [{ clock: now - 60, value: '120000' }] },
    },
    trends: {
      '3000': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(40 + Math.sin(index / 8) * 4),
        value_min: String(35 + Math.sin(index / 8) * 4),
        value_max: String(45 + Math.sin(index / 8) * 4),
      })),
      '3001': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(60 + index * 0.05),
        value_min: String(55 + index * 0.05),
        value_max: String(65 + index * 0.05),
      })),
      '3002': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(80 + index * 0.05),
        value_min: String(78 + index * 0.05),
        value_max: String(82 + index * 0.05),
      })),
      '3300': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(40 + index * 0.1),
        value_min: String(20 + index * 0.05),
        value_max: String(70 + index * 0.2),
      })),
      '3301': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(4_294_967_296 - index * 1_000_000),
        value_min: String(3_294_967_296 - index * 1_000_000),
        value_max: String(5_294_967_296 - index * 1_000_000),
      })),
      '3303': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(45 + index * 0.1),
        value_min: '40',
        value_max: '60',
      })),
      '3304': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(1_048_576 + index * 10_000),
        value_min: String(524_288 + index * 5_000),
        value_max: String(2_097_152 + index * 20_000),
      })),
      '3305': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(2_097_152 + index * 20_000),
        value_min: String(1_048_576 + index * 10_000),
        value_max: String(4_194_304 + index * 40_000),
      })),
      '3306': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(60 + index * 0.05),
        value_min: '55',
        value_max: '70',
      })),
      '3200': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(10 + Math.sin(index / 9) * 2),
        value_min: String(5 + Math.sin(index / 9) * 1),
        value_max: String(25 + Math.sin(index / 9) * 3),
      })),
      '3201': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(80 + index * 0.2),
        value_min: String(40 + index * 0.1),
        value_max: String(140 + index * 0.3),
      })),
      '3202': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(1.2 + Math.sin(index / 10) * 0.2),
        value_min: '0.5',
        value_max: '3.5',
      })),
      '3203': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(2.5 + Math.sin(index / 10) * 0.3),
        value_min: '1.0',
        value_max: '6.0',
      })),
      '3204': Array.from({ length: 90 }, (_, index) => ({
        clock: now - (89 - index) * DAY,
        value_avg: String(12 + Math.sin(index / 7) * 2),
        value_min: '5',
        value_max: '30',
      })),
      '3022': Array.from({ length: 30 }, (_, index) => ({ clock: now - (29 - index) * DAY, value_avg: String(80 + index * 0.15) })),
      '3052': Array.from({ length: 30 }, (_, index) => ({ clock: now - (29 - index) * DAY, value_avg: String(80 + index * 0.6) })),
    },
  }
}
