'use client'
import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import useSWR from 'swr'
import { apiFetch, errorMessage, swrFetcher } from '@/lib/api'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useToast } from '@/components/ui/Toast'
import { askDelete, mayLeave, problem, saveQueue } from '@/components/notes/save-queue'
import { WikiEditor, WikiList, WikiPage, type Draft, type Note, type SaveStatus } from '@/components/notes/wiki'
import { WikiText } from '@/components/notes/WikiText'
import { Plus } from 'lucide-react'

const keepTab = (e: Event) => e.preventDefault() // the browser then warns before it unloads

export default function NotesPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const router = useRouter()
  const { data: notes, error, mutate } = useSWR<Note[]>('/api/notes', swrFetcher)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saveError, setSaveError] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<SaveStatus>('')
  const [leaving, setLeaving] = useState(false)
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<string[]>([])

  /** PUT a note and merge the server's copy into the list; throws on failure. */
  const put = async (id: string, body: Record<string, unknown>) => {
    const updated = await apiFetch<Note>(`/api/notes/${id}`, { method: 'PUT', body })
    await mutate(prev => prev?.map(n => n.id === id ? updated : n), { revalidate: false })
  }

  const [queue] = useState(() => saveQueue(async ({ id, title, content, folder }: Draft) => {
    try {
      const wrong = problem({ title, content })
      if (wrong) throw new Error(wrong.message)
      await put(id, { title, content, folder: folder.trim() || 'General' })
      setSaveError('')
      return true
    } catch (e) {
      setSaveError(errorMessage(e))
      setStatus('failed')
      return false
    }
  }, 800, unsaved => {
    window[unsaved ? 'addEventListener' : 'removeEventListener']('beforeunload', keepTab)
    if (!unsaved) setStatus('saved')
  }))
  // Leaving the Wiki saves what is pending, a failed draft once more; the toast outlives the page.
  useEffect(() => () => {
    void queue.flush().then(ok => {
      if (ok) return
      toast.error('Your last changes in the Wiki could not be saved.')
      queue.drop()
    })
  }, [queue, toast])

  /** Saves what is pending and closes the editor; after a failed save it asks before the text is dropped. */
  const leave = async () => {
    setLeaving(true)
    setSaveError('')
    const left = await mayLeave(queue, confirm, draft?.title.trim() || notes?.find(n => n.id === draft?.id)?.title)
    setLeaving(false)
    if (!left) return false
    setSaveError('')
    setDraft(null)
    return true
  }
  const go = async (id: string | null) => { if (await leave()) setSelectedId(id) }
  const edit = ({ id, title, content, folder }: Note, moving?: boolean, isNew?: boolean) => {
    setSaveError('')
    setStatus('')
    setSelectedId(id)
    setDraft({ id, title, content, folder, moving, isNew })
  }

  // Keyboard focus follows the step: to the page (or back to its row) on a phone, to the title after
  // editing, and on any width when what had it is gone.
  const editing = !!draft
  const last = useRef({ id: selectedId, editing })
  useEffect(() => {
    const was = last.current
    last.current = { id: selectedId, editing }
    if (editing || (was.id === selectedId && !was.editing)) return
    if (!(was.editing || document.activeElement === document.body || window.matchMedia('(max-width: 767px)').matches)) return
    const target = document.getElementById(selectedId ? 'wiki-title' : `wiki-${was.id}`)
    ;(target ?? document.getElementById('wiki-search') ?? document.getElementById('wiki-new'))?.focus()
  }, [selectedId, editing])

  const createNote = async () => {
    if (creating) return
    setCreating(true)
    try {
      if (!(await leave())) return
      const note = await apiFetch<Note>('/api/notes', { method: 'POST', body: { title: 'Untitled page', content: '', folder: 'General' } })
      await mutate(prev => [note, ...(prev ?? [])], { revalidate: false })
      edit(note, false, true)
    } catch (e) {
      toast.error(`Failed to create the page: ${errorMessage(e)}`)
    } finally {
      setCreating(false)
    }
  }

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

  const renderText = (content: string) => <WikiText content={content} notes={notes ?? []} onOpen={id => void go(id)} />

  const note = notes?.find(n => n.id === selectedId)
  const onPage = selectedId !== null
  const blocked = creating || (selectedId !== null && deleting.includes(selectedId))
  const empty = <p className="text-sm text-text-secondary">The wiki is empty. Write the first page with “New page”.</p>

  return (
    <div className="px-4 py-4 pb-7 md:px-8 md:pt-7 md:pb-14 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-accent">
      <div className="mx-auto flex max-w-[1104px] flex-col gap-4 md:gap-6">
        <header className={`${onPage ? 'hidden md:flex' : 'flex'} flex-col gap-3 md:flex-row md:items-start md:justify-between`}>
          <div>
            <h1 className="text-[21px] font-semibold tracking-tight md:text-2xl">Wiki</h1>
            <p className="mt-1.5 max-w-[68ch] text-sm text-text-secondary">What you and Orion know about the homelab. Orion reads it before it answers, and writes to it.</p>
          </div>
          <button id="wiki-new" onClick={createNote} disabled={!notes} aria-disabled={creating} className="disabled:opacity-60 aria-disabled:opacity-60 inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-accent px-3.5 text-sm font-semibold text-on-accent">
            <Plus aria-hidden size={16} />New page
          </button>
        </header>
        <nav aria-label="Parts of the Wiki" className={`${onPage ? 'hidden md:flex' : 'flex'} gap-6 border-b border-border-subtle text-sm`}>
          <span aria-current="page" className="flex min-h-11 items-center gap-2 border-b-2 border-accent font-semibold">
            Pages<span className="font-mono text-xs text-text-muted">{notes?.length}</span>
          </span>
          <Link href="/notes/graph" onClick={e => {
            if (!draft || e.metaKey || e.ctrlKey || e.shiftKey) return
            e.preventDefault()
            void leave().then(ok => { if (ok) router.push('/notes/graph') })
          }} className="flex min-h-11 items-center font-medium text-text-secondary hover:text-text-primary">Map</Link>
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
                ? <WikiList notes={notes} selectedId={selectedId} search={search} onSearch={setSearch} onSelect={id => void go(id)} />
                : !error && empty}
            </div>
            <div className={`${onPage ? '' : 'hidden md:block'} min-w-0 flex-1`}>
              {draft ? (
                <WikiEditor key={draft.id} draft={draft} error={saveError} status={status} busy={leaving} preview={renderText} onDone={() => void leave()}
                  onChange={d => { setDraft(d); setStatus('saving'); queue.change(d) }}
                  onRetry={() => { setSaveError(''); setStatus('saving'); queue.change(draft); void queue.flush() }} />
              ) : onPage ? (
                <WikiPage key={selectedId} note={note} notes={notes} blocked={blocked} onBack={() => void go(null)} onOpen={id => void go(id)}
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
