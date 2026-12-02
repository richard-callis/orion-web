// The production edge limit (apps/web/src/lib/graph-layout.ts limitSemanticLinks, same rule): keep a semantic edge if it is among the
// K strongest distinct neighbours of either end (a reverse duplicate stays with its pair); ties on score, then source id, then target id. Wikilinks pass through. Used by page.mjs and run.mjs.
export const TOPK = 5
export function limitSemantic(links, k = TOPK) {
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const sem = links.filter((l) => l.type === 'semantic').sort((a, b) => b.score - a.score || cmp(a.source, b.source) || cmp(a.target, b.target))
  const nbrs = new Map(), keep = new Set()
  const room = (id, other) => { const s = nbrs.get(id); return !s || s.size < k || s.has(other) }
  const add = (id, other) => {
    if (id === other) return
    let s = nbrs.get(id)
    if (!s) nbrs.set(id, (s = new Set()))
    s.add(other)
  }
  for (const l of sem) {
    const keep_ = room(l.source, l.target) || room(l.target, l.source)
    if (keep_) { keep.add(l); add(l.source, l.target); add(l.target, l.source) }
  }
  return links.filter((l) => l.type !== 'semantic' || keep.has(l))
}
