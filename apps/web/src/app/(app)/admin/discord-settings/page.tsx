'use client'
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { offWarningFor } from '@/lib/setting-off-warning'

type Row = { key: string; group: string; label: string; description: string; type: string; default: unknown; value: unknown; edited: boolean; missing: boolean; invalid: boolean; min?: number; max?: number; offWarning?: string }

/** Settings → Discord & alerting: every registry setting, editable as JSON, with reset to the seeded default. */
export default function DiscordSettingsPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/registry-settings')
      const j = await res.json().catch(() => ({}))
      if (!res.ok) return setMsg(m => ({ ...m, _: j.error ?? 'Could not load settings' }))
      setRows(j.settings)
      setMsg(m => { const { _, ...rest } = m; return rest })
    } catch { setMsg(m => ({ ...m, _: 'Could not load settings' })) } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const send = async (key: string, body: Record<string, unknown>) => {
    setBusy(key)
    try {
      const res = await fetch('/api/admin/registry-settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, ...body }) })
      const j = await res.json().catch(() => ({}))
      setMsg(m => ({ ...m, [key]: res.ok ? 'Saved' : j.error ?? 'Failed' }))
      if (res.ok) { setDrafts(d => { const { [key]: _, ...rest } = d; return rest }); await load() }
    } catch { setMsg(m => ({ ...m, [key]: 'Request failed' })) } finally { setBusy(null) }
  }
  const save = async (r: Row) => {
    let value: unknown
    try { value = JSON.parse(drafts[r.key]) } catch { return setMsg(m => ({ ...m, [r.key]: 'Not valid JSON' })) }
    await send(r.key, { value })
  }

  if (loading) return <div className="p-6 flex items-center gap-2 text-text-muted text-sm"><RefreshCw size={14} className="animate-spin" />Loading settings...</div>

  const groups = [...new Set(rows.map(r => r.group))]
  return (
    <div className="p-6 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-lg font-semibold text-text-primary">Discord &amp; alerting</h1>
        <p className="text-sm text-text-muted mt-0.5">Changes apply within seconds, without a restart, and are written to the audit log.</p>
      </div>
      {msg._ && <p className="text-sm text-status-error">{msg._}</p>}
      {!msg._ && rows.length === 0 && <p className="text-sm text-text-muted">No settings registered</p>}
      {groups.map(g => (
        <section key={g} className="space-y-2">
          <h2 className="text-sm font-semibold text-text-primary">{g}</h2>
          <div className="rounded-lg border border-border-subtle bg-bg-card divide-y divide-border-subtle">
            {rows.filter(r => r.group === g).map(r => ({ ...r, warning: offWarningFor(r, drafts[r.key]) })).map(r => (
              <div key={r.key} className="px-4 py-3 space-y-1">
                <div className="text-sm text-text-primary">{r.label} <code className="text-xs text-text-muted">{r.key}</code>{r.edited && <span className="ml-2 text-xs text-accent">edited</span>}{r.missing && <span className="ml-2 text-xs text-status-warning">missing: using the default</span>}{r.invalid && <span className="ml-2 text-xs text-status-warning">invalid stored value: using the default</span>}</div>
                {r.description && <p className="text-xs text-text-muted">{r.description}</p>}
                <div className="flex items-center gap-2">
                  <input className="input flex-1 font-mono text-xs" aria-label={r.label} aria-describedby={r.warning ? `${r.key}-off` : undefined} value={drafts[r.key] ?? JSON.stringify(r.value)} onChange={e => { setDrafts(d => ({ ...d, [r.key]: e.target.value })); setMsg(m => { const { [r.key]: _, ...rest } = m; return rest }) }} />
                  <button className="px-3 py-1 rounded-sm bg-accent text-white text-sm disabled:opacity-50" disabled={drafts[r.key] === undefined || busy !== null} onClick={() => save(r)}>Save</button>
                  <button className="px-3 py-1 rounded-sm border border-border-subtle text-sm disabled:opacity-50" disabled={!(r.edited || r.missing || r.invalid) || busy !== null} onClick={() => send(r.key, { reset: true })}>Reset to default</button>
                </div>
                {r.warning && <p role="status" id={`${r.key}-off`} className="text-xs text-status-warning">{r.warning}</p>}
                <p className="text-xs text-text-muted">Default {JSON.stringify(r.default)}{r.type === 'int' && r.min !== undefined && ` · ${r.min} to ${r.max}`}{msg[r.key] && <span className="ml-2">{msg[r.key]}</span>}</p>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
