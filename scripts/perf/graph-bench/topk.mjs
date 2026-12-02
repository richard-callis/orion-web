// The production edge limit (apps/web/src/lib/graph-layout.ts limitSemanticLinks, same rule): keep a semantic edge if it is in the
// top K by score of either end; ties on score, then source id, then target id. Wikilinks pass through. Used by page.mjs and run.mjs.
export const TOPK = 5
export function limitSemantic(links, k = TOPK) {
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const sem = links.filter((l) => l.type === 'semantic').sort((a, b) => b.score - a.score || cmp(a.source, b.source) || cmp(a.target, b.target))
  const seen = new Map(), keep = new Set()
  for (const l of sem) {
    if ((seen.get(l.source) ?? 0) < k || (seen.get(l.target) ?? 0) < k) keep.add(l)
    seen.set(l.source, (seen.get(l.source) ?? 0) + 1)
    if (l.target !== l.source) seen.set(l.target, (seen.get(l.target) ?? 0) + 1)
  }
  return links.filter((l) => l.type !== 'semantic' || keep.has(l))
}
