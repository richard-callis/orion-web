'use client'
import { useState, useEffect } from 'react'
import { Bell, Plus, Trash2, Send, X, Lock, Pencil } from 'lucide-react'
import { useConfirm } from '@/components/ui/ConfirmDialog'

type Channel = {
  id: string
  name: string
  type: string
  webhookUrl: string
  events: string
  minSeverity: number | null
  inVault: boolean
  agentFilter: string | null
  enabled: boolean
  createdAt: string
}

const EVENT_OPTIONS = [
  { value: 'task_completed',       label: 'Task Completed' },
  { value: 'task_failed',          label: 'Task Failed' },
  { value: 'budget_exceeded',      label: 'Budget Exceeded' },
  { value: 'plan_approval_needed', label: 'Plan Approval Needed' },
  { value: 'security_alert',       label: 'Security / DCO alerts' },
]

const SEVERITY_OPTIONS = [
  { value: 0,  label: 'All alerts' },
  { value: 40, label: 'Severity 40 and above' },
  { value: 70, label: 'Severity 70 and above' },
  { value: 90, label: 'Severity 90 and above' },
]

const TYPE_LABELS: Record<string, string> = {
  slack:   'Slack',
  discord: 'Discord',
  webhook: 'Custom Webhook',
}

const TYPE_BADGE: Record<string, string> = {
  slack:   'bg-purple-500/20 text-purple-300',
  discord: 'bg-indigo-500/20 text-indigo-300',
  webhook: 'bg-zinc-500/20 text-zinc-300',
}

export default function NotificationChannelsPage() {
  const confirmDialog = useConfirm()
  const [channels, setChannels] = useState<Channel[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [testStatus, setTestStatus] = useState<Record<string, 'idle' | 'loading' | 'ok' | 'error'>>({})
  const [testError, setTestError] = useState<Record<string, string>>({})
  const [moving, setMoving] = useState<Record<string, boolean>>({})
  const [moveError, setMoveError] = useState<Record<string, string>>({})
  const [attested, setAttested] = useState<Record<string, boolean>>({})
  const [attestError, setAttestError] = useState<Record<string, string>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editHint, setEditHint] = useState('')

  // Form state
  const [name, setName] = useState('')
  const [type, setType] = useState('slack')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [selectedEvents, setSelectedEvents] = useState<string[]>(['task_completed', 'task_failed'])
  const [minSeverity, setMinSeverity] = useState(40)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')

  async function load() {
    const res = await fetch('/api/notification-channels')
    if (res.ok) {
      const list = await res.json() as Channel[]
      setChannels(list)
      void loadAttestations(list)
    }
    setLoading(false)
  }

  async function loadAttestations(list: Channel[]) {
    const entries = await Promise.all(list.filter(c => c.type === 'discord').map(async c => {
      const r = await fetch(`/api/notification-channels/${c.id}/attest-private`).catch(() => null)
      const d = r?.ok ? await r.json() as { attested?: boolean } : null
      return [c.id, !!d?.attested] as const
    }))
    setAttested(Object.fromEntries(entries))
  }

  async function handleAttest(id: string) {
    if (!window.confirm('I confirm only chosen people can see this Discord channel')) return
    setAttestError(s => ({ ...s, [id]: '' }))
    const res = await fetch(`/api/notification-channels/${id}/attest-private`, { method: 'POST' })
    if (!res.ok) {
      const d = await res.json().catch(() => ({})) as { error?: string }
      setAttestError(s => ({ ...s, [id]: d.error ?? 'Could not record the attestation' }))
      return
    }
    await load()
  }

  useEffect(() => { void load() }, [])

  function resetForm() {
    setName('')
    setWebhookUrl('')
    setSelectedEvents(['task_completed', 'task_failed'])
    setType('slack')
    setMinSeverity(40)
    setFormError('')
    setEditingId(null)
    setEditHint('')
  }

  function toggleForm() {
    if (showForm) resetForm()
    setShowForm(v => !v)
  }

  function startEdit(ch: Channel) {
    let evts: string[] = []
    try { evts = JSON.parse(ch.events) } catch {}
    setEditingId(ch.id)
    setEditHint(ch.webhookUrl)
    setName(ch.name)
    setType(ch.type)
    setWebhookUrl('')
    setSelectedEvents(evts)
    setMinSeverity(ch.minSeverity ?? 0)
    setFormError('')
    setShowForm(true)
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim() || (!editingId && !webhookUrl.trim())) return
    setSaving(true)
    setFormError('')
    const res = await fetch(editingId ? `/api/notification-channels/${editingId}` : '/api/notification-channels', {
      method: editingId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name.trim(),
        ...(editingId ? {} : { type }),
        // Editing: a blank URL keeps the stored one.
        ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
        events: JSON.stringify(selectedEvents),
        ...(selectedEvents.includes('security_alert') ? { minSeverity } : {}),
      }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string }
      setFormError(err.error ?? `Failed to ${editingId ? 'update' : 'create'} channel (${res.status})`)
      setSaving(false)
      return
    }
    resetForm()
    setShowForm(false)
    setSaving(false)
    await load()
  }

  async function handleDelete(id: string) {
    if (!(await confirmDialog({ title: 'Delete channel?', message: 'Delete this notification channel?', confirmLabel: 'Delete' }))) return
    await fetch(`/api/notification-channels/${id}`, { method: 'DELETE' })
    await load()
  }

  async function handleMoveToVault(id: string) {
    setMoving(s => ({ ...s, [id]: true }))
    setMoveError(s => ({ ...s, [id]: '' }))
    try {
      const res = await fetch(`/api/notification-channels/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ moveToVault: true }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string }
        setMoveError(s => ({ ...s, [id]: err.error ?? 'Could not move the URL to Vault' }))
      }
      await load()
    } finally {
      setMoving(s => ({ ...s, [id]: false }))
    }
  }

  async function handleToggle(channel: Channel) {
    await fetch(`/api/notification-channels/${channel.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !channel.enabled }),
    })
    await load()
  }

  async function handleTest(id: string) {
    setTestStatus(s => ({ ...s, [id]: 'loading' }))
    setTestError(s => ({ ...s, [id]: '' }))
    const res = await fetch(`/api/notification-channels/${id}/test`, { method: 'POST' })
    const data = await res.json() as { ok: boolean; error?: string; warning?: string }
    setTestStatus(s => ({ ...s, [id]: data.ok ? 'ok' : 'error' }))
    if (!data.ok || data.warning) setTestError(s => ({ ...s, [id]: data.error ?? data.warning ?? 'Unknown error' }))
    setTimeout(() => setTestStatus(s => ({ ...s, [id]: 'idle' })), 4000)
  }

  function toggleEvent(val: string) {
    setSelectedEvents(prev =>
      prev.includes(val) ? prev.filter(v => v !== val) : [...prev, val]
    )
  }

  return (
    <div className="p-4 lg:p-6 max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Bell size={20} className="text-accent" />
          <div>
            <h1 className="text-lg font-semibold text-text-primary">Notification Channels</h1>
            <p className="text-sm text-text-muted">Send Slack, Discord, or webhook alerts on task events, and send security / DCO alerts to Discord. Webhook URLs are kept in Vault.</p>
          </div>
        </div>
        <button
          onClick={toggleForm}
          className="flex items-center gap-2 px-3 py-1.5 bg-accent text-white rounded-sm text-sm hover:bg-accent/90 transition-colors"
        >
          {showForm ? <X size={14} /> : <Plus size={14} />}
          {showForm ? 'Cancel' : 'New Channel'}
        </button>
      </div>

      {/* New channel form */}
      {showForm && (
        <form onSubmit={handleSubmit} className="rounded-lg border border-border-subtle bg-bg-raised p-4 space-y-4">
          <h2 className="text-sm font-medium text-text-primary">{editingId ? 'Edit Notification Channel' : 'New Notification Channel'}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-text-muted mb-1">Name</label>
              <input
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="e.g. #alerts-channel"
                required
                className="w-full px-3 py-1.5 text-sm rounded-sm border border-border-subtle bg-bg-base text-text-primary focus:outline-hidden focus:ring-1 focus:ring-accent"
              />
            </div>
            <div>
              <label className="block text-xs text-text-muted mb-1">Type</label>
              <select
                value={type}
                onChange={e => {
                  setType(e.target.value)
                  if (e.target.value !== 'discord') setSelectedEvents(prev => prev.filter(v => v !== 'security_alert'))
                }}
                disabled={!!editingId}
                className="w-full px-3 py-1.5 text-sm rounded-sm border border-border-subtle bg-bg-base text-text-primary focus:outline-hidden focus:ring-1 focus:ring-accent"
              >
                <option value="slack">Slack</option>
                <option value="discord">Discord</option>
                <option value="webhook">Custom Webhook</option>
              </select>
            </div>
          </div>
          <div>
            <label className="block text-xs text-text-muted mb-1">{editingId ? 'Replace webhook URL (leave blank to keep the stored one)' : 'Webhook URL'}</label>
            <input
              value={webhookUrl}
              onChange={e => setWebhookUrl(e.target.value)}
              placeholder={editingId ? `Stored: ${editHint}` : type === 'discord' ? 'https://discord.com/api/webhooks/...' : 'https://hooks.slack.com/...'}
              required={!editingId}
              type="url"
              className="w-full px-3 py-1.5 text-sm rounded-sm border border-border-subtle bg-bg-base text-text-primary focus:outline-hidden focus:ring-1 focus:ring-accent"
            />
          </div>
          <div>
            <label className="block text-xs text-text-muted mb-1">Events to subscribe</label>
            <div className="flex flex-wrap gap-2 mt-1">
              {EVENT_OPTIONS.filter(opt => opt.value !== 'security_alert' || type === 'discord').map(opt => (
                <label key={opt.value} className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedEvents.includes(opt.value)}
                    onChange={() => toggleEvent(opt.value)}
                    className="rounded-sm"
                  />
                  <span className="text-text-secondary">{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
          {selectedEvents.includes('security_alert') && (
            <div>
              <label className="block text-xs text-text-muted mb-1">Minimum alert severity (Discord)</label>
              <select
                value={minSeverity}
                onChange={e => setMinSeverity(Number(e.target.value))}
                className="px-3 py-1.5 text-sm rounded-sm border border-border-subtle bg-bg-base text-text-primary focus:outline-hidden focus:ring-1 focus:ring-accent"
              >
                {SEVERITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <p className="text-xs text-text-muted mt-1">Discord delivery follows Settings → Discord & alerting (severity bands, route template, quiet-hours bypass); the channel must be attested private.</p>
            </div>
          )}
          {formError && <p className="text-xs text-red-400">{formError}</p>}
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-1.5 bg-accent text-white rounded-sm text-sm hover:bg-accent/90 disabled:opacity-50 transition-colors"
            >
              {saving ? 'Saving...' : editingId ? 'Save Channel' : 'Create Channel'}
            </button>
          </div>
        </form>
      )}

      {/* Channels list */}
      {loading ? (
        <p className="text-sm text-text-muted">Loading...</p>
      ) : channels.length === 0 ? (
        <div className="text-center py-16 text-text-muted">
          <Bell size={32} className="mx-auto mb-3 opacity-30" />
          <p className="text-sm">No notification channels configured.</p>
          <p className="text-xs mt-1">Create one above to start receiving alerts.</p>
        </div>
      ) : (
        <div className="rounded-lg border border-border-subtle overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-bg-raised border-b border-border-subtle">
              <tr>
                <th className="px-3 py-2 text-left text-xs font-medium text-text-muted">Name</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-text-muted">Type</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-text-muted">Events</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-text-muted">Enabled</th>
                <th className="px-3 py-2 text-left text-xs font-medium text-text-muted">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {channels.map(ch => {
                let evts: string[] = []
                try { evts = JSON.parse(ch.events) } catch {}
                return (
                  <tr key={ch.id} className="hover:bg-bg-raised">
                    <td className="px-3 py-2 font-medium text-text-primary">{ch.name}</td>
                    <td className="px-3 py-2">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${TYPE_BADGE[ch.type] ?? TYPE_BADGE.webhook}`}>
                        {TYPE_LABELS[ch.type] ?? ch.type}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        {evts.map(e => (
                          <span key={e} className="px-1.5 py-0.5 rounded-sm text-xs bg-bg-raised border border-border-subtle text-text-secondary">
                            {e.replace(/_/g, ' ')}{e === 'security_alert' && ch.minSeverity ? ` ≥${ch.minSeverity}` : ''}
                          </span>
                        ))}
                        {!ch.inVault && (
                          <button
                            onClick={() => handleMoveToVault(ch.id)}
                            disabled={moving[ch.id]}
                            title="The webhook URL is stored in the database. Move it to Vault."
                            className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs border border-yellow-500/40 text-yellow-300 hover:bg-bg-raised disabled:opacity-50"
                          >
                            <Lock size={10} /> {moving[ch.id] ? 'Moving...' : 'Move URL to Vault'}
                          </button>
                        )}
                        {moveError[ch.id] && <span className="text-xs text-red-400">{moveError[ch.id]}</span>}
                        {ch.type === 'discord' && (attested[ch.id] ? (
                          <span className="px-1.5 py-0.5 rounded-sm text-xs border border-border-subtle text-text-secondary">Attested private (not verified)</span>
                        ) : (
                          <button
                            onClick={() => handleAttest(ch.id)}
                            title="Confirm that only chosen people can see this Discord channel"
                            className="px-1.5 py-0.5 rounded-sm text-xs border border-yellow-500/40 text-yellow-300 hover:bg-bg-raised"
                          >
                            Attest private
                          </button>
                        ))}
                        {attestError[ch.id] && <span className="text-xs text-red-400">{attestError[ch.id]}</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <button
                        onClick={() => handleToggle(ch)}
                        className={`relative inline-flex h-5 w-9 rounded-full transition-colors focus:outline-hidden ${ch.enabled ? 'bg-accent' : 'bg-zinc-600'}`}
                        title={ch.enabled ? 'Enabled — click to disable' : 'Disabled — click to enable'}
                      >
                        <span className={`inline-block h-4 w-4 mt-0.5 rounded-full bg-white shadow-sm transition-transform ${ch.enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
                      </button>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => handleTest(ch.id)}
                          disabled={testStatus[ch.id] === 'loading'}
                          title="Send test notification"
                          className={`p-1.5 rounded-sm hover:bg-bg-raised transition-colors ${testStatus[ch.id] === 'ok' ? 'text-green-400' : testStatus[ch.id] === 'error' ? 'text-red-400' : 'text-text-muted hover:text-text-primary'}`}
                        >
                          <Send size={14} />
                        </button>
                        {testError[ch.id] && (
                          <span className="text-xs text-red-400">{testError[ch.id]}</span>
                        )}
                        <button
                          onClick={() => startEdit(ch)}
                          title="Edit channel"
                          className="p-1.5 rounded-sm text-text-muted hover:text-text-primary hover:bg-bg-raised transition-colors"
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          onClick={() => handleDelete(ch.id)}
                          title="Delete channel"
                          className="p-1.5 rounded-sm text-text-muted hover:text-red-400 hover:bg-bg-raised transition-colors"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
