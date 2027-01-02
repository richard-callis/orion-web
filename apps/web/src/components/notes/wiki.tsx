'use client'
import { useState, type ReactNode } from 'react'
import { ArrowLeft, Box, Check, FileText, Flag, MoreHorizontal, Pencil } from 'lucide-react'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { parseWikilinks } from '@/lib/wiki-links'

export interface Note { id: string; title: string; content: string; folder: string; pinned: boolean; updatedAt: string }
export type Draft = Pick<Note, 'id' | 'title' | 'content' | 'folder'> & { moving?: boolean }

const CARD = 'rounded-lg border border-border-subtle bg-bg-card'
const BTN = 'inline-flex min-h-11 items-center gap-2 rounded-md border border-border-visible bg-bg-raised px-3.5 text-sm font-medium'
const ICON = 'flex size-11 cursor-pointer list-none items-center justify-center rounded-md'
const ROW = 'flex min-h-11 w-full items-center gap-2 rounded-md pr-2.5 text-left hover:bg-bg-raised'
const FIELD = 'min-h-11 w-full rounded-md border border-gray-500 bg-bg-page px-3 text-base text-text-primary md:text-sm'
const key = (title: string) => title.trim().toLowerCase()
const linked = (content: string) => parseWikilinks(content).map(l => key(l.title))

export function WikiList({ notes, selectedId, search, onSearch, onSelect }: {
  notes: Note[]; selectedId: string | null; search: string; onSearch: (v: string) => void; onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const q = key(search)
  const hits = notes.filter(n => key(n.title).includes(q) || n.content.toLowerCase().includes(q))
  const rest = hits.filter(n => !n.pinned)
  const groups = [
    { id: '/pinned', name: 'Pinned', Icon: Flag, pages: hits.filter(n => n.pinned) },
    ...[...new Set(rest.map(n => n.folder))].sort().map(f => ({ id: f, name: f, Icon: Box, pages: rest.filter(n => n.folder === f) })),
  ].filter(g => g.pages.length)

  return (
    <nav aria-label="Pages" className="flex flex-col gap-2">
      <input aria-label="Search the wiki" placeholder="Search the wiki" value={search} onChange={e => onSearch(e.target.value)} className={FIELD} />
      {q && !hits.length && <p role="status" className="px-2.5 text-sm text-text-muted">Nothing found for “{search}”.</p>}
      <ul className="grid gap-0.5">
        {groups.map(({ id, name, Icon, pages }) => {
          const shown = !!q || (open[id] ?? (groups.length === 1 || pages.some(n => n.id === selectedId)))
          return (
            <li key={id}>
              <button aria-expanded={shown} onClick={() => setOpen({ ...open, [id]: !shown })} className={`${ROW} pl-2.5 text-sm text-text-secondary`}>
                <Icon aria-hidden size={15} className="text-text-muted" />
                <span className="flex-1 truncate">{name}</span>
                <span className="font-mono text-xs text-text-muted">{pages.length}</span>
              </button>
              {shown && pages.map(n => (
                <button key={n.id} id={`wiki-${n.id}`} aria-current={n.id === selectedId || undefined}
                  onClick={() => { setOpen({ ...open, [id]: true }); onSelect(n.id) }}
                  className={`${ROW} pl-[26px] text-[13px] ${n.id === selectedId ? 'bg-bg-raised font-semibold text-text-primary' : 'text-text-secondary'}`}>
                  <FileText aria-hidden size={15} className="shrink-0 text-text-muted" />
                  <span className="truncate">{n.title}</span>
                </button>
              ))}
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

function changed(iso: string) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86_400_000)
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(-days, 'day')
}

export function WikiPage({ note, notes, onBack, onOpen, onEdit, onPin, onDelete, children }: {
  note?: Note; notes: Note[]; onBack: () => void; onOpen: (id: string) => void
  onEdit: (moving?: boolean) => void; onPin: () => void; onDelete: () => void; children?: ReactNode
}) {
  const back = (
    <button onClick={onBack} className="flex min-h-11 items-center gap-1.5 self-start text-sm text-text-secondary md:hidden">
      <ArrowLeft aria-hidden size={16} />All pages
    </button>
  )
  if (!note) return (
    <div className={`${CARD} flex flex-col gap-2 p-5`}>
      {back}
      <h2 id="wiki-title" tabIndex={-1} className="text-xl font-semibold">This page is gone</h2>
      <p role="status" className="text-sm text-text-secondary">It was deleted, or you can no longer open it.</p>
    </div>
  )
  const out = new Set(linked(note.content))
  const others = notes.filter(n => n.id !== note.id)
  const links = [
    ['This page points to', others.filter(n => out.has(key(n.title)))] as const,
    ['Pages that point here', others.filter(n => linked(n.content).includes(key(note.title)))] as const,
  ].filter(([, pages]) => pages.length)

  return (
    <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:gap-6">
      {back}
      <article className={`${CARD} min-w-0 flex-1 p-4 md:px-6 md:py-[22px]`}>
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-[1_1_260px]">
            <h2 id="wiki-title" tabIndex={-1} className="text-xl font-semibold">{note.title}</h2>
            <p className="mt-0.5 text-[13px] text-text-muted">
              {note.folder} · changed {changed(note.updatedAt)} · {Math.max(1, Math.ceil(note.content.split(/\s+/).length / 200))} min to read
            </p>
          </div>
          <button onClick={() => onEdit()} className={BTN}><Pencil aria-hidden size={16} />Edit</button>
          <button onClick={onPin} aria-label={note.pinned ? 'Unpin this page' : 'Pin this page'} title={note.pinned ? 'Unpin this page' : 'Pin this page'}
            className={`${ICON} ${note.pinned ? 'text-accent' : 'text-text-secondary'}`}>
            <Flag aria-hidden size={18} fill={note.pinned ? 'currentColor' : 'none'} />
          </button>
          <details className="relative" onKeyDown={e => {
            if (e.key !== 'Escape') return
            e.currentTarget.open = false
            e.currentTarget.querySelector('summary')?.focus()
          }}>
            <summary aria-label="More: move, delete" title="More: move, delete" className={`${ICON} text-text-secondary`}><MoreHorizontal aria-hidden size={18} /></summary>
            <div className={`${CARD} absolute right-0 z-10 w-56 p-1 shadow-2xl`}>
              <button onClick={() => onEdit(true)} className={`${ROW} pl-2.5 text-sm`}>Move to another folder</button>
              <button onClick={onDelete} className={`${ROW} pl-2.5 text-sm text-red-400`}>Delete the page</button>
            </div>
          </details>
        </div>
        <div className="mt-3.5 max-w-[70ch]">{children}</div>
      </article>
      {links.length > 0 && (
        <aside aria-label="Links" className={`${CARD} shrink-0 px-5 py-[18px] xl:w-60`}>
          <h2 className="text-[15px] font-semibold">Links</h2>
          {links.map(([label, pages]) => (
            <div key={label}>
              <h3 className="mt-2.5 text-xs font-semibold text-text-muted">{label}</h3>
              {pages.map(n => <button key={n.id} onClick={() => onOpen(n.id)} className="flex min-h-11 items-center text-left text-[13px] text-accent">{n.title}</button>)}
            </div>
          ))}
        </aside>
      )}
    </div>
  )
}

export function WikiEditor({ draft, error, preview, onChange, onRetry, onDone }: {
  draft: Draft; error: string; preview: (content: string) => ReactNode
  onChange: (d: Draft) => void; onRetry: () => void; onDone: () => void
}) {
  const [previewing, setPreviewing] = useState(false)
  const label = 'grid gap-1.5 text-[13px] font-medium text-text-secondary'
  return (
    <section aria-label="Edit the page" className={`${CARD} flex flex-col gap-3 p-4 md:p-5`}>
      <label className={label}>Title<input autoFocus={!draft.moving} value={draft.title} onChange={e => onChange({ ...draft, title: e.target.value })} className={FIELD} /></label>
      <label className={label}>Folder<input autoFocus={draft.moving} value={draft.folder} onChange={e => onChange({ ...draft, folder: e.target.value })} className={FIELD} /></label>
      {previewing ? preview(draft.content) : (
        <label className={label}>Text of the page
          <textarea rows={14} spellCheck={false} value={draft.content} onChange={e => onChange({ ...draft, content: e.target.value })} className={`${FIELD} py-2.5 font-mono`} />
        </label>
      )}
      {error && <ErrorBanner message={`Not saved: ${error}. Your text is still here.`} onRetry={onRetry} retryLabel="Try again" />}
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1 text-[13px] text-text-secondary">Changes are saved as you type.</span>
        <button aria-pressed={previewing} onClick={() => setPreviewing(!previewing)} className={BTN}>Preview</button>
        <button onClick={onDone} className={BTN}><Check aria-hidden size={16} />Done</button>
      </div>
    </section>
  )
}
