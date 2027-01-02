'use client'

import { useEffect, useState } from 'react'
import useSWR from 'swr'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { errorMessage, apiFetch, ApiError } from '@/lib/api'
import { useToast } from '@/components/ui/Toast'
import { SeverityBadge } from '@/components/ui/Badge'
import { ago, FILTER_KEYS, isUnnamed, SOURCE_NAMES, STATE_TONE } from './hostFormat'

interface Win { runId: string; name: string; ownerRef: string; openedAt: string; expectedOffAt: string | null; status: string; lastHeartbeatAt: string; overdue: boolean; orphaned: boolean }
interface HostData {
  mergedIntoId?: string
  asset?: {
    id: string; name: string; environmentId: string | null; kind: string; state: string; powerState: string | null; stateSince: string | null; primaryIp: string | null; primaryMac: string | null
    vlan: string | null; known: boolean; expectedPower: string; lastSeen: string | null
    addresses: { id: string; kind: string; value: string; source: string; firstSeen: string; lastSeen: string; validTo: string | null }[]
    workloadAddresses: { id: string; namespace: string; pod: string; ip: string; ownerKind: string | null; ownerName: string | null }[]
    stateChanges: { id: string; from: string; to: string; at: string; source: string; reason: string | null }[]
  }
  windows?: Win[]
  windowNames?: string[]
  hasBmc?: boolean
  events?: { id: string; type: string; severity: number; title: string; acknowledged: boolean; createdAt: string }[]
  sources?: { source: string; lastSeenAt: string | null }[]
}

const panel = 'bg-bg-surface border border-border-subtle rounded-xl p-4 space-y-2'
const h2 = 'text-xs font-medium text-text-muted uppercase tracking-wide'
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')

export function HostPage({ id }: { id: string }) {
  const router = useRouter()
  // The list's filters, to lead back to it as it was; only known keys are taken over.
  const back = useSearchParams().get('back')
  const BACK = `/infrastructure?${new URLSearchParams([['tab', 'inventory'], ...[...new URLSearchParams(back ?? '')].filter(([k]) => FILTER_KEYS.includes(k))])}`
  const toast = useToast()
  const [saving, setSaving] = useState(false)
  const { data, error, isLoading, isValidating, mutate } = useSWR<HostData>(`/api/monitoring/security/assets/${id}`, { shouldRetryOnError: false, keepPreviousData: true })
  useEffect(() => { if (data?.mergedIntoId) router.replace(`/infrastructure/hosts/${encodeURIComponent(data.mergedIntoId)}${back ? `?back=${encodeURIComponent(back)}` : ''}`) }, [data?.mergedIntoId, back, router])
  const retry = (
    <button type="button" onClick={() => { void mutate() }} disabled={isValidating} aria-busy={isValidating} className="underline disabled:opacity-60">{isValidating ? 'Retrying…' : 'Retry'}</button>
  )

  if (data?.mergedIntoId) return <p role="status" className="p-4 text-sm text-text-muted">Redirecting to the merged device…</p>
  if (isLoading && !data) {
    return (
      <div role="status" className="p-4 lg:p-6 max-w-5xl space-y-4 animate-pulse" aria-label="Loading device">
        {[0, 1, 2, 3].map(i => <div key={i} data-testid="skeleton-panel" className="h-24 rounded-xl bg-bg-raised" />)}
      </div>
    )
  }
  const a = data?.asset
  if (!a) {
    const missing = !error || (error instanceof ApiError && error.status === 404)
    return (
      <div role="alert" className="p-4 text-sm text-status-error border border-status-error/20 bg-status-error/5 rounded-lg">
        {missing ? 'Device not found. It may have been removed.' : <>Could not load this device: {errorMessage(error)} {retry}</>}
        {' '}<Link href={BACK} className="underline">Back to Devices</Link>
      </div>
    )
  }
  const age = (s: string) => ago(data?.sources?.find(x => x.source === s)?.lastSeenAt)
  const setKnown = async (known: boolean) => {
    setSaving(true)
    try { await apiFetch(`/api/monitoring/security/assets/${encodeURIComponent(a.id)}`, { method: 'PATCH', body: { known } }); await mutate() }
    catch (e) { toast.error(`Could not update: ${errorMessage(e)}`) }
    finally { setSaving(false) }
  }

  return (
    <div className="p-4 lg:p-6 max-w-5xl space-y-4">
      <Link href={BACK} className="text-xs text-text-muted hover:text-text-primary">← Devices</Link>
      {error && <div role="alert" className="text-xs text-status-error">Could not refresh: {errorMessage(error)} (showing last data) {retry}</div>}
      <div className={panel}>
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-lg font-semibold text-text-primary">{isUnnamed(a) ? 'Unknown device' : a.name}</h1>
          <button type="button" disabled={saving} onClick={() => { void setKnown(!a.known) }} className="px-3 py-1.5 text-xs rounded-lg border border-border-subtle text-text-muted hover:text-text-primary disabled:opacity-60">{a.known ? 'Mark as new' : 'Mark as known'}</button>
        </div>
        <p className="text-sm">
          <span className={`font-medium ${STATE_TONE[a.state] ?? ''}`}>{a.state}</span>
          {a.stateSince && <span className="text-text-muted"> since {when(a.stateSince)}</span>}
          {a.powerState && <span className="text-text-muted"> · BMC: {a.powerState} ({age('bmc')})</span>}
          <span className="text-text-muted"> · {a.kind} · {a.known ? 'known' : 'new'} · expected power: {a.expectedPower}</span>
        </p>
        <p className="text-xs text-text-muted font-mono">{[a.primaryIp, a.primaryMac, a.vlan].filter(Boolean).join(' · ') || 'no address'} · seen {ago(a.lastSeen)} · list data {age(a.environmentId ? 'k8s_inventory' : 'unifi')}</p>
      </div>

      <div className={panel}>
        <h2 className={h2}>Power window · probe data {age('power_probe')}</h2>
        {!data?.windows?.length && (
          <p className="text-sm text-text-muted">
            {data?.windowNames?.length ? `No open run (windows: ${data.windowNames.join(', ')})` : 'No power window configured'}{data?.hasBmc === false ? ' · no BMC configured' : ''}
          </p>
        )}
        {data?.windows?.map(w => (
          <div key={w.runId} className="text-sm space-y-0.5">
            <p className="text-text-primary">{w.name} <span className="text-text-muted">opened by {w.ownerRef} at {when(w.openedAt)}</span></p>
            <p className="text-xs text-text-muted">expected off: {w.expectedOffAt ? when(w.expectedOffAt) : 'not set'} · heartbeat {ago(w.lastHeartbeatAt)}
              {w.overdue && <span className="ml-2 text-status-error font-medium">overdue</span>}
              {w.orphaned && <span className="ml-2 text-status-error font-medium">owner heartbeat lost</span>}</p>
          </div>
        ))}
      </div>

      <div className={panel}>
        <h2 className={h2}>Recent alerts</h2>
        {!data?.events?.length && <p className="text-sm text-text-muted">No alerts for this device</p>}
        {data?.events?.map(e => (
          <Link key={e.id} href={`/security/alerts/${e.id}`} className={`flex items-center gap-2 text-xs text-text-primary hover:text-accent ${e.acknowledged ? 'opacity-60' : ''}`}>
            {e.title} <SeverityBadge severity={e.severity} /> <span className="text-text-muted">· {e.type} · {when(e.createdAt)}</span>
          </Link>
        ))}
      </div>

      <div className={panel}>
        <h2 className={h2}>Addresses</h2>
        {!a.addresses.length && <p className="text-sm text-text-muted">No addresses recorded</p>}
        {a.addresses.map(x => (
          <p key={x.id} className="text-xs font-mono text-text-secondary">{x.kind === 'mac' ? 'hardware address' : x.kind} {x.value} <span className="text-text-muted font-sans">· {x.source} · {when(x.firstSeen)} → {x.validTo ? when(x.validTo) : 'now'}</span></p>
        ))}
      </div>

      <div className={panel}>
        <h2 className={h2}>Workloads</h2>
        {!a.workloadAddresses.length && <p className="text-sm text-text-muted">No workloads on this device</p>}
        {a.workloadAddresses.map(w => <p key={w.id} className="text-xs font-mono text-text-secondary">{w.namespace}/{w.pod} <span className="text-text-muted font-sans">· {w.ip}{w.ownerName ? ` · ${w.ownerKind ?? ''} ${w.ownerName}` : ''}</span></p>)}
      </div>

      <div className={panel}>
        <h2 className={h2}>State history</h2>
        {!a.stateChanges.length && <p className="text-sm text-text-muted">No state changes recorded</p>}
        {a.stateChanges.map(c => <p key={c.id} className="text-xs text-text-secondary">{when(c.at)}: {c.from} → {c.to} <span className="text-text-muted">· {SOURCE_NAMES[c.source] ?? c.source}{c.reason ? ` · ${c.reason}` : ''}</span></p>)}
      </div>
    </div>
  )
}
