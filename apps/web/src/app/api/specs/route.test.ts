import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ denial: '', rows: [] as any[], findMany: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: { spec: { findMany: h.findMany } } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: 'admin-1' } } }))

import { GET } from './route'

const at = (n: number) => new Date(n * 1000)
const spec = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, ref: `sk-${id}`, title: `Title ${id}`, repo: 'example/app', status: 'draft', source: 'unknown', docsPrUrl: null, updatedAt: at(1), stages: [], slices: [], ...over })
const stage = (name: string, over: Record<string, unknown> = {}) =>
  ({ stage: name, state: 'approved', gateState: null, prUrl: null, usage: null, approvedByUserId: 'admin-1', uiApprovedByUserId: null, updatedAt: at(1), ...over })
const slice = (key: string, over: Record<string, unknown> = {}) =>
  ({ key, state: 'waiting', gateState: null, prUrl: null, usage: null, updatedAt: at(1), ...over })
const pr = (n: number) => `https://git.example.com/pr/${n}`
const get = async () => { const res = await GET(); return { status: res.status, body: await res.json() } }

beforeEach(() => {
  h.denial = ''
  h.rows = []
  h.findMany.mockReset().mockImplementation(async () => [...h.rows])
})

describe('GET /api/specs', () => {
  it.each([['Unauthorized', 401], ['MFA verification required', 403]])('refuses: %s', async (denial, status) => {
    h.denial = denial
    expect(await get()).toEqual({ status, body: { error: denial } })
    expect(h.findMany).not.toHaveBeenCalled()
  })

  it('reads only open specs, without comments or file data', async () => {
    await get()
    const { where, select } = h.findMany.mock.calls[0][0]
    expect(where).toEqual({ status: { notIn: ['done', 'superseded', 'abandoned'] } })
    expect(Object.keys(select.stages.select)).not.toContain('pendingComment')
    expect(Object.keys(select.stages.select)).not.toContain('approvedShas')
  })

  it('returns state, counts, spend, PR links and what the owner owes', async () => {
    h.rows = [spec('a', {
      status: 'in progress', docsPrUrl: pr(1),
      stages: [stage('spec', { prUrl: pr(2), usage: { t1: { cost_usd: 1.5 }, t2: { cost_usd: 0.25 } } }), stage('plan', { state: 'ready' })],
      slices: [slice('S10', { state: 'merged', prUrl: pr(4) }), slice('S2', { state: 'in_review', gateState: 'approved', prUrl: pr(3), usage: { t3: { cost_usd: 2 } } })],
    })]
    expect((await get()).body).toEqual({ total: 1, specs: [{
      id: 'a', ref: 'sk-a', title: 'Title a', repo: 'example/app', status: 'in progress',
      stages: { spec: 'approved', plan: 'ready', tasks: null },
      runningStage: null, slices: { merged: 1, running: 0, total: 2 }, spendUsd: 3.75,
      prLinks: [{ from: 'docs', url: pr(1) }, { from: 'spec', url: pr(2) }, { from: 'S2', url: pr(3) }, { from: 'S10', url: pr(4) }],
      waitingForOwner: { kind: 'approve', stage: 'plan', url: pr(1) },
    }] })
  })

  it('passes slices to the decision and returns the tasks PR link', async () => {
    h.rows = [spec('a', {
      status: 'in progress', stages: [stage('spec'), stage('plan'), stage('tasks', { prUrl: pr(1) })],
      slices: [slice('S1', { state: 'in_review', gateState: 'approved', prUrl: pr(2) })],
    })]
    const [found] = (await get()).body.specs
    expect(found.waitingForOwner).toEqual({ kind: 'merge', url: pr(2) })
    expect(found.prLinks).toContainEqual({ from: 'tasks', url: pr(1) })
  })

  it('takes the docs PR link from the tasks stage when the spec has none', async () => {
    h.rows = [spec('a', { status: 'planned', stages: [stage('spec'), stage('plan'), stage('tasks', { prUrl: pr(1) })] })]
    expect((await get()).body.specs[0].waitingForOwner).toEqual({ kind: 'merge', url: pr(1) })
  })

  it('takes the docs PR link from the spec row', async () => {
    h.rows = [spec('a', { status: 'planned', docsPrUrl: pr(1), stages: [stage('spec'), stage('plan'), stage('tasks')] })]
    expect((await get()).body.specs[0].waitingForOwner).toEqual({ kind: 'merge', url: pr(1) })
  })

  it('lists a PR that several stages share once', async () => {
    const shared = { prUrl: pr(1) }
    h.rows = [spec('a', { docsPrUrl: pr(1), stages: [stage('spec', shared), stage('plan', shared), stage('tasks', shared)] })]
    expect((await get()).body.specs[0].prLinks).toEqual([{ from: 'docs', url: pr(1) }])
  })

  it('links the approval to a PR the docs stages share when the spec row has none', async () => {
    const shared = { prUrl: pr(1) }
    h.rows = [spec('a', { status: 'clarified', stages: [stage('spec', shared), stage('plan', { ...shared, state: 'ready' }), stage('tasks', shared)] })]
    const [found] = (await get()).body.specs
    expect(found.prLinks).toEqual([{ from: 'spec', url: pr(1) }])
    expect(found.waitingForOwner).toEqual({ kind: 'approve', stage: 'plan', url: pr(1) })
  })

  it.each([[null, true], ['running', true], ['stuck', false], ['paused', false], ['reviewing', false]])(
    'counts a running stage or slice with gate state %s as running: %s', async (gateState, runs) => {
      const row = { state: 'running', gateState }
      h.rows = [spec('a', { status: 'in progress', stages: [stage('plan', row)], slices: [slice('S1', row)] })]
      const [found] = (await get()).body.specs
      expect([found.runningStage, found.slices.running]).toEqual(runs ? ['plan', 1] : [null, 0])
    })

  it('names the first stage that is running, and counts only running slices', async () => {
    h.rows = [spec('a', {
      status: 'in progress', stages: [stage('tasks', { state: 'running' }), stage('plan', { state: 'running' }), stage('spec', { state: 'running', gateState: 'stuck' })],
      slices: [slice('S1', { state: 'merged' }), slice('S2', { state: 'running', gateState: 'running' }), slice('S3')],
    })]
    expect((await get()).body.specs[0]).toMatchObject({ runningStage: 'plan', slices: { merged: 1, running: 1, total: 3 } })
  })

  it('leaves skipped slices out of the total', async () => {
    h.rows = [spec('a', { slices: [slice('S1', { state: 'merged' }), slice('S2', { state: 'skipped' }), slice('S3', { state: 'running' })] })]
    expect((await get()).body.specs[0].slices).toEqual({ merged: 1, running: 1, total: 2 })
  })

  it('handles a spec without stages or slices', async () => {
    h.rows = [spec('a', { status: 'requested' })]
    expect((await get()).body.specs[0]).toMatchObject({ stages: { spec: null, plan: null, tasks: null }, slices: { merged: 0, running: 0, total: 0 }, spendUsd: null, prLinks: [], waitingForOwner: null })
  })

  it('counts missing or malformed usage as nothing', async () => {
    const bad = [null, undefined, 'x', 7, [{ cost_usd: 9 }], { t: null }, { t: 'x' }, { t: {} }, { t: { cost_usd: '9' } }, { t: { cost_usd: -9 } }, { t: { cost_usd: NaN } }, { t: { cost_usd: Infinity } }]
    h.rows = [spec('a', { slices: [...bad.map((usage, i) => slice(`S${i}`, { usage })), slice('S99', { usage: { t: { cost_usd: 2 }, u: null } })] })]
    expect((await get()).body.specs[0].spendUsd).toBe(2)
  })

  it('tells no recorded cost (null) from a recorded zero', async () => {
    h.rows = [
      spec('a', { updatedAt: at(2), slices: [slice('S1', { usage: { t: { cost_usd: '9' }, u: {} } })] }),
      spec('b', { stages: [stage('spec', { usage: { t: { cost_usd: 0 } } })] }),
    ]
    expect((await get()).body.specs.map((s: any) => s.spendUsd)).toEqual([null, 0])
  })

  it('orders by the newest change to the spec, a stage or a slice', async () => {
    h.rows = [
      spec('old'), spec('own', { updatedAt: at(5) }),
      spec('stage', { stages: [stage('spec', { updatedAt: at(7) })] }), spec('slice', { slices: [slice('S1', { updatedAt: at(9) })] }),
    ]
    expect((await get()).body.specs.map((s: any) => s.id)).toEqual(['slice', 'stage', 'own', 'old'])
  })

  it('returns the 100 most recently active and says how many there are', async () => {
    h.rows = Array.from({ length: 101 }, (_, i) => spec(`s${i}`, { updatedAt: at(i) }))
    const { body } = await get()
    expect([body.specs.length, body.total, body.specs[0].id, body.specs[99].id]).toEqual([100, 101, 's100', 's1'])
  })

  it('keeps a feature that waits for the owner, however idle, ahead of the limit', async () => {
    h.rows = Array.from({ length: 101 }, (_, i) => spec(`s${i}`, { updatedAt: at(i), ...(i === 0 && { status: 'blocked' }) }))
    const { body } = await get()
    expect([body.specs.length, body.specs[0].id, body.specs[1].id, body.specs[99].id]).toEqual([100, 's0', 's100', 's2'])
  })
})
