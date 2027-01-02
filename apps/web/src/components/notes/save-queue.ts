/** Autosave: one pending draft, saved in order. flush() resolves false while the last save has failed. */
export function saveQueue<T>(save: (draft: T) => Promise<boolean>, delay = 800) {
  let pending: T | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = Promise.resolve(true)
  const flush = () => {
    clearTimeout(timer)
    const draft = pending
    pending = null
    if (draft !== null) last = last.then(() => save(draft))
    return last
  }
  return {
    flush,
    change(draft: T) { pending = draft; clearTimeout(timer); timer = setTimeout(flush, delay) },
    drop() { clearTimeout(timer); pending = null; last = Promise.resolve(true) },
  }
}
