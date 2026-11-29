'use client'

/** DCO Sources form (design §8, §11): UniFi, VLANs and the k8s inventory toggle. Credentials go to Vault through the API and are never shown back. */
import { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Loader2, Save } from 'lucide-react'
import type { Vlan } from '@/lib/security/dco-inventory'

interface Status { lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null }
interface Backoff { until: string; failures: number }
interface Data {
  unifi: { enabled: boolean; host: string; site: string; verifyTls: boolean; caPem?: string; hasCredentials: boolean | null; vaultError?: boolean }
  vlans: Vlan[]
  k8s: { environmentIds: string[]; environments: Array<{ id: string; name: string }>; status: Record<string, Status | null>; backoff: Record<string, Backoff | null> }
  status: Status | null
  backoff: Backoff | null
}

/** One VLAN per line: `name cidr trust [allow,...]`. Returns an error message for the first bad line. */
export function parseVlans(text: string): Vlan[] | string {
  const out: Vlan[] = []
  for (const [i, line] of text.split('\n').map(l => l.trim()).entries()) {
    if (!line) continue
    const [name, cidr, trust, allow, ...extra] = line.split(/\s+/)
    if (extra.length || !name || !cidr || !['trusted', 'iot', 'guest'].includes(trust)) return `Line ${i + 1}: use "name cidr trusted|iot|guest [ip/bits:port,...]"`
    out.push({ name, cidr, trust: trust as Vlan['trust'], allow: allow ? allow.split(',') : [] })
  }
  return out
}

const vlanText = (v: Vlan[]) => v.map(x => [x.name, x.cidr, x.trust, (x.allow ?? []).join(',')].filter(Boolean).join(' ')).join('\n')
const field = 'w-full px-3 py-1.5 text-xs bg-bg-surface border border-border-subtle rounded-md font-mono text-text-primary focus:outline-hidden focus:border-accent'

const TOOL_HINT = /not enabled|Unknown tool|not available/
function Health({ status, backoff, k8s }: { status: Status | null; backoff: Backoff | null; k8s?: boolean }) {
  const hint = k8s && status?.lastError && TOOL_HINT.test(status.lastError) ? ' (enable the dco_k8s_snapshot tool for this environment or update its gateway)' : ''
  if (backoff && Date.parse(backoff.until) > Date.now()) return <p role="alert" className="text-xs text-status-warning">Backing off until {new Date(backoff.until).toLocaleString()}{status?.lastError ? `: ${status.lastError}` : ''}{hint}</p>
  if (status?.lastError) return <p role="alert" className="text-xs text-status-error">Last sync failed: {status.lastError}{hint}</p>
  return <p className="text-xs text-text-muted">{status?.lastOkAt ? `Last sync ${new Date(status.lastOkAt).toLocaleString()}` : 'No sync yet'}</p>
}

export default function DcoSourcesForm() {
  const { data, error, mutate } = useSWR<Data>('/api/monitoring/security/dco-sources', { revalidateOnFocus: false })
  const { mutate: refresh } = useSWRConfig()
  const [draft, setDraft] = useState<{ enabled?: boolean; host?: string; site?: string; username: string; password: string; caPem?: string; verifyTls?: boolean; vlans?: string; envs?: string[] }>({ username: '', password: '' })
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  if (error && !data) return <p role="alert" className="text-xs text-status-error">Could not load the sources settings.</p>
  if (!data) return <Loader2 size={16} className="animate-spin text-accent" aria-label="Loading" />
  const u = data.unifi
  const enabled = draft.enabled ?? u.enabled, host = draft.host ?? u.host, site = draft.site ?? u.site, verifyTls = draft.verifyTls ?? u.verifyTls
  const envs = draft.envs ?? data.k8s.environmentIds

  async function save() {
    const vlans = draft.vlans === undefined ? undefined : parseVlans(draft.vlans)
    if (typeof vlans === 'string') return setMsg({ ok: false, text: vlans })
    if (!!draft.username !== !!draft.password) return setMsg({ ok: false, text: 'Enter both username and password' })
    const creds = draft.username && draft.password ? { username: draft.username, password: draft.password } : {}
    // Only what changed is sent: a k8s-only or VLAN-only save must not depend on Vault or the UniFi settings.
    const unifiDirty = draft.enabled !== undefined || draft.host !== undefined || draft.site !== undefined || draft.verifyTls !== undefined || draft.caPem !== undefined || !!draft.username
    const unifi = { enabled, host, site: site.trim() || 'default', verifyTls, ...(draft.caPem !== undefined ? { caPem: draft.caPem.trim() } : {}), ...creds }
    setSaving(true); setMsg(null)
    try {
      const res = await fetch('/api/monitoring/security/dco-sources', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(unifiDirty ? { unifi } : {}), ...(vlans ? { vlans } : {}), ...(draft.envs ? { k8s: { environmentIds: envs } } : {}) }) })
      const body = await res.json().catch(() => ({})) as Data & { error?: string }
      if (!res.ok) return setMsg({ ok: false, text: body.error ?? `Save failed (${res.status})` })
      await mutate(body, { revalidate: false }); void refresh('/api/monitoring/security/sources')
      setDraft({ username: '', password: '' }); setMsg({ ok: true, text: 'Saved' })
    } catch { setMsg({ ok: false, text: 'Save failed: network error' }) } finally { setSaving(false) }
  }

  return (
    <form onSubmit={e => { e.preventDefault(); void save() }} className="space-y-4 bg-bg-raised border border-border-subtle rounded-xl p-4">
      <section className="space-y-2">
        <label className="flex items-center gap-2 text-sm font-medium text-text-primary">
          <input type="checkbox" checked={enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} className="accent-accent" /> UniFi
          {!u.enabled && <span className="text-[10px] uppercase text-text-muted">not configured</span>}
        </label>
        <p className="text-xs text-text-muted">Use a local UniFi account with the <strong>View Only</strong> role: Orion only reads clients and devices, and never needs write access.</p>
        <div className="grid grid-cols-2 gap-2">
          <input aria-label="UniFi host" placeholder="host or host:port" value={host} onChange={e => setDraft({ ...draft, host: e.target.value })} className={field} />
          <input aria-label="UniFi site" placeholder="site (default)" value={site} onChange={e => setDraft({ ...draft, site: e.target.value })} className={field} />
          <input aria-label="UniFi username" autoComplete="off" placeholder={u.hasCredentials ? 'username (saved in Vault)' : 'username'} value={draft.username} onChange={e => setDraft({ ...draft, username: e.target.value })} className={field} />
          <input aria-label="UniFi password" type="password" autoComplete="new-password" placeholder={u.hasCredentials ? 'password (saved in Vault)' : 'password'} value={draft.password} onChange={e => setDraft({ ...draft, password: e.target.value })} className={field} />
        </div>
        <label className="flex items-center gap-2 text-xs text-text-muted"><input type="checkbox" checked={verifyTls} onChange={e => setDraft({ ...draft, verifyTls: e.target.checked })} className="accent-accent" /> Verify the controller's TLS certificate</label>
        <p className="text-xs text-text-muted">Self-signed controller: paste its certificate instead of disabling verification.</p>
        <textarea aria-label="Controller CA certificate (PEM)" rows={3} placeholder="Controller CA certificate (PEM), optional" value={draft.caPem ?? u.caPem ?? ''} onChange={e => setDraft({ ...draft, caPem: e.target.value })} className={field} />
        {u.vaultError && <p role="alert" className="text-xs text-status-error">Vault is unreachable: saved credentials cannot be checked.</p>}
        {u.enabled && (u.hasCredentials === false ? <p role="alert" className="text-xs text-status-warning">Credentials missing in Vault</p> : <Health status={data.status} backoff={data.backoff} />)}
      </section>
      <section className="space-y-2">
        <div className="text-sm font-medium text-text-primary">VLANs</div>
        <textarea aria-label="VLANs" rows={4} placeholder="iot 10.0.20.0/24 iot 10.0.0.5/32:443" value={draft.vlans ?? vlanText(data.vlans)} onChange={e => setDraft({ ...draft, vlans: e.target.value })} className={field} />
      </section>
      <section className="space-y-2">
        <div className="text-sm font-medium text-text-primary">Kubernetes inventory</div>
        {data.k8s.environments.length === 0 && <p className="text-xs text-text-muted">No cluster environment yet.</p>}
        {data.k8s.environments.map(env => (
          <div key={env.id}>
            <label className="flex items-center gap-2 text-xs text-text-primary">
              <input type="checkbox" checked={envs.includes(env.id)} onChange={e => setDraft({ ...draft, envs: e.target.checked ? [...envs, env.id] : envs.filter(i => i !== env.id) })} className="accent-accent" /> {env.name}
              {!data.k8s.environmentIds.includes(env.id) && <span className="text-[10px] uppercase text-text-muted">not configured</span>}
            </label>
            {data.k8s.environmentIds.includes(env.id) && <Health k8s status={data.k8s.status[env.id] ?? null} backoff={data.k8s.backoff[env.id] ?? null} />}
          </div>
        ))}
      </section>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={saving} className="flex items-center gap-1 px-4 py-2 text-sm font-medium rounded-lg bg-accent text-white hover:bg-accent/90 disabled:opacity-50">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save sources
        </button>
        {msg && <span role={msg.ok ? 'status' : 'alert'} className={`text-xs ${msg.ok ? 'text-status-healthy' : 'text-status-error'}`}>{msg.text}</span>}
      </div>
    </form>
  )
}
