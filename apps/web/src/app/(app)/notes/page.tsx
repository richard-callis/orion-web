'use client'
import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import useSWR from 'swr'
import { apiFetch, errorMessage, swrFetcher } from '@/lib/api'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useToast } from '@/components/ui/Toast'
import { askDelete, guardLeaving, saveDraft, toDraft, unsaved, watchLeaving, type Draft, type Editing } from '@/components/notes/editing'
import { WikiEditor, WikiList, WikiPage, type Note } from '@/components/notes/wiki'
import { WikiText } from '@/components/notes/WikiText'
import { Plus } from 'lucide-react'

export default function NotesPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const router = useRouter()
  const { data: notes, error, mutate } = useSWR<Note[]>('/api/notes', swrFetcher)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [session, setSession] = useState<Editing | null>(null)
  const [search, setSearch] = useState('')
  const [deleting, setDeleting] = useState<string[]>([])
  const current = useRef<Editing | null>(null) // read by listeners, and after a save
  const saving = useRef<Promise<boolean> | null>(null)
  const setEditing = (next: Editing | null) => { current.current = next; setSession(next) }

  /** PUT a note and merge the server's copy into the list; throws on failure. */
  const put = async (id: string, body: Record<string, unknown>) => {
    const updated = await apiFetch<Note>(`/api/notes/${id}`, { method: 'PUT', body })
    await mutate(prev => prev?.map(n => n.id === id ? updated : n), { revalidate: false })
  }
  const merge = (note: Note) => mutate(prev => prev?.some(n => n.id === note.id)
    ? prev.map(n => n.id === note.id ? note : n) : [note, ...(prev ?? [])], { revalidate: false })

  // The one guard. A save that is still running is waited for before anything is asked.
  const [guard] = useState(() => guardLeaving(() => unsaved(current.current),
    async () => (await saving.current) || confirm({
      title: 'Leave without saving?',
      message: `Your changes to “${current.current?.draft.title.trim() || current.current?.saved.title}” are not saved and will be lost.`,
      confirmLabel: 'Lose the changes',
      cancelLabel: 'Keep editing',
    }),
    () => { current.current = null; setSession(null) }))
  const go = (id: string | null) => void guard(() => setSelectedId(id))
  const editing = !!session
  useEffect(() => editing ? watchLeaving(window, () => unsaved(current.current), guard, href => router.push(href)) : undefined, [editing, guard, router])

  const save = (at?: string) => {
    const open = current.current
    if (!open || saving.current) return
    if (open.draft.id && !unsaved(open)) return setEditing(null)
    setEditing({ ...open, busy: true, error: undefined, theirs: undefined })
    saving.current = saveDraft(open, at ?? open.at).then(async ({ note, theirs, error }) => {
      const newest = note ?? theirs
      if (newest) await merge(newest)
      saving.current = null
      if (current.current?.saved !== open.saved) return !!note // left in the meantime
      setEditing(note ? null : { ...open, busy: false, theirs, error })
      if (note) setSelectedId(note.id)
      return !!note
    })
  }
  const edit = (note: Note, moving?: boolean) => {
    const draft = toDraft(note)
    setSelectedId(note.id)
    setEditing({ draft, saved: draft, at: note.updatedAt, moving })
  }
  /** A new page is stored only when it is saved. */
  const createNote = () => void guard(() => {
    const draft: Draft = { id: '', title: 'Untitled page', content: '', folder: 'General' }
    setEditing({ draft, saved: draft, at: '' })
  })

  // Keyboard focus follows the step: to the page (or back to its row) on a phone, to the title after
  // editing, and on any width when what had it is gone.
  const last = useRef({ id: selectedId, editing })
  useEffect(() => {
    const was = last.current
    last.current = { id: selectedId, editing }
    if (editing || (was.id === selectedId && !was.editing)) return
    if (!(was.editing || document.activeElement === document.body || window.matchMedia('(max-width: 767px)').matches)) return
    const target = document.getElementById(selectedId ? 'wiki-title' : `wiki-${was.id}`)
    ;(target ?? document.getElementById('wiki-search') ?? document.getElementById('wiki-new'))?.focus()
  }, [selectedId, editing])

  const deleteNote = async (target: Note) => {
    try {
      if (!(await askDelete(target, confirm, id => {
        setDeleting(ids => [...ids, id])
        return apiFetch(`/api/notes/${id}`, { method: 'DELETE' })
      }))) return
      // Both in one step, so the focus effect no longer finds the deleted row.
      void mutate(prev => prev?.filter(n => n.id !== target.id), { revalidate: false })
      setSelectedId(cur => cur === target.id ? null : cur)
    } catch (e) {
      toast.error(`Failed to delete the page: ${errorMessage(e)}`)
    } finally {
      setDeleting(ids => ids.filter(id => id !== target.id))
    }
  }

  const renderText = (content: string) => <WikiText content={content} notes={notes ?? []} onOpen={go} />

  const note = notes?.find(n => n.id === selectedId)
  const onPage = editing || selectedId !== null
  const blocked = selectedId !== null && deleting.includes(selectedId)
  const empty = <p className="text-sm text-text-secondary">The wiki is empty. Write the first page with “New page”.</p>

  return (
    <div className="px-4 py-4 pb-7 md:px-8 md:pt-7 md:pb-14 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-accent">
      <div className="mx-auto flex max-w-[1104px] flex-col gap-4 md:gap-6">
        <header className={`${onPage ? 'hidden md:flex' : 'flex'} flex-col gap-3 md:flex-row md:items-start md:justify-between`}>
          <div>
            <h1 className="text-[21px] font-semibold tracking-tight md:text-2xl">Wiki</h1>
            <p className="mt-1.5 max-w-[68ch] text-sm text-text-secondary">What you and Orion know about the homelab. Orion reads it before it answers, and writes to it.</p>
          </div>
          <button id="wiki-new" onClick={createNote} disabled={!notes} className="disabled:opacity-60 inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-accent px-3.5 text-sm font-semibold text-on-accent">
            <Plus aria-hidden size={16} />New page
          </button>
        </header>
        <nav aria-label="Parts of the Wiki" className={`${onPage ? 'hidden md:flex' : 'flex'} gap-6 border-b border-border-subtle text-sm`}>
          <span aria-current="page" className="flex min-h-11 items-center gap-2 border-b-2 border-accent font-semibold">
            Pages<span className="font-mono text-xs text-text-muted">{notes?.length}</span>
          </span>
          <Link href="/notes/graph" className="flex min-h-11 items-center font-medium text-text-secondary hover:text-text-primary">Map</Link>
        </nav>
        {notes && error && <ErrorBanner message={`The wiki did not refresh: ${errorMessage(error)}`} onRetry={() => void mutate()} />}
        {!notes ? (error
          ? <ErrorBanner message={`The wiki did not load: ${errorMessage(error)}`} onRetry={() => void mutate()} />
          : <p role="status" className="animate-pulse text-sm text-text-muted">Loading the wiki…</p>
        ) : !notes.length && !onPage && !error ? (
          empty
        ) : (
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
            <div className={`${onPage ? 'hidden md:block' : ''} md:w-[232px] md:shrink-0`}>
              {notes.length
                ? <WikiList notes={notes} selectedId={selectedId} search={search} onSearch={setSearch} onSelect={go} />
                : !error && empty}
            </div>
            <div className={`${onPage ? '' : 'hidden md:block'} min-w-0 flex-1`}>
              {session ? (
                <WikiEditor key={session.saved.id} session={session} preview={renderText} onSave={save}
                  onChange={draft => setEditing({ ...session, draft })} onCancel={() => void guard(() => {})} />
              ) : onPage ? (
                <WikiPage key={selectedId} note={note} notes={notes} blocked={blocked} onBack={() => go(null)} onOpen={go}
                  onEdit={moving => note && !blocked && edit(note, moving)}
                  onPin={() => note && put(note.id, { pinned: !note.pinned }).catch(e => toast.error(`Failed to pin the page: ${errorMessage(e)}`))}
                  onDelete={() => note && !blocked && void deleteNote(note)}>
                  {note && renderText(note.content)}
                </WikiPage>
              ) : notes.length > 0 && (
                <p className="text-sm text-text-muted">Choose a page from the list.</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
