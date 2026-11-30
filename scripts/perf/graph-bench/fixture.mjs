// Synthetic knowledge-graph fixture with the live shape (~950 nodes, ~4.8k semantic + ~600 wikilink edges).
// Deterministic (seeded); titles are "Note 0001"-style, never real note titles.
export function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TYPES = ['note', 'note', 'note', 'wiki', 'wiki', 'runbook', 'llm-context']

export function makeFixture({ nodes: n = 950, semantic = 4760, wikilinks = 600, clusters = 25, seed = 1 } = {}) {
  const r = rng(seed)
  const nodes = Array.from({ length: n }, (_, i) => ({
    id: `n${String(i).padStart(4, '0')}`,
    title: `Note ${String(i + 1).padStart(4, '0')}${r() < 0.5 ? ' ' + 'x'.repeat(1 + Math.floor(r() * 22)) : ''}`,
    type: TYPES[Math.floor(r() * TYPES.length)],
    folder: `folder-${i % clusters}`,
    pinned: r() < 0.03,
  }))
  const weight = new Float64Array(n).fill(1) // preferential attachment => heavy-tailed degree
  const pick = (cluster) => {
    // 70% inside the source's cluster, otherwise anywhere; weighted by current degree
    let total = 0
    for (let i = 0; i < n; i++) if (cluster < 0 || i % clusters === cluster) total += weight[i]
    let x = r() * total
    for (let i = 0; i < n; i++) {
      if (cluster >= 0 && i % clusters !== cluster) continue
      x -= weight[i]
      if (x <= 0) return i
    }
    return n - 1
  }
  const seen = new Set()
  const links = []
  const add = (type, count) => {
    while (count > 0) {
      const a = Math.floor(r() * n)
      const b = pick(r() < 0.7 ? a % clusters : -1)
      const key = `${type}:${Math.min(a, b)}:${Math.max(a, b)}`
      if (a === b || seen.has(key)) continue
      seen.add(key)
      weight[a]++
      weight[b]++
      links.push({ source: nodes[a].id, target: nodes[b].id, type, ...(type === 'semantic' ? { score: +(0.5 + 0.5 * r() ** 2.5).toFixed(3) } : {}) })
      count--
    }
  }
  add('semantic', semantic)
  add('wikilink', wikilinks)
  return { nodes, links, counts: { wikilinks, semantic } }
}

/**
 * ~1.1 MB of markdown note bodies with [[wikilinks]] matching the fixture's wikilink edges.
 * Half of the links are written `[[Title|alias]]`; the current parser (wiki-links.ts) resolves those to the alias
 * (target = alias), which matches no note, so they add parse cost but no edges.
 */
export function makeContents(fx, bytes = 1.1e6, seed = 2) {
  const r = rng(seed)
  const words = Array.from({ length: 400 }, (_, i) => 'w' + (i * 7919).toString(36))
  const byId = new Map(fx.nodes.map((nd) => [nd.id, { id: nd.id, title: nd.title, content: '' }]))
  const titleOf = (id) => byId.get(id).title
  const per = Math.floor(bytes / fx.nodes.length)
  for (const nd of byId.values()) {
    let s = ''
    while (s.length < per) s += words[Math.floor(r() * words.length)] + (r() < 0.1 ? '\n\n' : ' ')
    nd.content = s
  }
  for (const l of fx.links) if (l.type === 'wikilink') byId.get(l.source).content += ` See [[${titleOf(l.target)}]] and [[${titleOf(l.target)}|alias]].`
  return [...byId.values()]
}
