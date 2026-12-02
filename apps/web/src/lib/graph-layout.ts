/**
 * Saved layout for Notes → Graph (flag notes.graph.savedLayout). The worker runs the same force engine the browser runs
 * (force-graph's: d3-force-3d, link + charge + center, default alphaDecay/velocityDecay, 2 dimensions) headless and
 * stores x,y per note; graph-data serves them. On a request: loadGraph (two queries, the wikilink parse, the top-k sort), the hash, one indexed read and, when the layout is stale, one upsert of the recompute request.
 */
import { createHash } from 'node:crypto'
import { forceSimulation, forceLink, forceManyBody, forceCenter } from 'd3-force-3d'
import { prisma } from '@/lib/db'
import { computeOutgoingEdges } from '@/lib/wiki-links'

export const DEFAULT_SEMANTIC_THRESHOLD = 0.5
/** Upper bound of notes.graph.semanticTopK (the registry's max); the topK query override is held to the same range. */
export const MAX_SEMANTIC_TOP_K = 50
/** SystemSetting row the web sets to ask the worker for a recompute ("now" skips the debounce). */
export const LAYOUT_REQUEST_KEY = 'notes.graph.layoutRequested'

export interface GraphNode { id: string; title: string; type: string; folder: string; pinned: boolean; x?: number; y?: number }
export interface GraphLink { source: string; target: string; type: 'wikilink' | 'semantic'; score?: number }
type NoteWhere = Record<string, unknown>

/** `?topK=N` as a limit: a whole number 0..MAX_SEMANTIC_TOP_K, otherwise null (use the setting). */
export function parseTopK(param: string | null): number | null {
  if (param === null || !/^\d{1,3}$/.test(param)) return null
  const k = Number(param)
  return k <= MAX_SEMANTIC_TOP_K ? k : null
}

/**
 * Keeps an edge if it is among the `k` strongest neighbours' edges of either of its notes (so no note loses all of its links among the
 * edges passed in; loadGraph passes the 5000 strongest). Neighbours are counted distinct: a reverse duplicate (b>a next to a>b) stays with its pair and takes no extra slot. Ties break on score, then source id, then target id; the result is in that order whatever order the input came in.
 * k <= 0 keeps everything. Wikilinks are not passed in here.
 */
export function limitSemanticLinks(links: GraphLink[], k: number): GraphLink[] {
  const ranked = [...links].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))
  if (!(k > 0)) return ranked
  const nbrs = new Map<string, Set<string>>()
  const room = (id: string, other: string) => { const s = nbrs.get(id); return !s || s.size < k || s.has(other) }
  const add = (id: string, other: string) => {
    if (id === other) return
    let s = nbrs.get(id)
    if (!s) nbrs.set(id, (s = new Set()))
    s.add(other)
  }
  return ranked.filter(l => {
    const keep = room(l.source, l.target) || room(l.target, l.source)
    if (keep) { add(l.source, l.target); add(l.target, l.source) }
    return keep
  })
}

/** The graph exactly as graph-data serves it (also what the worker lays out). `topK` limits semantic edges per note (0 = no limit). */
export async function loadGraph(noteWhere: NoteWhere, includeSemantic = true, threshold = DEFAULT_SEMANTIC_THRESHOLD, topK = 0) {
  const notes = await prisma.note.findMany({
    where: Object.keys(noteWhere).length ? noteWhere : undefined,
    orderBy: { updatedAt: 'desc' },
    take: 2000,
  })
  const nodes: GraphNode[] = notes.map((n: any) => ({ id: n.id, title: n.title, type: n.type, folder: n.folder, pinned: n.pinned }))
  const wikilinks: GraphLink[] = computeOutgoingEdges(notes.map((n: any) => ({ id: n.id, title: n.title, content: n.content ?? '' })))
    .map(e => ({ source: e.source, target: e.target, type: 'wikilink' as const }))
  let semantic: GraphLink[] = []
  let semanticDropped = 0
  if (includeSemantic) {
    // SOC2: scope edges to notes already in the (possibly caller-scoped) set — an edge to a note the caller cannot see would leak its id.
    const noteIds = notes.map((n: any) => n.id)
    const connections = await prisma.semanticConnection.findMany({
      select: { sourceNoteId: true, targetNoteId: true, score: true },
      where: { score: { gte: threshold }, sourceNoteId: { in: noteIds }, targetNoteId: { in: noteIds } },
      orderBy: { score: 'desc' },
      take: 5000,
    })
    const all = connections.map((c: any) => ({ source: c.sourceNoteId, target: c.targetNoteId, type: 'semantic' as const, score: c.score }))
    semantic = limitSemanticLinks(all, topK)
    semanticDropped = all.length - semantic.length
  }
  return { nodes, links: [...wikilinks, ...semantic], counts: { wikilinks: wikilinks.length, semantic: semantic.length, semanticDropped } }
}

/** ?graph=saved|live overrides the setting for one visit. */
export const resolveGraphMode = (param: string | null, flag: boolean): boolean => param === 'saved' ? true : param === 'live' ? false : flag

/** Version of a node+edge set, the tick count it is laid out with and the semantic top-k that selected the edges: any change means a recompute. */
export function graphHash(ticks: number, nodes: Pick<GraphNode, 'id'>[], links: Pick<GraphLink, 'source' | 'target'>[], topK: number): string {
  return createHash('sha256')
    .update(`${ticks}\nk${topK}\n${nodes.map(n => n.id).sort().join(',')}\n${links.map(l => `${l.source}>${l.target}`).sort().join(',')}`)
    .digest('hex').slice(0, 32)
}

/** Runs the browser's simulation headless for `ticks` ticks; same input gives the same positions (the engine's random source is a fixed-seed LCG). Yields to the event loop every 5 ticks so the worker's heartbeat keeps running. */
export async function computeLayout(nodes: Pick<GraphNode, 'id'>[], links: Pick<GraphLink, 'source' | 'target'>[], ticks: number): Promise<Map<string, [number, number]>> {
  const sim = nodes.length ? forceSimulation(nodes.map(n => ({ id: n.id })).sort((a, b) => (a.id < b.id ? -1 : 1)))
    .force('link', forceLink(links.map(l => ({ source: l.source, target: l.target }))).id((d: { id: string }) => d.id))
    .force('charge', forceManyBody())
    .force('center', forceCenter())
    .stop() : null
  for (let i = 0; sim && i < ticks; i++) {
    sim.tick()
    if (i % 5 === 4) await new Promise(resolve => setImmediate(resolve))
  }
  return new Map<string, [number, number]>((sim?.nodes() ?? []).map((n: { id: string; x: number; y: number }) => [n.id, [Math.round(n.x * 100) / 100, Math.round(n.y * 100) / 100]]))
}

/** Replaces the stored layout in one transaction. */
export async function saveLayout(layout: Map<string, [number, number]>, hash: string): Promise<void> {
  await prisma.$transaction([
    prisma.noteGraphLayout.deleteMany({}),
    prisma.noteGraphLayout.createMany({ data: [...layout].map(([noteId, [x, y]]) => ({ noteId, x, y, layoutHash: hash })) }),
  ])
}

/** Ask the worker for a recompute. Cheap and idempotent: an existing request is left alone, unless `immediate` upgrades it. */
export async function requestGraphLayout(immediate = false): Promise<void> {
  const value = immediate ? 'now' : 'pending'
  await prisma.systemSetting.upsert({ where: { key: LAYOUT_REQUEST_KEY }, create: { key: LAYOUT_REQUEST_KEY, value }, update: immediate ? { value } : {} })
}

/**
 * Puts stored x,y on the nodes (nodes without a stored position get none). With `currentHash` (a caller that sees the whole
 * graph), a missing or different stored hash queues a recompute; the positions already stored are still served.
 */
export async function attachSavedLayout(nodes: GraphNode[], currentHash: string | null): Promise<void> {
  const rows = await prisma.noteGraphLayout.findMany({ where: { noteId: { in: nodes.map(n => n.id) } } })
  const byId = new Map(rows.map(r => [r.noteId, r]))
  for (const n of nodes) { const r = byId.get(n.id); if (r) { n.x = r.x; n.y = r.y } }
  if (currentHash && nodes.length > 0 && (rows.length === 0 || rows.some(r => r.layoutHash !== currentHash))) await requestGraphLayout().catch(e => console.error('[graph-layout] recompute request failed:', e))
}
