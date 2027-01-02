import { apiFetch, ApiError, errorMessage } from '@/lib/api'
import { holdBack } from '@/lib/hold-back'
import type { Note } from './wiki'

export interface Draft { id: string; title: string; content: string; folder: string }
export interface Editing { draft: Draft; saved: Draft; at: string; moving?: boolean; busy?: boolean; error?: string; theirs?: Note }

export const toDraft = ({ id, title, content, folder }: Note): Draft => ({ id, title, content, folder })
const FIELDS = ['title', 'content', 'folder'] as const
export const unsaved = (e: Editing | null) => !!e && FIELDS.some(f => e.draft[f] !== e.saved[f])

/** What the server would refuse (UpdateNoteSchema), in plain words. */
export function problem({ title, content }: { title: string; content: string }) {
  if (!title.trim()) return { field: 'title', message: 'Give the page a title' } as const
  if (content.length > 50_000) return { field: 'content', message: 'The text is longer than 50,000 characters' } as const
}

/**
 * Creates a new page, or sends the changed fields with the version they were made on (`at`), so that
 * the server refuses to write over a newer one. `theirs` is that newer one.
 */
export async function saveDraft({ draft, saved }: Editing, at: string): Promise<{ note?: Note; theirs?: Note; error?: string }> {
  const wrong = problem(draft)
  if (wrong) return { error: wrong.message }
  const all = { title: draft.title, content: draft.content, folder: draft.folder.trim() || 'General' }
  const changed = FIELDS.filter(f => draft[f] !== saved[f])
  const body = draft.id ? { ...Object.fromEntries(changed.map(f => [f, all[f]])), ifUpdatedAt: at } : all
  try {
    return { note: await apiFetch<Note>(draft.id ? `/api/notes/${draft.id}` : '/api/notes', { method: draft.id ? 'PUT' : 'POST', body }) }
  } catch (e) {
    const theirs = e instanceof ApiError && e.status === 409 ? (e.body as { note?: Note }).note : undefined
    return theirs ? { theirs } : { error: errorMessage(e) }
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
    void guard(() => push(a.pathname + a.search + a.hash))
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

type Confirm = (options: { title: string; message: string; confirmLabel: string }) => Promise<boolean>

/** Asks, naming the page, and deletes only on yes. */
export async function askDelete({ id, title }: { id: string; title: string }, confirm: Confirm, remove: (id: string) => Promise<unknown>) {
  if (!(await confirm({ title: 'Delete the page?', message: `“${title}” will be deleted. This cannot be undone.`, confirmLabel: 'Delete the page' }))) return false
  await remove(id)
  return true
}
