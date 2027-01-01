'use client'
import { useState, useEffect, useRef } from 'react'
import { Plus, Trash2, ChevronRight, User, X } from 'lucide-react'
import type { Bug, TaskUser } from '@/types/tasks'
import { KanbanBoard } from '../ui/KanbanBoard'
import { CreateEntityModal } from '../ui/CreateEntityModal'
import { useToast } from '../ui/Toast'
import { apiFetch, errorMessage } from '@/lib/api'

// ── Constants ──────────────────────────────────────────────────────────────────

const STATUS_COLUMNS = ['open', 'triaged', 'in_progress', 'resolved', 'closed'] as const
type BugStatus = typeof STATUS_COLUMNS[number]

const statusLabel: Record<BugStatus, string> = {
  open:        'Open',
  triaged:     'Triaged',
  in_progress: 'In Progress',
  resolved:    'Resolved',
  closed:      'Closed',
}
const statusTopBorder: Record<BugStatus, string> = {
  open:        'border-t-status-error',
  triaged:     'border-t-status-warning',
  in_progress: 'border-t-accent',
  resolved:    'border-t-status-healthy',
  closed:      'border-t-border-visible',
}

const severityConfig: Record<string, { label: string; color: string; bg: string; dot: string }> = {
  critical: { label: 'Critical', color: 'text-red-400',    bg: 'bg-red-500/10 border-red-500/30',    dot: 'bg-red-400'    },
  high:     { label: 'High',     color: 'text-orange-400', bg: 'bg-orange-500/10 border-orange-500/30', dot: 'bg-orange-400' },
  medium:   { label: 'Medium',   color: 'text-yellow-400', bg: 'bg-yellow-500/10 border-yellow-500/30', dot: 'bg-yellow-400' },
  low:      { label: 'Low',      color: 'text-text-muted', bg: 'bg-bg-raised border-border-subtle',   dot: 'bg-border-visible' },
}

/** POST /api/bugs body for the report form. */
export function newBugBody(form: CreateBugForm) {
  return {
    title:       form.title,
    description: form.description || null,
    severity:    form.severity,
    area:        form.area || null,
    reportedBy:  'admin',
  }
}

/** PUT /api/bugs/:id patch for the detail panel's text fields. */
export function bugTextPatch(title: string, desc: string, area: string): Partial<Bug> {
  return { title, description: desc || null, area: area || null }
}

// ── Component ──────────────────────────────────────────────────────────────────

interface Props {
  initialBugs: Bug[]
  users: Array<{ id: string; name: string | null; username: string }>
}

interface CreateBugForm {
  title: string
  description: string
  severity: string
  area: string
}

export function BugManager({ initialBugs, users }: Props) {
  const toast = useToast()
  const [bugs, setBugs]         = useState<Bug[]>(initialBugs)
  const [selectedBug, setSelectedBug] = useState<Bug | null>(null)
  const [modal, setModal]       = useState(false)
  const [saving, setSaving]     = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [form, setForm]         = useState<CreateBugForm>({ title: '', description: '', severity: 'medium', area: '' })

  // Detail edit state
  const [editTitle, setEditTitle]       = useState('')
  const [editDesc,  setEditDesc]        = useState('')
  const [editArea,  setEditArea]        = useState('')
  const [editSev,   setEditSev]         = useState('medium')
  const [editStatus, setEditStatus]     = useState<BugStatus>('open')
  const [editAssignee, setEditAssignee] = useState('')
  const titleRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (selectedBug) {
      setEditTitle(selectedBug.title)
      setEditDesc(selectedBug.description ?? '')
      setEditArea(selectedBug.area ?? '')
      setEditSev(selectedBug.severity)
      setEditStatus(selectedBug.status as BugStatus)
      setEditAssignee(selectedBug.assignedUserId ?? '')
    } else {
      setEditTitle('')
      setEditDesc('')
      setEditArea('')
      setEditSev('medium')
      setEditStatus('open')
      setEditAssignee('')
    }
  }, [selectedBug?.id])

  const byStatus = (s: BugStatus) => bugs.filter(b => b.status === s)

  // Optimistic update/delete: roll back and toast if the server rejects it.
  const updateBug = async (id: string, patch: Partial<Bug>) => {
    const original = bugs.find(b => b.id === id)
    setBugs(prev => prev.map(b => b.id === id ? { ...b, ...patch } : b))
    setSelectedBug(s => s?.id === id ? { ...s, ...patch } : s)
    try {
      await apiFetch(`/api/bugs/${id}`, { method: 'PUT', body: patch as Record<string, unknown> })
    } catch (e) {
      if (original) {
        setBugs(prev => prev.map(b => b.id === id ? original : b))
        setSelectedBug(s => s?.id === id ? original : s)
      }
      toast.error(`Failed to update bug: ${errorMessage(e)}`)
    }
  }

  const deleteBug = async (id: string) => {
    const index = bugs.findIndex(b => b.id === id)
    const original = bugs[index]
    setBugs(prev => prev.filter(b => b.id !== id))
    setSelectedBug(s => s?.id === id ? null : s)
    try {
      await apiFetch(`/api/bugs/${id}`, { method: 'DELETE' })
    } catch (e) {
      if (original) setBugs(prev => prev.some(b => b.id === id) ? prev : [...prev.slice(0, index), original, ...prev.slice(index)])
      toast.error(`Failed to delete bug: ${errorMessage(e)}`)
    }
  }

  const createBug = async () => {
    if (!form.title.trim()) return
    setSaving(true)
    let bug: Bug
    try {
      bug = await apiFetch<Bug>('/api/bugs', {
        method: 'POST',
        body: newBugBody(form),
      })
    } catch {
      setSaving(false)
      setCreateError('Failed to create bug — please try again')
      return
    }
    setBugs(prev => [bug, ...prev])
    setForm({ title: '', description: '', severity: 'medium', area: '' })
    setModal(false)
    setSaving(false)
    setSelectedBug(bug)

  }

  const saveDetail = async () => {
    if (!selectedBug) return
    // Text fields only: status, severity and assignee save through their own handlers,
    // and sending them here would undo a change made meanwhile (e.g. self-diagnosis reopening a bug).
    await updateBug(selectedBug.id, bugTextPatch(editTitle, editDesc, editArea))
  }

  const openCount = bugs.filter(b => b.status !== 'closed' && b.status !== 'resolved').length

  return (
    <div className="flex-1 flex overflow-hidden">

      {/* ── Kanban columns ──────────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col overflow-hidden px-4 lg:px-6 py-4 lg:py-6">

        {/* Toolbar */}
        <div className="flex items-center justify-between mb-4 shrink-0">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold text-text-primary">Bug Tracker</h2>
            {openCount > 0 && (
              <span className="px-1.5 py-0.5 text-[10px] rounded-sm bg-status-error/15 text-status-error border border-status-error/30">
                {openCount} open
              </span>
            )}
          </div>
          <button
            onClick={() => { setCreateError(null); setModal(true) }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-accent text-white text-xs font-medium hover:bg-accent/80 transition-colors"
          >
            <Plus size={13} /> Report Bug
          </button>
        </div>

        <KanbanBoard
          columns={STATUS_COLUMNS.map(col => ({
            key: col,
            label: statusLabel[col],
            topBorderClass: statusTopBorder[col],
            items: byStatus(col),
            emptyText: 'No bugs',
            renderItem: (bug: Bug) => {
              const sev = severityConfig[bug.severity] ?? severityConfig.medium
              const isSelected = selectedBug?.id === bug.id
              return (
                <div
                  onClick={() => {
                    if (isSelected) {
                      setSelectedBug(null)
                  
                    } else {
                      setSelectedBug(bug)
                  
                    }
                  }}
                  className={`p-2.5 rounded-lg border cursor-pointer transition-colors ${
                    isSelected
                      ? 'border-accent bg-accent/10'
                      : 'border-border-subtle bg-bg-raised hover:border-border-visible'
                  }`}
                >
                  <p className="text-xs text-text-primary leading-snug line-clamp-2 mb-1.5">{bug.title}</p>
                  <div className="flex items-center justify-between">
                    <span className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-sm border ${sev.bg} ${sev.color}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${sev.dot}`} />
                      {sev.label}
                    </span>
                    {bug.area && (
                      <span className="text-[10px] text-text-muted truncate max-w-[70px]">{bug.area}</span>
                    )}
                  </div>
                  {bug.assignedUser && (
                    <div className="flex items-center gap-1 mt-1.5">
                      <User size={9} className="text-text-muted" />
                      <span className="text-[10px] text-text-muted truncate">{bug.assignedUser.name ?? bug.assignedUser.username}</span>
                    </div>
                  )}
                </div>
              )
            },
          }))}
        />
      </div>

      {/* ── Detail panel ────────────────────────────────────────────────────── */}
      {selectedBug && (
        <aside className="w-80 shrink-0 border-l border-border-subtle bg-bg-sidebar flex flex-col overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-border-subtle">
            <span className="text-xs font-medium text-text-secondary">Bug Details</span>
            <button onClick={() => setSelectedBug(null)} className="p-1 rounded-sm text-text-muted hover:text-text-primary hover:bg-bg-raised transition-colors">
              <X size={14} />
            </button>
          </div>

          {/* Fields */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">

            {/* Title */}
            <div className="space-y-1">
              <label htmlFor="bug-title" className="text-[10px] uppercase tracking-wide text-text-muted">Title</label>
              <input id="bug-title"
                ref={titleRef}
                value={editTitle}
                onChange={e => setEditTitle(e.target.value)}
                onBlur={saveDetail}
                className="w-full text-sm text-text-primary bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 focus:outline-hidden focus:border-accent"
              />
            </div>

            {/* Severity + Status row */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="bug-severity" className="text-[10px] uppercase tracking-wide text-text-muted">Severity</label>
                <select id="bug-severity"
                  value={editSev}
                  onChange={e => { setEditSev(e.target.value); updateBug(selectedBug.id, { severity: e.target.value }) }}
                  className="w-full text-xs bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 text-text-primary focus:outline-hidden focus:border-accent"
                >
                  <option value="critical">Critical</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="bug-status" className="text-[10px] uppercase tracking-wide text-text-muted">Status</label>
                <select id="bug-status"
                  value={editStatus}
                  onChange={e => { setEditStatus(e.target.value as BugStatus); updateBug(selectedBug.id, { status: e.target.value }) }}
                  className="w-full text-xs bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 text-text-primary focus:outline-hidden focus:border-accent"
                >
                  {STATUS_COLUMNS.map(s => <option key={s} value={s}>{statusLabel[s]}</option>)}
                </select>
              </div>
            </div>

            {/* Area */}
            <div className="space-y-1">
              <label htmlFor="bug-area-component" className="text-[10px] uppercase tracking-wide text-text-muted">Area / Component</label>
              <input id="bug-area-component"
                value={editArea}
                onChange={e => setEditArea(e.target.value)}
                onBlur={saveDetail}
                placeholder="e.g. Traefik, Auth, Game Servers"
                className="w-full text-xs bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent"
              />
            </div>

            {/* Assignee */}
            {users.length > 0 && (
              <div className="space-y-1">
                <label htmlFor="bug-assigned-to" className="text-[10px] uppercase tracking-wide text-text-muted">Assigned To</label>
                <select id="bug-assigned-to"
                  value={editAssignee}
                  onChange={e => {
                    const id = e.target.value
                    setEditAssignee(id)
                    const u = users.find(x => x.id === id)
                    updateBug(selectedBug.id, {
                      assignedUserId: id || null,
                      assignedUser: u ? { id: u.id, name: u.name, username: u.username, email: '', role: '' } as TaskUser : null,
                    })
                  }}
                  className="w-full text-xs bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 text-text-primary focus:outline-hidden focus:border-accent"
                >
                  <option value="">Unassigned</option>
                  {users.map(u => (
                    <option key={u.id} value={u.id}>{u.name ?? u.username}</option>
                  ))}
                </select>
              </div>
            )}

            {/* Description */}
            <div className="space-y-1">
              <label htmlFor="bug-description" className="text-[10px] uppercase tracking-wide text-text-muted">Description</label>
              <textarea id="bug-description"
                value={editDesc}
                onChange={e => setEditDesc(e.target.value)}
                onBlur={saveDetail}
                rows={6}
                placeholder="Steps to reproduce, expected vs actual behaviour, affected versions…"
                className="w-full text-xs bg-bg-raised border border-border-visible rounded-sm px-2 py-1.5 text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent resize-none"
              />
            </div>

            {/* Meta */}
            <div className="text-[10px] text-text-muted space-y-0.5">
              <p>Reported by <span className="text-text-secondary">{selectedBug.reportedBy}</span></p>
              <p>Created {new Date(selectedBug.createdAt).toLocaleDateString()}</p>
              {selectedBug.updatedAt !== selectedBug.createdAt && (
                <p>Updated {new Date(selectedBug.updatedAt).toLocaleDateString()}</p>
              )}
            </div>
          </div>

          {/* Footer */}
          <div className="p-3 border-t border-border-subtle">
            <button
              onClick={() => deleteBug(selectedBug.id)}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-sm border border-border-subtle text-text-muted text-xs hover:border-status-error hover:text-status-error transition-colors"
            >
              <Trash2 size={13} /> Delete Bug
            </button>
          </div>
        </aside>
      )}

      {/* ── Create modal ─────────────────────────────────────────────────────── */}
      {modal && (
        <CreateEntityModal
          title="Report a Bug"
          onClose={() => setModal(false)}
          onSubmit={createBug}
          submitLabel="Report Bug"
          submitting={saving}
          submitDisabled={!form.title.trim()}
        >
          {createError && <p className="text-xs text-status-error mb-2">{createError}</p>}
          <div className="space-y-1">
            <label htmlFor="bug-title-2" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Title *</label>
            <input id="bug-title-2"
              value={form.title}
              onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
              onKeyDown={e => e.key === 'Enter' && createBug()}
              placeholder="Short description of the bug"
              className="w-full px-3 py-2 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent"
              autoFocus
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="bug-severity-2" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Severity</label>
              <select id="bug-severity-2"
                value={form.severity}
                onChange={e => setForm(f => ({ ...f, severity: e.target.value }))}
                className="w-full px-3 py-2 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary focus:outline-hidden focus:border-accent"
              >
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="bug-area" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Area</label>
              <input id="bug-area"
                value={form.area}
                onChange={e => setForm(f => ({ ...f, area: e.target.value }))}
                placeholder="e.g. Auth, Traefik"
                className="w-full px-3 py-2 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent"
              />
            </div>
          </div>
          <div>
            <label htmlFor="bug-description-2" className="text-[10px] text-text-muted uppercase tracking-wide mb-1 block">Description</label>
            <textarea id="bug-description-2"
              value={form.description}
              onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
              rows={4}
              placeholder="Steps to reproduce, expected vs actual behaviour…"
              className="w-full px-3 py-2 text-sm rounded-sm border border-border-visible bg-bg-raised text-text-primary placeholder-text-muted focus:outline-hidden focus:border-accent resize-none"
            />
          </div>
        </CreateEntityModal>
      )}
    </div>
  )
}
