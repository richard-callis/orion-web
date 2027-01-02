import { apiFetch, ApiError, errorMessage } from '@/lib/api'
import { holdBack } from '@/lib/hold-back'
import type { Note } from './wiki'

export interface Draft { id: string; title: string; content: string; folder: string; labels: string; stored?: string[] }
export interface Editing { draft: Draft; saved: Draft; at: string; moving?: boolean; busy?: boolean; error?: string; theirs?: Note; gone?: boolean }

export const toDraft = ({ id, title, content, folder, tags }: Note): Draft =>
  ({ id, title, content, folder, ...(Array.isArray(tags) ? { labels: tags.join(', '), stored: tags } : { labels: '' }) })
/** The labels as they are stored: tags. A stored one with a comma stays whole while the field still holds it. */
function tagsOf({ labels = '', stored = [] }: { labels?: string; stored?: string[] }) {
  const whole = stored.filter(t => typeof t === 'string' && t.includes(',')).sort((a, b) => b.length - a.length)
  const parts = labels.split(','), tags: string[] = []
  while (parts.length) {
    const kept = whole.find(t => parts.slice(0, t.split(',').length).join(',').trim() === t.trim())
    tags.push(kept ?? parts[0].trim())
    parts.splice(0, kept ? kept.split(',').length : 1)
  }
  return [...new Set(tags.filter(Boolean))]
}
const sameLabels = (a: Draft, b: Draft) => JSON.stringify(tagsOf(a)) === JSON.stringify(tagsOf(b))
const folderName = (folder: string) => folder.trim() || 'General' // as it is stored
const FIELDS = ['title', 'content', 'folder', 'labels'] as const
export const edited = (e: Editing) => FIELDS.filter(f => f === 'labels' ? !sameLabels(e.draft, e.saved)
  : f === 'folder' ? folderName(e.draft[f]) !== folderName(e.saved[f]) : e.draft[f] !== e.saved[f])
// A page deleted elsewhere is stored nowhere: all of its text is unsaved.
export const unsaved = (e: Editing | null) => !!e && (!!e.gone || edited(e).length > 0)
// Labels count only when they were changed here: otherwise they are not sent.
const same = (a: Draft, b: Draft, labels: boolean) =>
  a.title.trim() === b.title.trim() && a.content === b.content && a.folder === b.folder && (!labels || sameLabels(a, b))

/** What the server would refuse (UpdateNoteSchema), in plain words. `labels` only when they are sent. */
export function problem({ title, content, labels, stored }: { title: string; content: string; labels?: string; stored?: string[] }) {
  if (!title.trim()) return { field: 'title', message: 'Give the page a title' } as const
  if (content.length > 50_000) return { field: 'content', message: 'The text is longer than 50,000 characters' } as const
  const tags = tagsOf({ labels, stored })
  if (tags.length > 10) return { field: 'labels', message: 'A page can have 10 labels at most' } as const
  if (tags.some(t => t.length > 50)) return { field: 'labels', message: 'A label is longer than 50 characters' } as const
}
/** The problem of what a save would send: a new page sends everything. */
export const draftProblem = (e: Editing) =>
  problem({ ...e.draft, labels: !e.draft.id || e.gone || edited(e).includes('labels') ? e.draft.labels : '' })

/**
 * Creates a new page, or sends the changed fields with the version they were made on (`at`), so that
 * the server refuses to write over a newer one. `theirs` is that newer one, `gone` a deleted page.
 */
export async function saveDraft(open: Editing, at: string, again = true): Promise<{ note?: Note; theirs?: Note; gone?: boolean; error?: string }> {
  const { draft, saved } = open
  const wrong = draftProblem(open)
  if (wrong) return { error: wrong.message }
  const tags = tagsOf(draft)
  const all = { title: draft.title, content: draft.content, folder: folderName(draft.folder), tags }
  const changed = edited(open)
  const patch = Object.fromEntries(changed.map(f => f === 'labels' ? ['tags', tags] : [f, all[f]]))
  const labelled = changed.includes('labels')
  const body = draft.id ? { ...patch, ifUpdatedAt: at } : { ...all, tags: tags.length ? tags : undefined }
  try {
    return { note: await apiFetch<Note>(draft.id ? `/api/notes/${draft.id}` : '/api/notes', { method: draft.id ? 'PUT' : 'POST', body }) }
  } catch (e) {
    if (draft.id && e instanceof ApiError && e.status === 404) return { gone: true }
    const theirs = e instanceof ApiError && e.status === 409 ? (e.body as { note?: Note }).note : undefined
    if (!theirs) return { error: errorMessage(e) }
    const stored = toDraft(theirs)
    const sent = { ...saved, ...patch, labels: labelled ? draft.labels : saved.labels }
    if (same(stored, sent, labelled)) return { note: theirs } // stored already: the reply was lost
    // Only the version moved (a pin, a tag): sent again, and still checked in the update itself.
    if (again && same(stored, saved, labelled)) return saveDraft(open, theirs.updatedAt, false)
    return { theirs }
  }
}

/** Every way out of the editor goes through this: with unsaved text it asks before `go` runs. */
export const guardLeaving = (isUnsaved: () => boolean, ask: () => Promise<boolean>, drop: () => void) =>
  async (go: () => void) => {
    if (isUnsaved() && !(await ask())) return
    drop()
    go()
  }

/** The ways out that no button of the page handles: closing or reloading the tab, links (the menu), Back. */
export function watchLeaving(win: Window, isUnsaved: () => boolean, guard: (go: () => void) => unknown, push: (href: string) => void) {
  const here = { url: win.location.href, path: win.location.pathname, state: win.history.state }
  const unload = (e: Event) => { if (isUnsaved()) e.preventDefault() }
  const click = (e: MouseEvent) => {
    if (!isUnsaved() || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const a = (e.target as Element).closest<HTMLAnchorElement>('a[href]')
    // Other sites load a new document, which `unload` catches.
    if (!a || a.target === '_blank' || a.origin !== win.location.origin || a.getAttribute('href')!.startsWith('#')) return
    e.preventDefault() // next/link leaves a prevented click alone, and still closes the phone's menu
    // Asked after the click: the phone's menu closes on it, and would take the focus from the question.
    setTimeout(() => void guard(() => push(a.pathname + a.search + a.hash)))
  }
  const pop = (e: Event) => {
    if (!isUnsaved() || win.location.pathname === here.path) return
    e.stopImmediatePropagation() // Next must not render the other page yet
    win.history.pushState(here.state, '', here.url)
    void guard(() => win.history.back())
  }
  win.addEventListener('beforeunload', unload)
  win.addEventListener('click', click, true)
  const release = holdBack(pop)
  return () => {
    win.removeEventListener('beforeunload', unload)
    win.removeEventListener('click', click, true)
    release()
  }
}

type Confirm = (options: { title: string; message: string; confirmLabel: string; cancelLabel?: string }) => Promise<boolean>

interface Wiring {
  confirm: Confirm
  merge: (note: Note) => unknown
  onChange: (session: Editing | null) => void
  select: (id: string | null) => void
  refresh: () => unknown
  announce: () => void
  watch: (isUnsaved: () => boolean, guard: (go: () => void) => unknown) => () => void
}

/** The editing of the Wiki page, outside React so that it can be tested. */
export function editingSession({ confirm, merge, onChange, select, refresh, announce, watch }: Wiring) {
  let current: Editing | null = null
  let saving: Promise<boolean> | null = null
  let unwatch: (() => void) | undefined
  const stop = () => { unwatch?.(); unwatch = undefined }
  const set = (next: Editing | null) => {
    current = next
    if (next) unwatch ??= watch(held, guard)
    else stop()
    onChange(next)
  }
  // A running save counts as unsaved, so that leaving waits for it.
  const held = () => !!current?.busy || unsaved(current)
  // The one guard. A save that is still running is waited for before anything is asked.
  const guard = guardLeaving(held, async () => (await saving) || confirm({
    title: 'Leave without saving?',
    message: `Your changes to “${current?.draft.title.trim() || current?.saved.title}” are not saved and will be lost.`,
    confirmLabel: 'Lose the changes',
    cancelLabel: 'Keep editing',
  }), () => set(null))

  const save = (at?: string) => {
    if (!current || saving) return
    const open = at ? { ...current, at } : current // a chosen version stays, also for Try again
    if (open.draft.id && !unsaved(open)) return set(null)
    set({ ...open, busy: true, error: undefined, theirs: undefined })
    const sent = open.gone ? { ...open, draft: { ...open.draft, id: '' } } : open // stored as a new page
    saving = saveDraft(sent, open.at).then(async ({ note, theirs, gone, error }) => {
      const newest = note ?? theirs
      if (newest) await merge(newest)
      if (gone) void refresh()
      saving = null
      set(note ? null : { ...open, busy: false, theirs, error, gone: gone || open.gone })
      if (note) { select(note.id); announce() }
      return !!note
    })
  }

  return {
    stop,
    save,
    /** The page was deleted here: its editor closes without a question. */
    deleted(id: string) { if (current?.draft.id === id) set(null) },
    go: (id: string | null) => void guard(() => select(id)),
    cancel: () => void guard(() => {}),
    edit(note: Note, moving?: boolean) {
      const draft = toDraft(note)
      select(note.id)
      set({ draft, saved: draft, at: note.updatedAt, moving })
    },
    /** A new page is stored only when it is saved. */
    create: () => void guard(() => {
      const draft: Draft = { id: '', title: 'Untitled page', content: '', folder: 'General', labels: '' }
      set({ draft, saved: draft, at: '' })
    }),
    change(draft: Draft) {
      if (!current) return
      const was = draftProblem(current)?.message, now = draftProblem({ ...current, draft })?.message // a field's error follows
      set({ ...current, draft, error: was && current.error === was ? now : current.error })
    },
  }
}

/** Asks, naming the page, and deletes only on yes. */
export async function askDelete({ id, title }: { id: string; title: string }, confirm: Confirm, remove: (id: string) => Promise<unknown>) {
  if (!(await confirm({ title: 'Delete the page?', message: `“${title}” will be deleted. This cannot be undone.`, confirmLabel: 'Delete the page' }))) return false
  await remove(id)
  return true
}
