'use client'

import { useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { apiFetch, errorMessage } from '@/lib/api'
import { useToast } from '@/components/ui/Toast'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { escalationMessage, decisionBody, needsConfirmation, failureText } from './decision'
import { severityText } from '@/components/security/incident/shared'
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
  runnable: boolean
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
  hostKey: string | null
  attackerKey: string | null
  severity: number
  incidentStatus: string
  run: { actionType: string; target: string; tier: string; duration: string | null } | null
  failure: string | null
}

export default function SecurityApprovalsPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const { data, isLoading: loading, isValidating, error, mutate } = useSWR<{ pending?: Approval[]; containment?: Containment[]; truncated?: boolean }>('/api/monitoring/security/approvals')
  const approvals = data?.pending ?? []
  const containment = data?.containment ?? []
  // Ids with a decision in progress: both lists can have several at once.
  const [acting, setActing] = useState<Set<string>>(new Set())
  const startActing = (id: string) => setActing(prev => new Set(prev).add(id))
  const stopActing = (id: string) => setActing(prev => new Set([...prev].filter(x => x !== id)))
  const [note, setNote] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState<'pending' | 'all'>('pending')
  const load = () => { void mutate() }

  const act = async (row: Approval, action: 'approve' | 'deny') => {
    const { id, actionType } = row
    if (needsConfirmation(row, action) && !await confirm({
      title: 'Confirm escalated action',
      message: escalationMessage(row, getActionLabel(actionType)),
      confirmLabel: 'Run action',
    })) return
    startActing(id)
    try {
      const res = await apiFetch<{ status: string; result?: string }>(`/api/monitoring/security/approvals/${id}`, {
        method: 'POST',
        body: decisionBody(row, action, note[id] ?? ''),
      })
      // An approved action that the gateway could not run still answers 200.
      if (res.status === 'failed') toast.error(`Approved, but the action failed: ${res.result}`)
      else toast.success(action === 'approve' ? 'Action approved' : 'Action denied')
    } catch (e) {
      // A failed approve/deny used to be silent — the card just stayed put
      toast.error(`Failed to ${action}: ${errorMessage(e)}`)
    } finally {
      await mutate()
      stopActing(id)
    }
  }

  const decideContainment = async (c: Containment, decision: 'approve' | 'reject', byHand = decision === 'approve' && !c.run) => {
    const { id } = c
    const run = !byHand && c.run ? { ...c.run, environment: c.environment } : null
    if (run && decision === 'approve' && needsConfirmation(run, decision) && !await confirm({
      title: 'Confirm escalated action',
      message: escalationMessage(run, getActionLabel(run.actionType)) + (run.duration ? `\nDuration: ${run.duration}` : ''),
      confirmLabel: 'Run action',
    })) return
    startActing(id)
    try {
      const res = await apiFetch<{ success?: boolean; result?: string }>(`/api/monitoring/security/containment/${id}/${decision}`, {
        method: 'POST',
        body: decision === 'reject' ? undefined : run ? decisionBody(run, decision, '') : { byHand: true, note: note[id] ?? '' },
      })
      if (res.success === false) toast.error(`The action failed, the request is still open: ${failureText(res.result ?? '')}`)
      else toast.success(byHand ? 'Recorded as done by hand' : decision === 'approve' ? 'Containment approved' : 'Containment rejected')
    } catch (e) {
      toast.error(`Failed to ${byHand ? 'record' : decision}: ${errorMessage(e)}`)
    } finally {
      await mutate()
      stopActing(id)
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

      {error && (
        <p role="alert" className="text-sm text-status-error">Failed to load approvals: {errorMessage(error)}</p>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-32">
          <Loader2 size={20} className="animate-spin text-accent" />
        </div>
      ) : !data ? null : approvals.length === 0 && containment.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-bg-card px-4 py-12 text-center text-sm text-text-muted">
          No pending approvals — all clear.
        </div>
      ) : (
        <div className="space-y-3">
          {data.truncated && (
            <p className="text-xs text-status-warning">Showing the oldest 100; decide some to see the rest</p>
          )}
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
                      <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-sm ${a.tier === 'escalate' ? 'bg-red-400/15 text-red-400' : 'bg-orange-400/15 text-orange-400'}`}>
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
                          <span className={`${severityText(a.incident.severity)} ml-1`}>Severity: {a.incident.severity}</span>
                        </div>
                      </div>
                    )}

                    {/* Payload preview */}
                    {a.payload !== null && typeof a.payload === 'object' && (
                      <pre className={`text-[11px] font-mono bg-bg-raised rounded-sm px-2 py-1.5 text-text-secondary border border-border-subtle ${a.tier === 'escalate' ? 'max-h-48 overflow-auto' : 'overflow-x-auto'}`}>
                        {/* The admin must see all of an escalated command before confirming it. */}
                        {a.tier === 'escalate' ? JSON.stringify(a.payload, null, 2) : JSON.stringify(a.payload, null, 2).slice(0, 300)}
                        {a.tier !== 'escalate' && JSON.stringify(a.payload, null, 2).length > 300 ? '...' : ''}
                      </pre>
                    )}
                  </div>
                </div>

                {!a.runnable && (
                  <p className="text-xs text-status-warning">Orion cannot run this: handle it by hand, then deny with a note</p>
                )}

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
                    aria-label={`Deny ${a.actionType} on ${a.target}`}
                    disabled={acting.has(a.id)}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-sm text-xs font-medium text-status-error border border-status-error/30 hover:bg-status-error/10 transition-colors disabled:opacity-50 shrink-0"
                  >
                    <XCircle size={12} /> Deny
                  </button>
                  <button
                    onClick={() => act(a, 'approve')}
                    aria-label={`Approve ${a.actionType} on ${a.target}`}
                    disabled={acting.has(a.id) || !a.runnable}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-sm text-xs font-medium bg-status-healthy/15 text-status-healthy border border-status-healthy/30 hover:bg-status-healthy/25 transition-colors disabled:opacity-50 shrink-0"
                  >
                    {acting.has(a.id) ? (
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
              <div>
                <span className="text-text-muted">Incident: </span>
                <Link href={`/security/incidents/${c.incidentId}`} className="text-accent hover:underline">{c.summary || c.incidentId}</Link>
              </div>
              <div>
                <span className="text-text-muted">Host: </span>{c.hostKey ?? 'unknown'}
                <span className="text-text-muted"> | Attacker: </span>{c.attackerKey ?? 'unknown'}
                <span className="text-text-muted"> | Severity: </span>{c.severity}
                <span className="text-text-muted"> | Status: </span>{c.incidentStatus}
              </div>
              <div><span className="text-text-muted">Environment: </span>{c.environment ?? 'none'}</div>
              <div><span className="text-text-muted">Requested by: </span>{c.requestedBy}</div>
              {c.failure && <p className="text-status-error break-words">Last attempt failed: {failureText(c.failure)}</p>}
              {(!c.run || c.failure) && (
                <input
                  maxLength={2000}
                  aria-label="What you did"
                  value={note[c.id] ?? ''}
                  onChange={e => setNote(prev => ({ ...prev, [c.id]: e.target.value }))}
                  placeholder="What you did (required)"
                  className="w-full px-2 py-1.5 text-xs bg-bg-raised border border-border-subtle rounded-sm text-text-primary placeholder:text-text-muted focus:outline-hidden focus:border-accent"
                />
              )}
              <div className="flex items-center justify-end gap-2">
                <span className="text-text-muted mr-auto">
                  {c.run
                    ? `Approving runs ${getActionLabel(c.run.actionType)} on ${c.run.target}${c.run.duration ? ` for ${c.run.duration}` : ''}.`
                    : 'Orion cannot run this: do it by hand, then record it with a note.'}
                  {c.incidentStatus === 'closed' && ' The incident is closed and stays closed.'}
                </span>
                <button
                  onClick={() => decideContainment(c, 'reject')}
                  aria-label={`Reject ${c.action} for ${c.summary || c.incidentId}`}
                  disabled={acting.has(c.id)}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-sm font-medium text-status-error border border-status-error/30 hover:bg-status-error/10 transition-colors disabled:opacity-50 shrink-0"
                >
                  <XCircle size={12} /> Reject
                </button>
                <button
                  onClick={() => decideContainment(c, 'approve')}
                  aria-label={`${c.run ? 'Approve' : 'I have done this myself:'} ${c.action} for ${c.summary || c.incidentId}`}
                  disabled={acting.has(c.id) || (!c.run && !note[c.id]?.trim())}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-sm font-medium bg-status-healthy/15 text-status-healthy border border-status-healthy/30 hover:bg-status-healthy/25 transition-colors disabled:opacity-50 shrink-0"
                >
                  <CheckCircle size={12} /> {c.run ? 'Approve' : 'I have done this myself'}
                </button>
                {c.run && c.failure && (
                  <button
                    onClick={() => decideContainment(c, 'approve', true)}
                    aria-label={`I have done this myself: ${c.action} for ${c.summary || c.incidentId}`}
                    disabled={acting.has(c.id) || !note[c.id]?.trim()}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-sm font-medium bg-status-healthy/15 text-status-healthy border border-status-healthy/30 hover:bg-status-healthy/25 transition-colors disabled:opacity-50 shrink-0"
                  >
                    <CheckCircle size={12} /> I have done this myself
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
