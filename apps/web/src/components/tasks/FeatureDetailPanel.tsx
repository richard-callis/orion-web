'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { Trash2, Loader2, MessageSquare, CheckCircle2, Lock, Rocket } from 'lucide-react'
import type { Feature } from '@/types/tasks'
import { PlanWithAIButton } from './PlanWithAIButton'
import { planStatusLabels, statusConfig } from './task-config'
import { DetailPanelShell } from '../ui/DetailPanelShell'
import { useToast } from '../ui/Toast'
import { apiFetch, errorMessage } from '@/lib/api'

interface Props {
  feature: Feature
  epicTitle: string
  onUpdate: (patch: Partial<Feature>) => Promise<void>
  onDelete: () => Promise<void>
  onPlanWithClaude: (modelId?: string) => void
  onClose: () => void
}

export function FeatureDetailPanel({ feature, epicTitle, onUpdate, onDelete, onPlanWithClaude, onClose }: Props) {
  const router = useRouter()
  const toast = useToast()
  const [title, setTitle]           = useState(feature.title)
  const [desc, setDesc]             = useState(feature.description ?? '')
  const [plan, setPlan]             = useState(feature.plan ?? '')
  const [status, setStatus]         = useState(feature.status)
  const [creatingRoom, setCreatingRoom] = useState(false)

  const [taskCount, setTaskCount]       = useState(feature._count?.tasks ?? 0)
  const [doneCount, setDoneCount]       = useState(0)
  const [approvedAt, setApprovedAt]     = useState<string | null>(feature.planApprovedAt ?? null)
  const [approvedBy, setApprovedBy]     = useState<string | null>(feature.planApprovedBy ?? null)
  const [approving, setApproving]       = useState(false)
  const [justApproved, setJustApproved] = useState(false)

  useEffect(() => {
    setTitle(feature.title)
    setDesc(feature.description ?? '')
    setPlan(feature.plan ?? '')
    setStatus(feature.status)
    setApprovedAt(feature.planApprovedAt ?? null)
    setApprovedBy(feature.planApprovedBy ?? null)
    setJustApproved(false)
    setTaskCount(feature._count?.tasks ?? 0)
    setDoneCount(0)
    let cancelled = false
    // Fetch fresh data — plan may have been saved from the chat screen
    apiFetch<Feature>(`/api/features/${feature.id}`)
      .then(fresh => {
        if (cancelled) return
        if (fresh.plan !== feature.plan) {
          setPlan(fresh.plan ?? '')
          onUpdate({ plan: fresh.plan ?? null }).catch((e) => console.error("[fetch]", e))
        }
        setApprovedAt(fresh.planApprovedAt ?? null)
        setApprovedBy(fresh.planApprovedBy ?? null)
        if (typeof fresh._count?.tasks === 'number') setTaskCount(fresh._count.tasks)
      })
      .catch(() => { /* keep the data we were given */ })
    // Fetch task completion stats for the progress bar
    apiFetch<Array<{ status: string }>>(`/api/tasks?featureId=${feature.id}`)
      .then(tasks => {
        if (cancelled || !Array.isArray(tasks)) return
        setTaskCount(tasks.length)
        setDoneCount(tasks.filter(t => t.status === 'done').length)
      })
      .catch(() => { /* progress bar stays at the initial count */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when a different feature is shown
  }, [feature.id])

  const handleApprovePlan = async () => {
    setApproving(true)
    try {
      await apiFetch(`/api/features/${feature.id}/approve-plan`, { method: 'POST' })
      const now = new Date().toISOString()
      setApprovedAt(now)
      setJustApproved(true)
      void onUpdate({ planApprovedAt: now })
    } catch (e) {
      toast.error(`Failed to approve plan: ${errorMessage(e)}`)
    } finally {
      setApproving(false)
    }
  }

  const handlePlanFeature = async () => {
    setCreatingRoom(true)
    try {
      const room = await apiFetch<{ id: string }>('/api/chatrooms', {
        method: 'POST',
        body: {
          name: `\u25b8 FEAT \u00b7 ${feature.title}`,
          type: 'planning',
          featureId: feature.id,
          planTarget: { type: 'feature', id: feature.id },
        },
      })
      router.push(`/messages?r=${room.id}`)
    } catch (e) {
      toast.error(`Failed to open planning room: ${errorMessage(e)}`)
    }
    setCreatingRoom(false)
  }

  const save = () => onUpdate({ title, description: desc || null })

  return (
    <DetailPanelShell
      onClose={onClose}
      header={
        <>
          <p className="text-[10px] text-text-muted">{epicTitle}</p>
          <span className="text-xs font-semibold text-text-secondary">Feature</span>
        </>
      }
      footer={
        <>
          <PlanWithAIButton onSelect={onPlanWithClaude} />
          <button
            onClick={handlePlanFeature}
            disabled={creatingRoom}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-sm border border-accent/40 text-accent text-sm hover:bg-accent/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {creatingRoom ? <Loader2 size={14} className="animate-spin" /> : <MessageSquare size={14} />}
            Plan Feature
          </button>
          <button
            onClick={onDelete}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-sm border border-border-subtle text-text-muted text-sm hover:border-status-error hover:text-status-error transition-colors"
          >
            <Trash2 size={14} /> Delete Feature
          </button>
        </>
      }
    >
      <div>
        <label htmlFor="feature-title" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Title</label>
        <input id="feature-title"
          value={title}
          onChange={e => setTitle(e.target.value)}
          onBlur={save}
          className="w-full px-2.5 py-1.5 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary focus:outline-hidden focus:border-accent"
        />
      </div>

      <div>
        <label htmlFor="feature-status" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Status</label>
        <select id="feature-status"
          value={status}
          onChange={e => { setStatus(e.target.value); onUpdate({ status: e.target.value }) }}
          className="w-full px-2.5 py-1.5 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary focus:outline-hidden focus:border-accent"
        >
          {!planStatusLabels[status] && <option value={status} disabled>{statusConfig(status).label}</option>}
          {Object.entries(planStatusLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>

      <div>
        <label htmlFor="feature-your-description" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Your Description</label>
        <textarea id="feature-your-description"
          value={desc}
          onChange={e => setDesc(e.target.value)}
          onBlur={save}
          rows={4}
          placeholder="What does this feature deliver?"
          className="w-full px-2.5 py-1.5 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent resize-none leading-relaxed"
        />
      </div>

      <div>
        <label htmlFor="feature-claude-s-plan" className="text-[10px] text-accent uppercase tracking-wide mb-1 block">Claude&apos;s Plan</label>
        <textarea id="feature-claude-s-plan"
          value={plan}
          onChange={e => setPlan(e.target.value)}
          onBlur={() => onUpdate({ plan: plan || null })}
          rows={6}
          placeholder="No plan yet — use 'Plan with Claude' to generate one..."
          className="w-full px-2.5 py-1.5 text-sm rounded-sm border border-accent/30 bg-accent/5 text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent resize-none leading-relaxed"
        />
      </div>

      {/* ── Plan approval gate ── */}
      {plan && !approvedAt && taskCount > 0 && (
        <div className="rounded-lg border border-status-healthy/30 bg-status-healthy/5 p-3 space-y-2">
          <p className="text-xs font-medium text-text-primary">
            {taskCount} {taskCount === 1 ? 'task' : 'tasks'} ready to run
          </p>
          {justApproved ? (
            <p className="text-xs text-status-healthy flex items-center gap-1.5">
              <CheckCircle2 size={13} /> Plan approved — agents will begin shortly
            </p>
          ) : (
            <button
              onClick={handleApprovePlan}
              disabled={approving}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-sm bg-status-healthy/15 text-status-healthy border border-status-healthy/30 text-sm hover:bg-status-healthy/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {approving ? <Loader2 size={14} className="animate-spin" /> : <Rocket size={14} />}
              Approve Plan &amp; Start Execution
            </button>
          )}
        </div>
      )}
      {approvedAt && (
        <p className="text-[11px] text-status-healthy flex items-center gap-1.5">
          <Lock size={11} /> Plan approved {new Date(approvedAt).toLocaleDateString()}
          {approvedBy ? ` by ${approvedBy}` : ''}
        </p>
      )}

      {/* ── Task progress ── */}
      {taskCount > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px] text-text-muted">
            <span className="flex items-center gap-1">
              {feature.status === 'done' && <CheckCircle2 size={11} className="text-status-healthy" />}
              {doneCount} / {taskCount} tasks complete
            </span>
            <span>{Math.round((doneCount / taskCount) * 100)}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-bg-raised overflow-hidden">
            <div
              className="h-full rounded-full bg-status-healthy transition-all"
              style={{ width: `${taskCount > 0 ? (doneCount / taskCount) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 text-[10px] text-text-muted">
        <span>{taskCount} tasks</span>
        <span>·</span>
        <span>Created {new Date(feature.createdAt).toLocaleDateString()}</span>
      </div>
    </DetailPanelShell>
  )
}
