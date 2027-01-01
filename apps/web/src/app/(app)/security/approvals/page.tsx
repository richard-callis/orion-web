'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { apiFetch, errorMessage } from '@/lib/api'
import { useToast } from '@/components/ui/Toast'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ShieldAlert, CheckCircle, XCircle, Clock, RefreshCw, AlertTriangle, Loader2 } from 'lucide-react'

interface Approval {
  id: string
  actionType: string
  target: string
  tier: string
  proposedBy: string
  incidentId: string | null
  payload: unknown
  createdAt: string
  environment: string | null
  incident: {
    severity: number
    summary: string | null
    attackerKey: string | null
  } | null
}

interface Containment {
  id: string
  action: string
  justification: string
  requestedBy: string
  incidentId: string
  createdAt: string
  summary: string | null
  environment: string | null
}

export default function SecurityApprovalsPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const { data, isLoading: loading, isValidating, error, mutate } = useSWR<{ pending?: Approval[]; containment?: Containment[] }>('/api/monitoring/security/approvals')
  const approvals = data?.pending ?? []
  const containment = data?.containment ?? []
  const [acting, setActing] = useState<string | null>(null)
  const [note, setNote] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState<'pending' | 'all'>('pending')
  const load = () => { void mutate() }

  const act = async ({ id, tier, actionType, target, environment }: Approval, action: 'approve' | 'deny') => {
    const escalated = tier === 'escalate' && action === 'approve'
    if (escalated && !await confirm({
      title: 'Confirm escalated action',
      message: `Run ${getActionLabel(actionType)} (${actionType}) on ${target}?\nEnvironment: ${environment ?? 'none'}`,
      confirmLabel: 'Run action',
    })) return
    setActing(id)
    try {
      const res = await apiFetch<{ status: string; result?: string }>(`/api/monitoring/security/approvals/${id}`, {
        method: 'POST',
        body: { action, note: note[id] ?? '', ...(escalated ? { confirm: { actionType, target } } : {}) },
      })
      // An approved action that the gateway could not run still answers 200.
      if (res.status === 'failed') toast.error(`Approved, but the action failed: ${res.result}`)
      else toast.success(action === 'approve' ? 'Action approved' : 'Action denied')
    } catch (e) {
      // A failed approve/deny used to be silent — the card just stayed put
      toast.error(`Failed to ${action}: ${errorMessage(e)}`)
    } finally {
      await mutate()
      setActing(null)
    }
  }

  const decideContainment = async (id: string, decision: 'approve' | 'reject') => {
    setActing(id)
    try {
      await apiFetch(`/api/monitoring/security/containment/${id}/${decision}`, { method: 'POST' })
      toast.success(decision === 'approve' ? 'Containment approved' : 'Containment rejected')
    } catch (e) {
      toast.error(`Failed to ${decision}: ${errorMessage(e)}`)
    } finally {
      await mutate()
      setActing(null)
    }
  }

  const getActionLabel = (actionType: string) => {
    const labels: Record<string, string> = {
      crowdsec_decision_create: 'Block IP (CrowdSec)',
      crowdsec_decision_delete: 'Unblock IP (CrowdSec)',
      wazuh_active_response: 'Active Response (Wazuh)',
      firewall_block: 'Firewall Block',
      investigate: 'Investigate (Elasticsearch)',
      incident_close: 'Close Incident',
      suppression_add: 'Add Suppression',
    }
    return labels[actionType] || actionType
  }

  return (
    <div className="p-6 max-w-4xl space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldAlert size={18} className="text-orange-400" />
          <h1 className="text-lg font-semibold text-text-primary">Security Action Approvals</h1>
        </div>
        <div className="flex items-center gap-2">
          <select aria-label="Filter approvals" value={filter} onChange={e => setFilter(e.target.value as 'pending' | 'all')}
            className="px-2 py-1.5 text-xs bg-bg-raised border border-border-subtle rounded-sm text-text-primary focus:outline-hidden">
            <option value="pending">Pending only</option>
            <option value="all">All</option>
          </select>
          <button onClick={load} aria-label="Refresh approvals" className="p-1.5 rounded-sm text-text-muted hover:text-text-primary border border-border-subtle transition-colors">
            <RefreshCw size={13} className={isValidating ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && !data && (
        <p role="alert" className="text-sm text-status-error">Failed to load approvals: {errorMessage(error)}</p>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-32">
          <Loader2 size={20} className="animate-spin text-accent" />
        </div>
      ) : approvals.length === 0 && containment.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-bg-card px-4 py-12 text-center text-sm text-text-muted">
          No pending approvals — all clear.
        </div>
      ) : (
        <div className="space-y-3">
          {approvals.map(a => (
            <div key={a.id} className="rounded-lg border-2 border-orange-500 bg-orange-500/5 overflow-hidden">
              {/* Header */}
              <div className="flex items-center gap-2 px-4 py-2 border-b border-inherit bg-black/5">
                <Clock size={12} className="text-orange-400" />
                <span className="text-xs font-semibold text-orange-400">PENDING APPROVAL</span>
                <span className="text-[10px] text-text-muted ml-auto">
                  {new Date(a.createdAt).toLocaleString()}
                </span>
              </div>

              <div className="p-4 space-y-3">
                {/* Action info */}
                <div className="flex items-start gap-4">
                  <div className="flex-1 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <AlertTriangle size={14} className="text-status-warning shrink-0" />
                      <code className="text-sm font-medium text-accent">{getActionLabel(a.actionType)}</code>
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-sm bg-orange-400/15 text-orange-400">
                        {a.tier}
                      </span>
                    </div>

                    <div className="text-xs text-text-secondary">
                      <span className="text-text-muted">Target: </span>
                      <code className="font-mono">{a.target}</code>
                    </div>
                    <div className="text-xs text-text-secondary">
                      <span className="text-text-muted">Environment: </span>{a.environment ?? 'none'}
                    </div>

                    {/* Incident context */}
                    {a.incident && (
                      <div className="text-xs bg-bg-raised rounded-sm p-2 border border-border-subtle">
                        <div className="text-text-muted mb-0.5">Related incident:</div>
                        <div className="text-text-primary font-medium">
                          {a.incident.summary || 'Untitled incident'}
                        </div>
                        <div className="text-text-muted">
                          {a.incident.attackerKey || 'unknown attacker'}
                          {a.incident.severity >= 80 && ' | '}
                          <span className="text-status-error ml-1">Severity: {a.incident.severity}</span>
                        </div>
                      </div>
                    )}

                    {/* Payload preview */}
                    {a.payload !== null && typeof a.payload === 'object' && (
                      <pre className="text-[11px] font-mono bg-bg-raised rounded-sm px-2 py-1.5 text-text-secondary border border-border-subtle overflow-x-auto">
                        {JSON.stringify(a.payload, null, 2).slice(0, 300)}
                        {JSON.stringify(a.payload, null, 2).length > 300 ? '...' : ''}
                      </pre>
                    )}
                  </div>
                </div>

                {/* Action buttons */}
                <div className="flex items-center gap-2 pt-1">
                  <input
                    aria-label="Approval note"
                    value={note[a.id] ?? ''}
                    onChange={e => setNote(prev => ({ ...prev, [a.id]: e.target.value }))}
                    placeholder="Optional note to propose..."
                    className="w-full px-2 py-1.5 text-xs bg-bg-raised border border-border-subtle rounded-sm text-text-primary placeholder:text-text-muted focus:outline-hidden focus:border-accent transition-colors"
                  />
                  <button
                    onClick={() => act(a, 'deny')}
                    disabled={acting === a.id}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-sm text-xs font-medium text-status-error border border-status-error/30 hover:bg-status-error/10 transition-colors disabled:opacity-50 shrink-0"
                  >
                    <XCircle size={12} /> Deny
                  </button>
                  <button
                    onClick={() => act(a, 'approve')}
                    disabled={acting === a.id}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-sm text-xs font-medium bg-status-healthy/15 text-status-healthy border border-status-healthy/30 hover:bg-status-healthy/25 transition-colors disabled:opacity-50 shrink-0"
                  >
                    {acting === a.id ? (
                      <RefreshCw size={12} className="animate-spin" />
                    ) : (
                      <CheckCircle size={12} />
                    )}
                    Approve
                  </button>
                </div>
              </div>
            </div>
          ))}
          {containment.map(c => (
            <div key={c.id} className="rounded-lg border-2 border-orange-500 bg-orange-500/5 p-4 space-y-2 text-xs text-text-secondary">
              <div className="flex items-center gap-2">
                <Clock size={12} className="text-orange-400" />
                <span className="font-semibold text-orange-400">PENDING CONTAINMENT</span>
                <span className="text-[10px] text-text-muted ml-auto">{new Date(c.createdAt).toLocaleString()}</span>
              </div>
              <code className="block text-sm font-medium text-accent">{c.action}</code>
              <div className="whitespace-pre-wrap break-words">{c.justification}</div>
              <div><span className="text-text-muted">Incident: </span>{c.summary || c.incidentId}</div>
              <div><span className="text-text-muted">Environment: </span>{c.environment ?? 'none'}</div>
              <div><span className="text-text-muted">Requested by: </span>{c.requestedBy}</div>
              <div className="flex items-center justify-end gap-2">
                <span className="text-text-muted mr-auto">Approving marks the incident contained. It does not run the action.</span>
                <button
                  onClick={() => decideContainment(c.id, 'reject')}
                  disabled={acting === c.id}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-sm font-medium text-status-error border border-status-error/30 hover:bg-status-error/10 transition-colors disabled:opacity-50 shrink-0"
                >
                  <XCircle size={12} /> Reject
                </button>
                <button
                  onClick={() => decideContainment(c.id, 'approve')}
                  disabled={acting === c.id}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-sm font-medium bg-status-healthy/15 text-status-healthy border border-status-healthy/30 hover:bg-status-healthy/25 transition-colors disabled:opacity-50 shrink-0"
                >
                  <CheckCircle size={12} /> Approve
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
