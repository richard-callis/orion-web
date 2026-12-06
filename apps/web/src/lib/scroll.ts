/** Minimal shape of a scroll container (an HTMLElement satisfies it). */
export interface ScrollBox {
  scrollHeight: number
  scrollTo?: (opts: { top: number; behavior?: 'auto' | 'smooth' }) => void
  scrollTop: number
}

/**
 * Scroll a message list to its end by moving only that container.
 * `element.scrollIntoView()` also scrolls every scrollable ancestor (including
 * overflow-hidden ones), which pushed headers and the page out of view.
 */
export function scrollToBottom(el: ScrollBox | null | undefined, behavior: 'auto' | 'smooth' = 'auto'): void {
  if (!el) return
  if (behavior === 'smooth' && typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior })
  else el.scrollTop = el.scrollHeight
}
