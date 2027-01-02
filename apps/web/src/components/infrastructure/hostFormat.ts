/** Shared formatting for the Devices list and device page. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never'
  const ms = Math.max(0, now - new Date(iso).getTime())
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  return `${Math.round(ms / 86_400_000)}d ago`
}

/** Rows the Devices list shows before "Show all N". */
export const PAGE = 25

/** The list's filters as kept in its address, and carried to a device page and back. */
export const FILTER_KEYS = ['q', 'kind', 'state', 'network', 'unknown', 'unnamed', 'all']
/** Nobody has named it yet: its name is still the hardware address. */
export const isUnnamed = (a: { name: string; primaryMac: string | null }) => !!a.primaryMac && a.name === a.primaryMac

export const SOURCE_NAMES: Record<string, string> = { unifi: 'UniFi', k8s_inventory: 'K8s inventory', power_probe: 'Power probe', bmc: 'BMC' }

export const STATE_TONE: Record<string, string> = { up: 'text-status-healthy', down: 'text-status-error', unknown: 'text-text-muted' }

/** "now", a time today, a weekday within the last six days, else the date. */
export function lastSeen(iso: string | null, now = new Date()): string {
  if (!iso) return 'never'
  const d = new Date(iso), ms = now.getTime() - d.getTime()
  if (ms < 5 * 60_000) return 'now'
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (ms < 6 * 86_400_000) return d.toLocaleDateString('en-GB', { weekday: 'long' })
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}
