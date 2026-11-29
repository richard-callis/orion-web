'use client'

import { useState } from 'react'
import useSWR from 'swr'
import Link from 'next/link'
import { errorMessage } from '@/lib/api'
import { useDebounced } from '@/hooks/useDebounced'
import { ago, SOURCE_NAMES, STATE_TONE } from '../hostFormat'

export interface InventoryAsset {
  id: string; name: string; kind: string; state: string; primaryIp: string | null; primaryMac: string | null
  vlan: string | null; lastSeen: string | null; known: boolean
}
interface Inventory {
  assets: InventoryAsset[]; truncated: boolean; networks: string[]
  sources: { source: string; status: string; lastSeenAt: string | null; environmentId?: string | null; environmentName?: string | null }[]
}

const KINDS = ['host', 'k8s_node', 'nas', 'network', 'iot', 'vip', 'unknown']
const STATES = ['up', 'down', 'unknown']
const field = 'bg-bg-surface border border-border-subtle rounded px-2 py-1.5 text-xs text-text-primary'

export function InventoryTab() {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [state, setState] = useState('')
  const [network, setNetwork] = useState('')
  const [unknown, setUnknown] = useState(false)
  const dq = useDebounced(q.trim())
  const filtered = !!(dq || kind || state || network || unknown)
  const qs = new URLSearchParams({ ...(dq && { q: dq }), ...(kind && { kind }), ...(state && { state }), ...(network && { network }), ...(unknown && { unknown: '1' }) })
  const { data, error, isLoading, isValidating, mutate } = useSWR<Inventory>(`/api/monitoring/security/assets?${qs}`, {
    keepPreviousData: true,
    // The first sync lands within a minute or two; poll while waiting for it.
    refreshInterval: d => (d && !d.assets.length && d.sources.length ? 30_000 : 0),
  })
  const label = (s: { source: string; environmentName?: string | null }) => `${SOURCE_NAMES[s.source] ?? s.source}${s.environmentName ? ` (${s.environmentName})` : ''}`
  const stale = (data?.sources ?? []).filter(s => s.status !== 'healthy')
  const failing = [...new Set(stale.map(label))]
  // Enabling a source creates its health row (and disabling deletes it), so a row means configured and enabled.
  const configured = [...new Set((data?.sources ?? []).map(label))]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="Search by IP, MAC or hostname" placeholder="Search IP, MAC, hostname…" value={q} onChange={e => setQ(e.target.value)} className={`${field} w-64`} />
        <select aria-label="Kind" value={kind} onChange={e => setKind(e.target.value)} className={field}>
          <option value="">All kinds</option>{KINDS.map(k => <option key={k}>{k}</option>)}
        </select>
        <select aria-label="State" value={state} onChange={e => setState(e.target.value)} className={field}>
          <option value="">All states</option>{STATES.map(s => <option key={s}>{s}</option>)}
        </select>
        <select aria-label="Network" value={network} onChange={e => setNetwork(e.target.value)} className={field}>
          <option value="">All networks</option>{(data?.networks ?? []).map(n => <option key={n}>{n}</option>)}
        </select>
        <label className="flex items-center gap-1 text-xs text-text-muted">
          <input type="checkbox" checked={unknown} onChange={e => setUnknown(e.target.checked)} className="accent-accent" /> Unknown only
        </label>
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between rounded border border-status-error/30 bg-status-error/5 px-3 py-2 text-xs text-status-error">
          <span>Could not load inventory: {errorMessage(error)}{data ? ' (showing last data)' : ''}</span>
          <button type="button" onClick={() => { void mutate() }} disabled={isValidating} aria-busy={isValidating} className="underline disabled:opacity-60">{isValidating ? 'Retrying…' : 'Retry'}</button>
        </div>
      )}
      {stale.map(s => (
        <div key={`${s.source}:${s.environmentId ?? ''}`} role="status" className="rounded border border-status-warning/30 bg-status-warning/5 px-3 py-2 text-xs text-status-warning">
          {SOURCE_NAMES[s.source] ?? s.source}{s.environmentName ? ` (${s.environmentName})` : ''} last data {ago(s.lastSeenAt)}
        </div>
      ))}

      <div className="rounded-lg border border-border-subtle overflow-auto">
        <table className="w-full text-sm">
          <thead className="bg-bg-raised border-b border-border-subtle">
            <tr>{['Name', 'Kind', 'State', 'IP', 'MAC', 'Network', 'Last seen', 'Known'].map(h => (
              <th key={h} className="px-3 py-2 text-left text-xs font-medium text-text-muted">{h}</th>))}</tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {isLoading && !data && [0, 1, 2, 3].map(i => (
              <tr key={i} data-testid="skeleton-row" className="animate-pulse"><td colSpan={8} className="px-3 py-3"><div className="h-3 rounded bg-bg-raised" /></td></tr>
            ))}
            {data?.assets.map(a => (
              <tr key={a.id} className="hover:bg-bg-raised">
                <td className="px-3 py-2 text-xs"><Link href={`/infrastructure/hosts/${encodeURIComponent(a.id)}`} className="text-accent hover:underline">{a.name}</Link></td>
                <td className="px-3 py-2 text-xs text-text-secondary">{a.kind}</td>
                <td className={`px-3 py-2 text-xs font-medium ${STATE_TONE[a.state] ?? ''}`}>{a.state}</td>
                <td className="px-3 py-2 text-xs font-mono">{a.primaryIp ?? '—'}</td>
                <td className="px-3 py-2 text-xs font-mono">{a.primaryMac ?? '—'}</td>
                <td className="px-3 py-2 text-xs">{a.vlan ?? '—'}</td>
                <td className="px-3 py-2 text-xs text-text-muted">{ago(a.lastSeen)}</td>
                <td className="px-3 py-2 text-xs">{a.known ? 'known' : <span className="text-status-warning">unknown</span>}</td>
              </tr>
            ))}
            {data && !data.assets.length && !error && !isLoading && (
              <tr><td colSpan={8} className="px-3 py-8 text-center text-sm text-text-muted">
                {filtered ? 'No assets match the filters'
                  : configured.length ? <>{failing.length ? `No data yet: the first sync from ${failing.join(', ')} has not succeeded. ` : `Waiting for the first sync… (${configured.join(', ')} configured). `}Sync status is in <Link href="/security?tab=sources#dco-sources" className="text-accent underline">Security sources</Link></>
                  : <>No assets yet: configure UniFi in <Link href="/security?tab=sources#dco-sources" className="text-accent underline">Security sources</Link> or connect a cluster in <Link href="/admin/environments" className="text-accent underline">Environments</Link></>}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      {data?.truncated && <p className="text-xs text-text-muted">Showing the first {data.assets.length} assets; narrow the search.</p>}
    </div>
  )
}
