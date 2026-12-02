import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ topK: 5, caller: null as any, flag: false, rows: [] as any[], requests: [] as any[], findManyFails: false }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: vi.fn(async () => h.caller) }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: vi.fn(async (k: string) => (k === 'notes.graph.savedLayout' ? h.flag : k === 'notes.graph.semanticTopK' ? h.topK : 100)) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    noteGraphLayout: { findMany: vi.fn(async () => { if (h.findManyFails) throw new Error('db down'); return h.rows }) },
    systemSetting: { upsert: vi.fn(async (a: any) => { h.requests.push(a) }) },
  },
}))
vi.mock('@/lib/graph-layout', async orig => ({
  ...(await orig<typeof import('@/lib/graph-layout')>()),
  loadGraph: vi.fn(async (..._a: unknown[]) => ({
    nodes: [{ id: 'a', title: 'A', type: 'note', folder: 'F', pinned: false }, { id: 'b', title: 'B', type: 'wiki', folder: 'F', pinned: true }],
    links: [{ source: 'a', target: 'b', type: 'wikilink' }],
    counts: { wikilinks: 1, semantic: 0 },
  })),
}))

import { GET } from './route'
import { graphHash, loadGraph } from '@/lib/graph-layout'

const get = async (qs = '') => (await GET(new NextRequest(`http://x/api/notes/graph-data${qs}`))).json()
const hash = graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5)

beforeEach(() => { h.topK = 5; h.caller = { id: 'u', role: 'admin' }; h.flag = false; h.rows = [{ noteId: 'a', x: 1.5, y: -2, layoutHash: hash }, { noteId: 'b', x: 3, y: 4, layoutHash: hash }]; h.requests = []; h.findManyFails = false })

describe('GET /api/notes/graph-data', () => {
  it('flag off: same nodes and links as before, no positions', async () => {
    const body = await get()
    expect(body.savedLayout).toBe(false)
    expect(body.nodes.every((n: any) => !('x' in n))).toBe(true)
    expect(body.links).toHaveLength(1)
    expect(h.requests).toEqual([])
  })
  it('flag on: nodes carry their stored x,y; nothing queued when the hash matches', async () => {
    h.flag = true
    const body = await get()
    expect(body.savedLayout).toBe(true)
    expect(body.nodes).toMatchObject([{ id: 'a', title: 'A', x: 1.5, y: -2 }, { id: 'b', x: 3, y: 4 }])
    expect(h.requests).toEqual([])
  })
  it('?graph=saved turns it on and ?graph=live off, whatever the setting', async () => {
    expect((await get('?graph=saved')).nodes[0].x).toBe(1.5)
    h.flag = true
    const live = await get('?graph=live')
    expect(live.savedLayout).toBe(false)
    expect('x' in live.nodes[0]).toBe(false)
  })
  it('a stale layout is still served and a recompute is queued', async () => {
    h.flag = true
    h.rows = [{ noteId: 'a', x: 1, y: 2, layoutHash: 'old' }]
    const body = await get()
    expect(body.nodes[0]).toMatchObject({ x: 1, y: 2 })
    expect('x' in body.nodes[1]).toBe(false)
    expect(h.requests).toHaveLength(1)
  })
  it('a scoped (non-admin) caller gets the live graph: no positions, nothing queued', async () => {
    h.flag = true
    h.caller = { id: 'u', role: 'user' }
    const body = await get('?graph=saved')
    expect(body.savedLayout).toBe(false)
    expect('x' in body.nodes[0]).toBe(false)
    expect(h.requests).toEqual([])
  })
  it('a service caller (the gateway tool) gets no positions and queues nothing', async () => {
    h.flag = true
    h.caller = null
    h.rows = []
    const body = await get()
    expect(body.savedLayout).toBe(false)
    expect('x' in body.nodes[0]).toBe(false)
    expect(h.requests).toEqual([])
  })
  it('a failure reading the saved layout serves the live graph instead of a 500', async () => {
    h.flag = true
    h.findManyFails = true
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(new NextRequest('http://x/api/notes/graph-data'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.savedLayout).toBe(false)
    expect(body.nodes.every((n: any) => !('x' in n))).toBe(true)
    expect(body.links).toHaveLength(1)
    err.mockRestore()
  })
  it('passes the topK setting to loadGraph; ?topK=N overrides it, a bad value falls back to the setting', async () => {
    h.topK = 7
    await get()
    expect(vi.mocked(loadGraph).mock.calls.at(-1)?.[3]).toBe(7)
    await get('?topK=0')
    expect(vi.mocked(loadGraph).mock.calls.at(-1)?.[3]).toBe(0)
    await get('?topK=999')
    expect(vi.mocked(loadGraph).mock.calls.at(-1)?.[3]).toBe(7)
  })
  it('a topK other than the setting is not the whole graph: live graph, nothing queued; the setting value itself still is', async () => {
    h.flag = true
    h.rows = []
    const other = await get('?topK=3')
    expect(other.savedLayout).toBe(false)
    expect(h.requests).toEqual([])
    expect((await get('?topK=5')).savedLayout).toBe(true)
  })
  it('a layout built with a different k is stale: served, and a recompute is queued', async () => {
    h.flag = true
    h.topK = 3
    const body = await get()
    expect(h.requests).toHaveLength(1)
    expect(body.savedLayout).toBe(true)
    expect(body.nodes[0]).toMatchObject({ x: 1.5, y: -2 })
  })
  it('a service caller gets no limit unless ?topK is given', async () => {
    h.caller = null
    await get()
    expect(vi.mocked(loadGraph).mock.calls.at(-1)?.[3]).toBe(0)
    await get('?topK=4')
    expect(vi.mocked(loadGraph).mock.calls.at(-1)?.[3]).toBe(4)
  })
})
