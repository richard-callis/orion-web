/**
 * Autosave: one pending draft, saved in order. The draft is taken when its turn comes, so a slow
 * server gets only the newest text. A failed draft stays pending. flush() resolves false while the
 * last save has failed. `onUnsaved` is told whether anything is still to be saved.
 */
export function saveQueue<T>(save: (draft: T) => Promise<boolean>, delay = 800, onUnsaved: (unsaved: boolean) => void = () => {}) {
  let pending: T | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = Promise.resolve(true)
  const flush = () => {
    clearTimeout(timer)
    last = last.then(async ok => {
      const draft = pending
      pending = null
      if (draft === null) return ok
      const saved = await save(draft)
      if (!saved) pending ??= draft
      onUnsaved(pending !== null)
      return saved
    })
    return last
  }
  return {
    flush,
    pending: () => pending !== null,
    change(draft: T) { pending = draft; onUnsaved(true); clearTimeout(timer); timer = setTimeout(flush, delay) },
    drop() { clearTimeout(timer); pending = null; last = Promise.resolve(true); onUnsaved(false) },
  }
}

/** What the server would refuse (UpdateNoteSchema), in plain words. */
export function problem({ title, content }: { title: string; content: string }) {
  if (!title.trim()) return { field: 'title', message: 'Give the page a title' } as const
  if (content.length > 50_000) return { field: 'content', message: 'The text is longer than 50,000 characters' } as const
}

type Confirm = (options: { title: string; message: string; confirmLabel: string }) => Promise<boolean>

/** Saves everything that was typed; after a failed save it asks before the text is dropped. */
export async function mayLeave(queue: Pick<ReturnType<typeof saveQueue>, 'flush' | 'pending' | 'drop'>, confirm: Confirm, title?: string) {
  let ok: boolean
  do { ok = await queue.flush() } while (ok && queue.pending())
  if (ok) return true
  const leave = await confirm({
    title: 'Leave without saving?',
    message: `Your changes to “${title}” are not saved and will be lost.`,
    confirmLabel: 'Lose the changes',
  })
  if (leave) queue.drop()
  return leave
}

/** Asks, naming the page, and deletes only on yes. */
export async function askDelete({ id, title }: { id: string; title: string }, confirm: Confirm, remove: (id: string) => Promise<unknown>) {
  if (!(await confirm({ title: 'Delete the page?', message: `“${title}” will be deleted. This cannot be undone.`, confirmLabel: 'Delete the page' }))) return false
  await remove(id)
  return true
}
