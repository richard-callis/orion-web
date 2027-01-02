'use client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Box, Check, FileText, Flag, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { parseWikilinks } from '@/lib/wiki-links'
import { draftProblem, edited, unsaved, type Draft, type Editing } from './editing'

export interface Note { id: string; title: string; content: string; folder: string; pinned: boolean; updatedAt: string; tags?: unknown }

const CARD = 'rounded-lg border border-border-subtle bg-bg-card'
const BTN = 'inline-flex min-h-11 items-center gap-2 rounded-md border border-border-visible bg-bg-raised px-3.5 text-sm font-medium'
const ICON = 'flex size-11 cursor-pointer list-none items-center justify-center rounded-md'
const ROW = 'flex min-h-11 w-full items-center gap-2 rounded-md pr-2.5 text-left hover:bg-bg-raised'
const NOTICE = 'grid gap-2 rounded-lg border border-status-warning bg-status-warning/10 p-3 text-[13px]'
const FIELD = 'min-h-11 w-full rounded-md border border-gray-500 bg-bg-page px-3 text-base text-text-primary md:text-sm'
const LABEL = 'grid min-w-0 content-start gap-1.5 text-[13px] font-medium text-text-secondary'
const HINT = 'text-xs font-normal text-text-muted'
const SEG = 'inline-flex min-h-11 cursor-pointer items-center rounded-full px-3.5 text-[13px] has-checked:bg-run-bg has-checked:text-run-text has-checked:ring-1 has-checked:ring-inset has-checked:ring-accent has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent'
const SIDE = `${CARD} px-5 py-[18px]`
export const key = (title: string) => title.trim().replace(/\s+/g, ' ').toLowerCase()
export const folderOf = (n: Note) => n.folder.trim() || 'General'
const groupOf = (n: Note) => n.pinned ? '/pinned' : folderOf(n)
const linked = (content: string) => parseWikilinks(content).map(l => key(l.title))

export function WikiList({ notes, selectedId, search, onSearch, onSelect }: {
  notes: Note[]; selectedId: string | null; search: string; onSearch: (v: string) => void; onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(() => new Map<string, boolean>()) // not an object: a folder may be called "constructor"
  const [revealed, setRevealed] = useState('')
  const q = search.trim().toLowerCase()
  const hits = notes.filter(n => n.title.trim().toLowerCase().includes(q) || n.content.toLowerCase().includes(q))
  const rest = hits.filter(n => !n.pinned)
  const groups = [
    { id: '/pinned', name: 'Pinned', Icon: Flag, pages: hits.filter(n => n.pinned) },
    ...[...new Set(rest.map(folderOf))].sort().map(f => ({ id: f, name: f, Icon: Box, pages: rest.filter(n => folderOf(n) === f) })),
  ].filter(g => g.pages.length)

  // A newly chosen or moved page opens its group, so that its row is there to go back to.
  const selected = notes.find(n => n.id === selectedId)
  const at = selected ? `${groupOf(selected)} ${selected.id}` : ''
  if (at !== revealed) {
    setRevealed(at)
    if (selected) setOpen(new Map(open).set(groupOf(selected), true))
  }

  return (
    <nav aria-label="Pages" className="flex flex-col gap-2">
      <input id="wiki-search" aria-label="Search the wiki" placeholder="Search the wiki" value={search} onChange={e => onSearch(e.target.value)} className={FIELD} />
      {q && !hits.length && <p role="status" className="px-2.5 text-sm text-text-muted">Nothing found for “{search}”.</p>}
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
        {groups.map(({ id, name, Icon, pages }) => {
          const shown = !!q || (open.get(id) ?? groups.length === 1)
          return (
            <li key={id}>
              <button aria-expanded={shown} onClick={() => { if (!q) setOpen(new Map(open).set(id, !shown)) }} className={`${ROW} pl-2.5 text-sm text-text-secondary`}>
                <Icon aria-hidden size={15} className="text-text-muted" />
                <span className="flex-1 truncate">{name}</span>
                <span className="font-mono text-xs text-text-muted">{pages.length}</span>
              </button>
              {shown && pages.map(n => (
                <button key={n.id} id={`wiki-${n.id}`} title={n.title} aria-current={n.id === selectedId || undefined}
                  onClick={() => { setOpen(new Map(open).set(id, true)); onSelect(n.id) }}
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

export function WikiPage({ note, notes, blocked, onBack, onOpen, onEdit, onPin, onDelete, children }: {
  note?: Note; notes: Note[]; blocked?: boolean; onBack: () => void; onOpen: (id: string) => void
  onEdit: (moving?: boolean) => void; onPin: () => void; onDelete: () => void; children?: ReactNode
}) {
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.open = false
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [])
  /** Closes the menu first; the focus on its button is where a dialog returns to. */
  const choose = (action: () => void) => {
    if (menu.current) menu.current.open = false
    menu.current?.querySelector('summary')?.focus()
    action()
  }
  const back = (
    <button onClick={onBack} className="flex min-h-11 items-center gap-1.5 self-start text-sm text-text-secondary md:hidden">
      <ArrowLeft aria-hidden size={16} />All pages
    </button>
  )
  if (!note) return (
    <div className={`${CARD} flex flex-col gap-2 p-5`}>
      {back}
      {/* The page can vanish in a refresh: focus that was on it moves here. */}
      <h2 id="wiki-title" tabIndex={-1} ref={e => { if (document.activeElement === document.body) e?.focus() }} className="text-xl font-semibold">This page is gone</h2>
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
      <article className={`${CARD} min-w-0 flex-1 p-4 [overflow-wrap:anywhere] md:px-6 md:py-[22px]`}>
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-[1_1_260px]">
            <h2 id="wiki-title" tabIndex={-1} className="text-xl font-semibold">{note.title}</h2>
            <p className="mt-0.5 text-[13px] text-text-muted">
              {folderOf(note)} · changed {changed(note.updatedAt)} · {Math.max(1, Math.ceil(note.content.split(/\s+/).length / 200))} min to read
            </p>
          </div>
          <button onClick={() => onEdit()} aria-disabled={blocked} className={`${BTN} ml-auto aria-disabled:opacity-60 md:ml-0`}><Pencil aria-hidden size={16} />Edit</button>
          <button onClick={onPin} aria-label={note.pinned ? 'Unpin this page' : 'Pin this page'} title={note.pinned ? 'Unpin this page' : 'Pin this page'}
            className={`${ICON} ${note.pinned ? 'text-accent' : 'text-text-secondary'}`}>
            <Flag aria-hidden size={18} fill={note.pinned ? 'currentColor' : 'none'} />
          </button>
          <details ref={menu} className="relative" onBlur={e => {
            if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false
          }} onKeyDown={e => {
            if (e.key !== 'Escape') return
            e.currentTarget.open = false
            e.currentTarget.querySelector('summary')?.focus()
          }}>
            <summary aria-label="More: move, delete" title="More: move, delete" className={`${ICON} text-text-secondary`}><MoreHorizontal aria-hidden size={18} /></summary>
            <div tabIndex={-1} className={`${CARD} absolute right-0 z-10 w-56 p-1 shadow-2xl`}>
              <button onClick={() => choose(() => onEdit(true))} aria-disabled={blocked} className={`${ROW} pl-2.5 text-sm aria-disabled:opacity-60`}>Move to another folder</button>
              <button onClick={() => choose(onDelete)} aria-disabled={blocked} className={`${ROW} pl-2.5 text-sm text-red-400 aria-disabled:opacity-60`}>Delete the page</button>
            </div>
          </details>
        </div>
        <div className="mt-3.5 max-w-[70ch]">{children}</div>
      </article>
      {links.length > 0 && (
        <aside aria-label="Links" className={`${CARD} shrink-0 px-5 py-[18px] [overflow-wrap:anywhere] xl:w-60`}>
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

export function WikiEditor({ session, folders, blocked, preview, onChange, onSave, onCancel, onWiki, onDelete }: {
  session: Editing; folders: string[]; blocked?: boolean; preview: (content: string) => ReactNode
  onChange: (d: Draft) => void; onSave: (at?: string) => void; onCancel: () => void; onWiki: () => void; onDelete?: () => void
}) {
  const { draft, saved, error, theirs, gone, moving, busy } = session
  const [previewing, setPreviewing] = useState(false)
  const [naming, setNaming] = useState(false) // a new folder is being typed
  const section = useRef<HTMLElement>(null)
  const found = draftProblem(session), wrong = error && error === found?.message ? found.field : undefined
  const title = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLSelectElement>(null)
  // Not autoFocus: a confirm dialog that is closing would take the focus back.
  useEffect(() => { setPreviewing(false); setNaming(false); (moving ? folder : title).current?.focus() }, [saved, moving])
  const notice = useRef<HTMLDivElement>(null) // it opens below the fold
  useEffect(() => { notice.current?.scrollIntoView({ block: 'nearest' }) }, [theirs, gone, busy])
  const mine = edited(session).map(f => f === 'content' ? 'text' : f).join(', ')
  const mark = (field: string) => wrong === field ? { 'aria-invalid': true, 'aria-describedby': 'wiki-save-error' } : {}
  const wait = busy || blocked
  const again = (at?: string) => { if (wait) return; section.current?.focus(); onSave(at) } // its button vanishes: keep the focus
  const name = draft.id ? saved.title : 'New page'
  const heading = draft.id ? 'Edit the page' : 'New page'
  const stored = saved.folder.trim() || 'General'
  const current = draft.folder.trim() || 'General'
  const choices = [...new Set(['General', stored, ...(naming ? [] : [current]), ...folders])].sort()
  const pick = (value: string) => {
    setNaming(!value)
    onChange({ ...draft, folder: value })
  }
  return (
    <section ref={section} tabIndex={-1} aria-label={heading} className="group flex flex-col gap-4 [overflow-wrap:anywhere] md:gap-6">
      <nav aria-label="You are here" className="-my-3 hidden min-h-5 flex-wrap items-center gap-2 text-[13px] text-text-muted md:flex">
        <button onClick={onWiki} className="inline-flex min-h-11 items-center hover:text-text-primary">Wiki</button><span aria-hidden>/</span>
        {draft.id && <><button onClick={onCancel} className="inline-flex min-h-11 items-center text-left hover:text-text-primary">{name}</button><span aria-hidden>/</span></>}
        <span aria-current="page" className="text-text-secondary">{draft.id ? 'Edit' : name}</span>
      </nav>
      <button onClick={draft.id ? onCancel : onWiki} className="-mt-2.5 -mb-3.5 flex min-h-11 items-center gap-1.5 self-start text-left text-sm text-text-secondary md:hidden">
        <ArrowLeft aria-hidden size={16} className="shrink-0" />{draft.id ? name : 'All pages'}
      </button>
      <h1 className="text-[21px] font-semibold tracking-tight md:text-2xl">{heading}</h1>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-6">
        {/* Below lg the two columns dissolve, and `order` puts the cards one under the other. */}
        <div className="contents min-w-0 flex-1 lg:flex lg:flex-col lg:gap-6">
          <div className={`${CARD} order-1 grid grid-cols-[minmax(0,1fr)] gap-3 p-5 max-md:[&_*]:scroll-mb-60`}>
            <label className={LABEL}>Title<input ref={title} value={draft.title} maxLength={200} readOnly={busy} {...mark('title')}
              onFocus={e => { if (!draft.id && draft.title === saved.title) e.target.select() }} onChange={e => onChange({ ...draft, title: e.target.value })} className={FIELD} /></label>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2">
              <div className="grid min-w-0 content-start gap-3">
                <label className={LABEL}>Folder
                  <select ref={folder} aria-label="Folder" value={naming ? '' : current} disabled={busy} onChange={e => pick(e.target.value)} className={FIELD}>
                    {choices.map(f => <option key={f} value={f}>{f}</option>)}
                    <option value="">New folder…</option>
                  </select>
                </label>
                {naming && (
                  <div className="grid gap-1.5">
                    <label className={LABEL}>New folder<input value={draft.folder} maxLength={100} readOnly={busy} aria-describedby="wiki-folder-hint"
                      onChange={e => onChange({ ...draft, folder: e.target.value })} className={FIELD} /></label>
                    <p id="wiki-folder-hint" className={HINT}>Left blank, the page is saved in General.</p>
                  </div>
                )}
              </div>
              <div className="grid min-w-0 content-start gap-1.5">
                <label className={LABEL}>Labels<input value={draft.labels} readOnly={busy} {...mark('labels')}
                  aria-describedby={wrong === 'labels' ? 'wiki-labels-hint wiki-save-error' : 'wiki-labels-hint'}
                  onChange={e => onChange({ ...draft, labels: e.target.value })} className={FIELD} /></label>
                <p id="wiki-labels-hint" className={HINT}>Separate with commas.</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <div role="radiogroup" aria-label="Show" className="flex gap-2 py-1">
                {['Write', 'Preview'].map(way => (
                  <label key={way} className={`${SEG} bg-bg-raised text-text-secondary`}>
                    <input type="radio" name="wiki-show" checked={previewing === (way === 'Preview')} onChange={() => setPreviewing(way === 'Preview')} className="sr-only" />{way}
                  </label>
                ))}
              </div>
              <span className="ml-auto hidden text-xs text-text-muted md:inline">Markdown. Two square brackets link to another page.</span>
            </div>
            {previewing ? preview(draft.content) : (
              <textarea rows={14} aria-label="Text of the page" spellCheck={false} value={draft.content} readOnly={busy} {...mark('content')}
                onChange={e => onChange({ ...draft, content: e.target.value })} className={`${FIELD} resize-y py-2.5 font-mono leading-relaxed md:text-[13px]`} />
            )}
          </div>
          <div className="sticky bottom-0 z-[2] group-has-[textarea:focus]:static order-3 -mx-4 flex flex-col gap-2.5 bg-bg-sidebar px-4 py-3 md:static md:mx-0 md:flex-row md:flex-wrap md:items-center md:gap-3 md:bg-transparent md:p-0" onMouseDown={e => { if (document.activeElement?.tagName === 'TEXTAREA' && (e.target as Element).closest('button')) e.preventDefault() }}>
            {error && <div id="wiki-save-error" className="md:basis-full"><ErrorBanner message={`Not saved: ${error}. Your text is still here.`} onRetry={() => again()} retryLabel="Try again" /></div>}
            <p role="status" className="text-[13px] text-text-secondary md:flex-[1_1_160px]">{busy ? 'Saving…' : unsaved(session) ? 'Changed, not saved yet.' : ''}</p>
            {/* aria-disabled, not disabled: the buttons keep the focus while they wait. */}
            <button aria-disabled={busy} onClick={() => { if (!busy) onCancel() }} className={`${BTN} justify-center aria-disabled:opacity-60`}>Cancel</button>
            <button aria-disabled={wait} onClick={() => { if (!wait) onSave() }} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-accent px-[18px] text-sm font-semibold text-on-accent aria-disabled:opacity-60">
              <Check aria-hidden size={16} />{busy ? 'Saving…' : 'Save the page'}
            </button>
          </div>
          {/* Below the bar in the page, so that the sticky bar never covers them. */}
          {theirs && (
            <div ref={notice} role="alert" className={`${NOTICE} order-3`}>
              <p>Not saved: this page was changed elsewhere after you opened it. Your text is still here.</p>
              <details>
                <summary className="min-h-11 cursor-pointer content-center">See what is stored now</summary>
                <p className="font-semibold">{theirs.title} · {folderOf(theirs)}</p>
                <p>Labels: {Array.isArray(theirs.tags) && theirs.tags.length ? theirs.tags.join(', ') : 'none'}</p>
                <pre tabIndex={0} role="region" aria-label="Text stored now" className="max-h-40 overflow-auto whitespace-pre-wrap font-mono">{theirs.content}</pre>
              </details>
              {mine && <p>Saving yours replaces only what you changed: {mine}.</p>}
              <div className="flex flex-wrap gap-3">
                <button aria-disabled={wait} onClick={() => again(theirs.updatedAt)} className={`${BTN} aria-disabled:opacity-60`}>Save mine over it</button>
                <button onClick={onCancel} className={BTN}>Drop mine</button>
              </div>
            </div>
          )}
          {gone && !busy && (
            <div ref={notice} role="alert" className={`${NOTICE} order-3`}>
              <p>This page was deleted elsewhere. Your text is still here.</p>
              <div className="flex flex-wrap gap-3">
                <button aria-disabled={wait} onClick={() => again()} className={`${BTN} aria-disabled:opacity-60`}>Save as a new page</button>
                <button onClick={onCancel} className={BTN}>Drop mine</button>
              </div>
            </div>
          )}
        </div>
        <div className="contents w-[300px] shrink-0 lg:sticky lg:top-6 lg:flex lg:flex-col lg:gap-4">
          <div className={`${SIDE} order-2`}>
            <h2 className="text-[15px] font-semibold">Linking</h2>
            <p className="mt-1.5 text-[13px] text-text-secondary">Type the title of a page between two square brackets to link to it: [[Title of the page]].</p>
          </div>
          {draft.id && !gone && onDelete && (
            <div className={`${SIDE} order-4`}>
              <h2 className="text-[15px] font-semibold">Delete</h2>
              <p className="mt-1.5 mb-3 text-[13px] text-text-secondary">The page is removed.</p>
              <button aria-disabled={wait} onClick={() => { if (!wait) onDelete() }} className="inline-flex min-h-11 items-center gap-2 rounded-md border border-[#6b2a2a] bg-[#331a1a] px-3.5 text-sm font-medium text-status-error aria-disabled:opacity-60">
                <Trash2 aria-hidden size={16} />Delete the page
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
