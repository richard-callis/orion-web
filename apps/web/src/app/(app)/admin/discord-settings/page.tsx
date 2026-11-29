'use client'
import { useCallback, useEffect, useState } from 'react'

type Row = { key: string; group: string; label: string; description: string; type: string; default: unknown; value: unknown; edited: boolean; min?: number; max?: number }

/** Settings → Discord & alerting: every registry setting, editable as JSON, with reset to the seeded default. */
export default function DiscordSettingsPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [msg, setMsg] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    const res = await fetch('/api/admin/registry-settings')
    if (!res.ok) return setMsg({ _: 'Could not load settings' })
    setRows((await res.json()).settings)
    setDrafts({})
  }, [])
  useEffect(() => { load() }, [load])

  const send = async (key: string, body: Record<string, unknown>) => {
    const res = await fetch('/api/admin/registry-settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, ...body }) })
    const j = await res.json().catch(() => ({}))
    setMsg(m => ({ ...m, [key]: res.ok ? 'Saved' : j.error ?? 'Failed' }))
    if (res.ok) await load()
  }
  const save = (r: Row) => {
    try { send(r.key, { value: JSON.parse(drafts[r.key]) }) } catch { setMsg(m => ({ ...m, [r.key]: 'Not valid JSON' })) }
  }

  const groups = [...new Set(rows.map(r => r.group))]
  return (
    <div className="p-6 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-lg font-semibold text-text-primary">Discord &amp; alerting</h1>
        <p className="text-sm text-text-muted mt-0.5">Changes apply within seconds, without a restart, and are written to the audit log.</p>
      </div>
      {msg._ && <p className="text-sm text-status-error">{msg._}</p>}
      {groups.map(g => (
        <section key={g} className="space-y-2">
          <h2 className="text-base font-semibold text-text-primary">{g}</h2>
          <div className="rounded-lg border border-border-subtle bg-bg-card divide-y divide-border-subtle">
            {rows.filter(r => r.group === g).map(r => (
              <div key={r.key} className="px-4 py-3 space-y-1">
                <div className="text-sm text-text-primary">{r.label} <code className="text-xs text-text-muted">{r.key}</code>{r.edited && <span className="ml-2 text-xs text-accent">edited</span>}</div>
                {r.description && <p className="text-xs text-text-muted">{r.description}</p>}
                <div className="flex items-center gap-2">
                  <input className="input flex-1 font-mono text-xs" aria-label={r.key} value={drafts[r.key] ?? JSON.stringify(r.value)} onChange={e => setDrafts(d => ({ ...d, [r.key]: e.target.value }))} />
                  <button className="px-3 py-1 rounded-sm bg-accent text-white text-sm disabled:opacity-50" disabled={drafts[r.key] === undefined} onClick={() => save(r)}>Save</button>
                  <button className="px-3 py-1 rounded-sm border border-border-subtle text-sm disabled:opacity-50" disabled={!r.edited} onClick={() => send(r.key, { reset: true })}>Reset to default</button>
                </div>
                <p className="text-xs text-text-muted">Default {JSON.stringify(r.default)}{r.min !== undefined && ` · ${r.min} to ${r.max}`}{msg[r.key] && <span className="ml-2">{msg[r.key]}</span>}</p>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
