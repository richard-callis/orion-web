import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as any[], requests: [] as any[], notes: [] as any[], connections: [] as any[], noteQuery: null as any, connQuery: null as any }))
vi.mock('@/lib/db', () => ({
  prisma: {
    noteGraphLayout: { findMany: vi.fn(async () => h.rows) },
    note: { findMany: vi.fn(async (q: any) => { h.noteQuery = q; return h.notes }) },
    semanticConnection: { findMany: vi.fn(async (q: any) => { h.connQuery = q; return h.connections }) },
    systemSetting: { upsert: vi.fn(async (a: any) => { h.requests.push(a) }) },
  },
}))

import { attachSavedLayout, computeLayout, limitSemanticLinks, loadGraph, graphHash, parseTopK, resolveGraphMode } from './graph-layout'

const ids = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}` }))
const links = Array.from({ length: 60 }, (_, i) => ({ source: `n${i % 40}`, target: `n${(i * 7 + 3) % 40}` }))

describe('computeLayout', () => {
  it('is deterministic: same graph and ticks give the same positions, whatever the input order', async () => {
    const a = await computeLayout(ids, links, 100)
    expect(await computeLayout([...ids].reverse(), links, 100)).toEqual(a)
    expect(a.size).toBe(40)
    expect([...a.values()].every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(true)
    expect(await computeLayout(ids, links, 20)).not.toEqual(a)
  })
  it('handles an empty graph', async () => expect((await computeLayout([], [], 100)).size).toBe(0))
})

describe('graphHash', () => {
  it('is stable under ordering and changes with the nodes, edges or tick count', () => {
    const base = graphHash(100, ids, links, 5)
    expect(graphHash(100, [...ids].reverse(), [...links].reverse(), 5)).toBe(base)
    expect(graphHash(101, ids, links, 5)).not.toBe(base)
    expect(graphHash(100, ids.slice(1), links, 5)).not.toBe(base)
    expect(graphHash(100, ids, links.slice(1), 5)).not.toBe(base)
  })
  it('changes with the semantic top-k even when the edges are the same', () => {
    expect(graphHash(100, ids, links, 6)).not.toBe(graphHash(100, ids, links, 5))
    expect(graphHash(100, ids, links, 0)).not.toBe(graphHash(100, ids, links, 5))
  })
})

describe('resolveGraphMode', () => {
  it('the URL override wins; otherwise the setting', () => {
    expect([resolveGraphMode('saved', false), resolveGraphMode('live', true), resolveGraphMode(null, true), resolveGraphMode('x', false)]).toEqual([true, false, true, false])
  })
})

describe('attachSavedLayout', () => {
  const nodes = () => [{ id: 'a' }, { id: 'b' }] as any[]
  beforeEach(() => { h.rows = []; h.requests = [] })
  it('serves stored positions and queues nothing when the hash matches', async () => {
    h.rows = [{ noteId: 'a', x: 1, y: 2, layoutHash: 'H' }, { noteId: 'b', x: 3, y: 4, layoutHash: 'H' }]
    const n = nodes()
    await attachSavedLayout(n, 'H')
    expect(n).toEqual([{ id: 'a', x: 1, y: 2 }, { id: 'b', x: 3, y: 4 }])
    expect(h.requests).toEqual([])
  })
  it('hash mismatch: still serves what it has (the new node gets none) and queues a recompute', async () => {
    h.rows = [{ noteId: 'a', x: 1, y: 2, layoutHash: 'OLD' }]
    const n = nodes()
    await attachSavedLayout(n, 'H')
    expect(n[0]).toMatchObject({ x: 1, y: 2 })
    expect(n[1].x).toBeUndefined()
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0].create).toMatchObject({ key: 'notes.graph.layoutRequested', value: 'pending' })
  })
  it('nothing stored yet queues a recompute; a scoped caller (no hash) never does', async () => {
    await attachSavedLayout(nodes(), 'H')
    expect(h.requests).toHaveLength(1)
    await attachSavedLayout(nodes(), null)
    expect(h.requests).toHaveLength(1)
  })
})

describe('loadGraph', () => {
  const note = (id: string, title: string, content = '') => ({ id, title, content, type: 'note', folder: 'F', pinned: false })
  beforeEach(() => {
    h.notes = [note('a', 'Alpha', 'see [[Beta]]'), note('b', 'Beta')]
    h.connections = [{ sourceNoteId: 'a', targetNoteId: 'b', score: 0.9 }]
  })
  it('lists wikilinks then semantic edges, with the counts, and no x,y on the nodes', async () => {
    const g = await loadGraph({})
    expect(g.nodes).toEqual([{ id: 'a', title: 'Alpha', type: 'note', folder: 'F', pinned: false }, { id: 'b', title: 'Beta', type: 'note', folder: 'F', pinned: false }])
    expect(g.links).toEqual([{ source: 'a', target: 'b', type: 'wikilink' }, { source: 'a', target: 'b', type: 'semantic', score: 0.9 }])
    expect(g.counts).toEqual({ wikilinks: 1, semantic: 1, semanticDropped: 0 })
  })
  it('passes a scoped where through and limits semantic edges to the loaded ids at or above the threshold', async () => {
    const scope = { OR: [{ createdBy: 'u' }, { createdBy: null }] }
    await loadGraph(scope, true, 0.7)
    expect(h.noteQuery.where).toEqual(scope)
    expect(h.connQuery.where).toEqual({ score: { gte: 0.7 }, sourceNoteId: { in: ['a', 'b'] }, targetNoteId: { in: ['a', 'b'] } })
  })
  it('an unscoped load has no where; includeSemantic=false skips the semantic query', async () => {
    h.connQuery = null
    const g = await loadGraph({}, false)
    expect(h.noteQuery.where).toBeUndefined()
    expect(h.connQuery).toBeNull()
    expect(g.counts).toEqual({ wikilinks: 1, semantic: 0, semanticDropped: 0 })
  })
})

describe('limitSemanticLinks', () => {
  const sem = (source: string, target: string, score: number) => ({ source, target, type: 'semantic' as const, score })
  const key = (l: { source: string; target: string }) => `${l.source}>${l.target}`
  const star = [sem('h', 'a', 0.9), sem('h', 'b', 0.8), sem('h', 'c', 0.7), sem('h', 'd', 0.6), sem('h', 'e', 0.55), sem('a', 'b', 0.95)]
  it('keeps an edge that is in the top k of either end: leaves keep their only link, and only h>b (second for h and for b) goes at k=1', () => {
    expect(limitSemanticLinks(star, 1).map(key)).toEqual(['a>b', 'h>a', 'h>c', 'h>d', 'h>e'])
  })
  it('drops nothing when k reaches every degree', () => {
    expect(limitSemanticLinks(star, 2).map(key)).toEqual(['a>b', 'h>a', 'h>b', 'h>c', 'h>d', 'h>e'])
    expect(limitSemanticLinks(star, 10)).toHaveLength(6)
  })
  it('drops an edge only when both ends already have k stronger ones', () => {
    const mesh = [sem('a', 'b', 0.9), sem('a', 'c', 0.8), sem('b', 'c', 0.7), sem('a', 'd', 0.6), sem('b', 'd', 0.5)]
    expect(limitSemanticLinks(mesh, 1).map(key)).toEqual(['a>b', 'a>c', 'a>d'])
  })
  it('k=0 keeps everything, strongest first', () => expect(limitSemanticLinks(star, 0).map(key)).toEqual(['a>b', 'h>a', 'h>b', 'h>c', 'h>d', 'h>e']))
  it('breaks ties on score, then source id, then target id, whatever the input order', () => {
    const tied = [sem('c', 'd', 0.8), sem('a', 'c', 0.8), sem('a', 'b', 0.8), sem('b', 'c', 0.8)]
    expect(limitSemanticLinks(tied, 1).map(key)).toEqual(['a>b', 'a>c', 'c>d'])
    expect(limitSemanticLinks([...tied].reverse(), 1).map(key)).toEqual(['a>b', 'a>c', 'c>d'])
  })
  it('does not change its input and gives a self-link no slot', () => {
    const input = [sem('c', 'd', 0.95), sem('c', 'e', 0.94), sem('a', 'a', 0.9), sem('a', 'b', 0.8), sem('a', 'c', 0.7)]
    const copy = JSON.parse(JSON.stringify(input))
    expect(limitSemanticLinks(input, 2).map(key)).toEqual(['c>d', 'c>e', 'a>a', 'a>b', 'a>c'])
    expect(input).toEqual(copy)
  })
  it('drops a reverse duplicate together with its dropped pair', () => {
    expect(limitSemanticLinks([sem('a', 'x', 0.9), sem('b', 'y', 0.9), sem('a', 'b', 0.5), sem('b', 'a', 0.5)], 1).map(key)).toEqual(['a>x', 'b>y'])
  })
  it('counts distinct neighbours: a reverse duplicate stays with its pair and takes no extra slot', () => {
    const rows = [sem('a', 'b', 0.9), sem('b', 'a', 0.9), sem('a', 'c', 0.8), sem('c', 'x', 0.95), sem('c', 'y', 0.95)]
    expect(limitSemanticLinks(rows, 2).map(key)).toEqual(['c>x', 'c>y', 'a>b', 'b>a', 'a>c'])
  })
})

describe('parseTopK', () => {
  it.each([['0', 0], ['5', 5], ['50', 50]])('%s is %s', (p, k) => expect(parseTopK(p)).toBe(k))
  it.each([[null], [''], ['-1'], ['51'], ['2.5'], ['abc'], ['1e1']])('%s is ignored', p => expect(parseTopK(p)).toBeNull())
})

describe('loadGraph with topK', () => {
  const n = (id: string, title: string, content = '') => ({ id, title, content, type: 'note', folder: 'F', pinned: false })
  beforeEach(() => {
    h.notes = [n('a', 'Alpha', '[[Beta]] [[Gamma]]'), n('b', 'Beta'), n('c', 'Gamma'), n('d', 'Delta')]
    h.connections = [{ sourceNoteId: 'a', targetNoteId: 'b', score: 0.9 }, { sourceNoteId: 'b', targetNoteId: 'c', score: 0.8 }, { sourceNoteId: 'b', targetNoteId: 'd', score: 0.7 }, { sourceNoteId: 'c', targetNoteId: 'd', score: 0.6 }]
  })
  it('limits semantic edges only, counts what it dropped, and leaves wikilinks alone', async () => {
    const g = await loadGraph({}, true, 0.5, 1)
    expect(g.links.filter(l => l.type === 'wikilink')).toHaveLength(2)
    expect(g.links.filter(l => l.type === 'semantic').map(l => `${l.source}>${l.target}`)).toEqual(['a>b', 'b>c', 'b>d'])
    expect(g.counts).toEqual({ wikilinks: 2, semantic: 3, semanticDropped: 1 })
  })
  it('no limit by default', async () => expect((await loadGraph({})).counts).toEqual({ wikilinks: 2, semantic: 4, semanticDropped: 0 }))
})
