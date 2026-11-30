/**
 * Shared constants for the Zabbix analyst bundle.
 *
 * Severity, availability, and status values mirror the Zabbix database
 * enumerations. Keeping them in one module prevents every renderer and rule
 * from repeating magic numbers.
 */

/** Human-readable severity labels indexed by Zabbix problem severity. */
export const SEVERITY_NAMES = [
  'not classified',
  'information',
  'warning',
  'average',
  'high',
  'disaster',
]

/** Short severity labels for compact tables. */
export const SEVERITY_SHORT = ['NC', 'INFO', 'WARN', 'AVG', 'HIGH', 'DIS']

/** Interface availability values returned by `host.get`. */
export const AVAILABILITY = {
  0: 'unknown',
  1: 'available',
  2: 'unavailable',
}

/** Interface type values returned by `host.get`. */
export const INTERFACE_TYPES = {
  1: 'agent',
  2: 'SNMP',
  3: 'IPMI',
  4: 'JMX',
}

/** Item value types; selects the `history.get` history field. */
export const VALUE_TYPES = {
  0: 'float',
  1: 'character',
  2: 'log',
  3: 'unsigned',
  4: 'text',
}

/** Methods the generic `zabbix_api` tool may call. */
export const READ_ONLY_METHOD_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/

/** Methods that are reads but do not end in `.get`. */
export const EXTRA_READ_METHODS = new Set([
  'apiinfo.version',
  'sla.getsli',
])

/** Keys whose values must never appear in logs, errors, or tool output. */
export const SECRET_KEYS = ['token', 'password', 'auth', 'sessionid', 'apikey']

/** Default cooperative request timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 60_000

/** Hard ceiling accepted from configuration. */
export const MAX_TIMEOUT_MS = 120_000

/** Default number of hosts resolved for a whole-instance audit. */
export const DEFAULT_MAX_HOSTS = 2_000

/** Default number of items read for freshness and coverage statistics. */
export const DEFAULT_MAX_ITEMS = 50_000

/** Default number of events read for trigger-quality statistics. */
export const DEFAULT_MAX_EVENTS = 5_000

/** Weight of each scored category in the overall health score. */
export const SCORE_WEIGHTS = {
  incidents: 0.3,
  availability: 0.2,
  coverage: 0.2,
  capacity: 0.15,
  alerting: 0.15,
}

/** Category labels used by reports. */
export const CATEGORY_LABELS = {
  incidents: 'Incidents',
  availability: 'Availability',
  coverage: 'Coverage',
  capacity: 'Capacity',
  alerting: 'Alerting',
}
