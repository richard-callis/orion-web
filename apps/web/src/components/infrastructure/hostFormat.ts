/** Shared formatting for the Inventory tab and host page. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never'
  const ms = Math.max(0, now - new Date(iso).getTime())
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  return `${Math.round(ms / 86_400_000)}d ago`
}

export const SOURCE_NAMES: Record<string, string> = { unifi: 'UniFi', k8s_inventory: 'K8s inventory', power_probe: 'Power probe', bmc: 'BMC' }

export const STATE_TONE: Record<string, string> = { up: 'text-status-healthy', down: 'text-status-error', unknown: 'text-text-muted' }
