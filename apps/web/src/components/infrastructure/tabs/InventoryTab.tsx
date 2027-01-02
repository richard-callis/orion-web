'use client'

import { useState } from 'react'
import useSWR from 'swr'
import Link from 'next/link'
import { Check, Circle, CircleHelp } from 'lucide-react'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { errorMessage } from '@/lib/api'
import { useDebounced } from '@/hooks/useDebounced'
import { ago, lastSeen, PAGE, SOURCE_NAMES } from '../hostFormat'

export interface InventoryAsset {
  id: string; name: string; kind: string; state: string; primaryIp: string | null; primaryMac: string | null
  vlan: string | null; lastSeen: string | null; known: boolean; environment?: { name: string } | null
}
interface Inventory {
  assets: InventoryAsset[]; total: number; networks: string[]
  sources: { source: string; status: string; lastSeenAt: string | null; environmentId?: string | null; environmentName?: string | null }[]
}

const KINDS: Record<string, string> = { host: 'Computer', k8s_node: 'Server', nas: 'Storage', network: 'Network equipment', iot: 'Smart device', vip: 'Shared address', unknown: 'Unknown kind' }
const STATES = { up: 'Online', down: 'Offline', new: 'New', unknown: 'Not checked' }
const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'
const field = `min-h-11 max-w-full rounded-md border border-gray-500 bg-bg-page px-3 text-base md:text-sm text-text-primary max-md:flex-[1_1_140px] ${focus}`
const columns = 'xl:grid xl:grid-cols-[minmax(0,1.5fr)_110px_170px_90px_140px_80px] xl:items-center xl:gap-4 px-4 xl:px-5'
const link = `inline-flex min-h-11 items-center text-[13px] text-accent ${focus}`
const SOURCES = '/security?tab=sources#dco-sources'

function State({ a }: { a: InventoryAsset }) {
  const word = a.state === 'up' ? 'Online' : a.state === 'down' ? 'Offline' : null
  const Icon = !a.known ? CircleHelp : a.state === 'up' ? Check : Circle
  return (
    <span className={`inline-flex items-center gap-1.5 align-bottom ${a.known ? '' : 'text-needs-text'}`}>
      <Icon size={15} aria-hidden className={!a.known ? 'text-status-warning' : a.state === 'up' ? 'text-done' : 'text-text-muted'} />
      {a.known ? word ?? 'Not checked' : word ? `New · ${word.toLowerCase()}` : 'New'}
    </span>
  )
}

function Cell({ label, mono, children }: { label: string; mono?: boolean; children: React.ReactNode }) {
  return <span className="min-w-0 wrap-anywhere"><span className="text-text-muted xl:sr-only">{label}: </span><span className={mono ? 'font-mono' : ''}>{children}</span></span>
}

function Row({ a }: { a: InventoryAsset }) {
  const unnamed = !!a.primaryMac && a.name === a.primaryMac
  const detail = [a.kind !== 'unknown' && (KINDS[a.kind] ?? a.kind), unnamed && 'Not named yet', a.environment && `part of ${a.environment.name}`].filter(Boolean).join(' · ')
  return (
    <li className={`flex flex-wrap gap-x-4 gap-y-1 border-t border-border-subtle first:border-t-0 py-3 text-[13px] text-text-secondary ${columns}`}>
      <span className="min-w-0 basis-full">
        <Link href={`/infrastructure/hosts/${encodeURIComponent(a.id)}`} className={`-my-3 inline-block py-3 text-sm font-medium text-text-primary hover:text-accent wrap-anywhere ${focus}`}>{unnamed ? 'Unknown device' : a.name}</Link>
        <span className="block text-text-muted">{detail || 'Kind not set'}</span>
      </span>
      <Cell label="Address" mono>{a.primaryIp ?? '—'}</Cell>
      <Cell label="Hardware address" mono>{a.primaryMac ?? '—'}</Cell>
      <Cell label="Network">{a.vlan ?? '—'}</Cell>
      <Cell label="State"><State a={a} /></Cell>
      <Cell label="Last seen">{lastSeen(a.lastSeen)}</Cell>
    </li>
  )
}

export function InventoryTab() {
  const [all, setAll] = useState(false)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [state, setState] = useState('')
  const [network, setNetwork] = useState('')
  const [unknown, setUnknown] = useState(false)
  const dq = useDebounced(q.trim())
  const filtered = !!(dq || kind || state || network || unknown)
  const qs = new URLSearchParams({ ...(dq && { q: dq }), ...(kind && { kind }), ...(state && { state }), ...(network && { network }), ...(unknown && { unnamed: '1' }), ...(all && { all: '1' }) })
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <input aria-label="Search devices" placeholder="Search by name or address" value={q} onChange={e => setQ(e.target.value)} className={`${field} w-[260px]`} />
        <select aria-label="Kind" value={kind} onChange={e => setKind(e.target.value)} className={field}>
          <option value="">All kinds</option>{Object.entries(KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select aria-label="State" value={state} onChange={e => setState(e.target.value)} className={field}>
          <option value="">All states</option>{Object.entries(STATES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select aria-label="Network" value={network} onChange={e => setNetwork(e.target.value)} className={field}>
          <option value="">All networks</option>{(data?.networks ?? []).map(n => <option key={n}>{n}</option>)}
        </select>
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px] text-text-secondary">
          Only unknown
          <input type="checkbox" role="switch" aria-label="Only devices without a name" checked={unknown} onChange={e => setUnknown(e.target.checked)} className="peer sr-only" />
          <span aria-hidden className="h-6 w-[42px] rounded-full border border-gray-500 bg-bg-raised p-0.5 peer-checked:border-accent peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent peer-checked:*:translate-x-[18px] peer-checked:*:bg-on-accent">
            <span className="block size-[18px] rounded-full bg-gray-300 transition-transform motion-reduce:transition-none" />
          </span>
        </label>
      </div>

      {error && <ErrorBanner message={`Could not load devices: ${errorMessage(error)}${data ? ' (showing last data)' : ''}`} onRetry={() => { void mutate() }} retryLabel={isValidating ? 'Retrying…' : 'Retry'} />}
      {stale.map(s => (
        <div key={`${s.source}:${s.environmentId ?? ''}`} role="status" className="rounded border border-status-warning/30 bg-status-warning/5 px-3 py-2 text-xs text-status-warning">
          {label(s)} last data {ago(s.lastSeenAt)}
        </div>
      ))}

      {isLoading && !data && (
        <div role="status" aria-label="Loading devices" className="space-y-3 rounded-lg border border-border-subtle bg-bg-card p-5 animate-pulse motion-reduce:animate-none">
          {[0, 1, 2, 3].map(i => <div key={i} data-testid="skeleton-row" className="h-8 rounded bg-bg-raised" />)}
        </div>
      )}
      {data && (data.assets.length > 0 || !error) && (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-bg-card">
          <div aria-hidden className={`hidden border-b border-border-subtle py-2.5 text-xs font-semibold text-text-muted ${data.assets.length ? columns : ''}`}>
            {['Device', 'Address', 'Hardware address', 'Network', 'State', 'Last seen'].map(h => <span key={h}>{h}</span>)}
          </div>
          {data.assets.length > 0 ? <ul>{data.assets.map(a => <Row key={a.id} a={a} />)}</ul> : (
            <p className="px-4 py-8 text-center text-sm text-text-muted">
              {filtered ? 'No devices match these filters.'
                : configured.length ? <>{failing.length ? `No data yet: the first sync from ${failing.join(', ')} has not succeeded. ` : `Waiting for the first sync… (${configured.join(', ')} configured). `}Sync status is in <Link href={SOURCES} className="text-accent underline">Security sources</Link></>
                : <>No devices yet. The list comes from your router and the cluster: configure UniFi in <Link href={SOURCES} className="text-accent underline">Security sources</Link> or connect a cluster in <Link href="/admin/environments" className="text-accent underline">Environments</Link></>}
            </p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-4">
        {data && (data.total > data.assets.length || (all && data.total > PAGE)) && <button type="button" onClick={() => setAll(!all)} className={link}>{all ? 'Show fewer' : `Show all ${data.total}`}</button>}
        <p className="text-[13px] text-text-muted">The list comes from your router and the cluster. Where they come from is set under <Link href={SOURCES} className="underline">Security › Sources</Link>.</p>
      </div>
    </div>
  )
}
