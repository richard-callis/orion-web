'use client'
import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import useSWR from 'swr'
import { apiFetch, ApiError, errorMessage, swrFetcher } from '@/lib/api'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useToast } from '@/components/ui/Toast'
import { askDelete, editingSession, watchLeaving, type Editing } from '@/components/notes/editing'
import { folderOf, WikiEditor, WikiList, WikiPage, type Note } from '@/components/notes/wiki'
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
  /** PUT a note and merge the server's copy into the list; throws on failure. */
  const put = async (id: string, body: Record<string, unknown>) => {
    const updated = await apiFetch<Note>(`/api/notes/${id}`, { method: 'PUT', body })
    await mutate(prev => prev?.map(n => n.id === id ? updated : n), { revalidate: false })
  }
  const merge = (note: Note) => mutate(prev => prev?.some(n => n.id === note.id)
    ? prev.map(n => n.id === note.id ? note : n) : [note, ...(prev ?? [])], { revalidate: false })

  const [edits] = useState(() => editingSession({
    confirm, merge, onChange: setSession, select: setSelectedId,
    refresh: () => mutate(), announce: () => toast.success('Page saved'),
    watch: (isUnsaved, guard) => watchLeaving(window, isUnsaved, guard, href => router.push(href)),
  }))
  useEffect(() => edits.stop, [edits])
  const editing = !!session

  // Keyboard focus follows the step: to the page (or back to its row) on a phone, to the title after
  // editing, and on any width when what had it is gone.
  const last = useRef({ id: selectedId, editing })
  useEffect(() => {
    const was = last.current
    last.current = { id: selectedId, editing }
    if (editing || (was.id === selectedId && !was.editing)) return
    if (!(was.editing || document.activeElement === document.body || window.matchMedia('(max-width: 767px)').matches)) return
    const target = document.getElementById(selectedId ? 'wiki-title' : was.id ? `wiki-${was.id}` : 'wiki-new')
    ;(target ?? document.getElementById('wiki-search') ?? document.getElementById('wiki-new'))?.focus()
  }, [selectedId, editing])

  const deleteNote = async (target: Note) => {
    try {
      if (!(await askDelete(target, confirm, id => {
        setDeleting(ids => [...ids, id])
        return apiFetch(`/api/notes/${id}`, { method: 'DELETE' }).catch(e => { if (!(e instanceof ApiError && e.status === 404)) throw e }) // 404: already deleted
      }))) return
      // Both in one step, so the focus effect no longer finds the deleted row.
      void mutate(prev => prev?.filter(n => n.id !== target.id), { revalidate: false })
      setSelectedId(cur => cur === target.id ? null : cur)
      edits.deleted(target.id)
    } catch (e) {
      toast.error(`Failed to delete the page: ${errorMessage(e)}`)
    } finally {
      setDeleting(ids => ids.filter(id => id !== target.id))
    }
  }

  const renderText = (content: string) => <WikiText content={content} notes={notes ?? []} onOpen={edits.go} />

  const note = notes?.find(n => n.id === selectedId)
  const onPage = editing || selectedId !== null
  const blocked = selectedId !== null && deleting.includes(selectedId)
  const empty = <p className="text-sm text-text-secondary">The wiki is empty. Write the first page with “New page”.</p>

  return (
    <div className="px-4 py-4 pb-7 md:px-8 md:pt-7 md:pb-14 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-accent">
      <div className="mx-auto flex max-w-[1104px] flex-col gap-4 md:gap-6">
        {/* Hidden, not removed, while editing: the list keeps its search and open folders. */}
        <header className={`${session ? 'hidden' : onPage ? 'hidden md:flex' : 'flex'} flex-col gap-3 md:flex-row md:items-start md:justify-between`}>
          <div>
            <h1 className="text-[21px] font-semibold tracking-tight md:text-2xl">Wiki</h1>
            <p className="mt-1.5 max-w-[68ch] text-sm text-text-secondary">What you and Orion know about the homelab. Orion reads it before it answers, and writes to it.</p>
          </div>
          <button id="wiki-new" onClick={edits.create} disabled={!notes} className="disabled:opacity-60 inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-accent px-3.5 text-sm font-semibold text-on-accent">
            <Plus aria-hidden size={16} />New page
          </button>
        </header>
        <nav aria-label="Parts of the Wiki" className={`${session ? 'hidden' : onPage ? 'hidden md:flex' : 'flex'} gap-6 border-b border-border-subtle text-sm`}>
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
        ) : (<>
          {session && (
            <WikiEditor key={session.saved.id} session={session} preview={renderText} onSave={edits.save} onChange={edits.change}
              onCancel={edits.cancel} onWiki={() => edits.go(null)} blocked={blocked} folders={[...new Set(notes.map(folderOf))]}
              onDelete={note && (() => void deleteNote(note))} />
          )}
          <div className={session ? 'hidden' : 'flex flex-col gap-4 md:flex-row md:items-start md:gap-6'}>
            <div className={`${onPage ? 'hidden md:block' : ''} md:w-[232px] md:shrink-0`}>
              {notes.length
                ? <WikiList notes={notes} selectedId={session && !session.draft.id ? null : selectedId} search={search} onSearch={setSearch} onSelect={edits.go} />
                : !error && empty}
            </div>
            <div className={`${onPage ? '' : 'hidden md:block'} min-w-0 flex-1`}>
              {onPage && !session ? (
                <WikiPage key={selectedId} note={note} notes={notes} blocked={blocked} onBack={() => edits.go(null)} onOpen={edits.go}
                  onEdit={moving => note && !blocked && edits.edit(note, moving)}
                  onPin={() => note && put(note.id, { pinned: !note.pinned }).catch(e => toast.error(`Failed to pin the page: ${errorMessage(e)}`))}
                  onDelete={() => note && !blocked && void deleteNote(note)}>
                  {note && renderText(note.content)}
                </WikiPage>
              ) : !session && notes.length > 0 && (
                <p className="text-sm text-text-muted">Choose a page from the list.</p>
              )}
            </div>
          </div>
        </>)}
      </div>
    </div>
  )
}
