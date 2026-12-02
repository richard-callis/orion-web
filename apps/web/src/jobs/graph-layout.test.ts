import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  request: null as any, flag: true, debounce: 60, ticks: 100, topK: 5, stored: null as any, storedCount: 0,
  updatedAt: new Date(1000), jobs: [] as any[], saved: [] as any[], deleted: 0, fail: false,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    systemSetting: { findUnique: vi.fn(async () => h.request), deleteMany: vi.fn(async () => { h.deleted++; h.request = null }) },
    note: { aggregate: vi.fn(async () => ({ _count: 2, _max: { updatedAt: h.updatedAt } })) },
    semanticConnection: { aggregate: vi.fn(async () => ({ _count: 1, _max: { updatedAt: new Date(5) } })) },
    noteGraphLayout: { findFirst: vi.fn(async () => h.stored), count: vi.fn(async () => h.storedCount) },
  },
}))
vi.mock('@/lib/settings-registry', () => ({
  getSetting: vi.fn(async (k: string) => ({ 'notes.graph.savedLayout': h.flag, 'notes.graph.layoutDebounceSeconds': h.debounce, 'notes.graph.layoutTicks': h.ticks, 'notes.graph.semanticTopK': h.topK })[k]),
}))
vi.mock('@/lib/job-runner', () => ({
  periodKey: () => 'p',
  startJobOnce: vi.fn(async (_t: string, _n: string, key: string, _o: unknown, fn: (l: any) => Promise<void>) => { if (h.fail) throw new Error('boom'); h.jobs.push(key); await fn(async () => {}); return 'job1' }),
}))
vi.mock('@/lib/graph-layout', async orig => ({
  ...(await orig<typeof import('@/lib/graph-layout')>()),
  loadGraph: vi.fn(async () => ({ nodes: [{ id: 'a' }, { id: 'b' }], links: [{ source: 'a', target: 'b' }], counts: {} })),
  saveLayout: vi.fn(async (l: any, hash: string) => { h.saved.push([l.size, hash]) }),
}))

import { graphLayoutTick, resetGraphLayoutState } from './graph-layout'
import { graphHash } from '@/lib/graph-layout'

beforeEach(() => { Object.assign(h, { request: null, flag: true, debounce: 60, ticks: 100, topK: 5, stored: null, storedCount: 0, updatedAt: new Date(1000), jobs: [], saved: [], deleted: 0, fail: false }); resetGraphLayoutState() })

describe('graphLayoutTick', () => {
  it('does nothing with the flag off and no request', async () => {
    h.flag = false
    await graphLayoutTick(0)
    expect(h.jobs).toEqual([])
  })
  it('debounces: waits until the notes have been unchanged for layoutDebounceSeconds, then lays out once', async () => {
    await graphLayoutTick(0)            // first look counts as a change
    await graphLayoutTick(59_000)
    expect(h.jobs).toEqual([])
    h.updatedAt = new Date(2000)        // another edit restarts the wait
    await graphLayoutTick(60_000)
    await graphLayoutTick(119_000)
    expect(h.jobs).toEqual([])
    await graphLayoutTick(120_000)
    expect(h.jobs).toHaveLength(1)
    expect(h.saved).toEqual([[2, graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5)]])
    await graphLayoutTick(200_000)      // unchanged since: nothing more
    expect(h.jobs).toHaveLength(1)
  })
  it('skips the job when the stored layout already matches the current graph', async () => {
    h.stored = { layoutHash: graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5) }
    h.storedCount = 2
    await graphLayoutTick(0)
    await graphLayoutTick(61_000)
    expect(h.jobs).toEqual([])
  })
  it('a hash mismatch queues a recompute; a changed tick setting counts as a mismatch', async () => {
    h.stored = { layoutHash: graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5) }
    h.storedCount = 2
    h.ticks = 200
    await graphLayoutTick(0)
    await graphLayoutTick(61_000)
    expect(h.jobs).toHaveLength(1)
  })
  it('a changed semantic top-k counts as a mismatch, and the layout is built with the same k the API serves', async () => {
    h.stored = { layoutHash: graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5) }
    h.storedCount = 2
    h.topK = 3
    await graphLayoutTick(0)
    await graphLayoutTick(61_000)
    expect(h.jobs).toHaveLength(1)
    expect(vi.mocked((await import('@/lib/graph-layout')).loadGraph).mock.calls.at(-1)).toEqual([{}, true, 0.5, 3])
    expect(h.saved[0][1]).toBe(graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 3))
  })
  it('a changed top-k setting alone makes the job look again: unchanged k queues nothing, a new k queues a recompute', async () => {
    h.stored = { layoutHash: graphHash(100, [{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }], 5) }
    h.storedCount = 2
    await graphLayoutTick(0)
    await graphLayoutTick(61_000)
    expect(h.jobs).toEqual([])
    h.topK = 3
    await graphLayoutTick(62_000)
    await graphLayoutTick(130_000)
    expect(h.jobs).toHaveLength(1)
  })
  it('a request from graph-data runs after the debounce even with the flag off; "now" skips it', async () => {
    h.flag = false
    h.request = { value: 'pending' }
    await graphLayoutTick(0)
    expect(h.jobs).toEqual([])
    await graphLayoutTick(61_000)
    expect(h.jobs).toHaveLength(1)
    expect(h.deleted).toBe(1)
    h.request = { value: 'now' }
    await graphLayoutTick(62_000)
    expect(h.jobs).toHaveLength(2)
  })
  it('a change on every tick cannot postpone the layout forever: it runs once the first change is 10 debounces old', async () => {
    for (let t = 0; t < 600_000; t += 15_000) {
      h.updatedAt = new Date(t + 1)
      await graphLayoutTick(t)
      if (t < 600_000 - 15_000) expect(h.jobs).toEqual([])
    }
    h.updatedAt = new Date(600_001)
    await graphLayoutTick(600_000)
    expect(h.jobs).toHaveLength(1)
  })
  it('a failed start keeps the request, so the next tick retries', async () => {
    h.flag = false
    h.request = { value: 'now' }
    h.fail = true
    await expect(graphLayoutTick(0)).rejects.toThrow('boom')
    expect(h.deleted).toBe(0)
    expect(h.request).not.toBeNull()
    h.fail = false
    await graphLayoutTick(15_000)
    expect(h.jobs).toHaveLength(1)
    expect(h.deleted).toBe(1)
  })
})
