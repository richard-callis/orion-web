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

import { attachSavedLayout, computeLayout, loadGraph, graphHash, resolveGraphMode } from './graph-layout'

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
    const base = graphHash(100, ids, links)
    expect(graphHash(100, [...ids].reverse(), [...links].reverse())).toBe(base)
    expect(graphHash(101, ids, links)).not.toBe(base)
    expect(graphHash(100, ids.slice(1), links)).not.toBe(base)
    expect(graphHash(100, ids, links.slice(1))).not.toBe(base)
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
    expect(g.counts).toEqual({ wikilinks: 1, semantic: 1 })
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
    expect(g.counts).toEqual({ wikilinks: 1, semantic: 0 })
  })
})
