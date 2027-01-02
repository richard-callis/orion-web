import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  denial: '', on: true, link: 'set' as string | null, sync: null as Date | null, tasks: [] as any[],
  audit: vi.fn(), find: vi.fn(), count: vi.fn(), oldest: { createdAt: null as Date | null, firstSeenAt: null as Date | null },
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: 'admin-1' } } }))
vi.mock('@/lib/audit', () => ({ logAudit: h.audit, getClientIp: () => '10.0.0.5', getUserAgent: () => 'test' }))
vi.mock('@/lib/settings-registry', () => ({
  getSetting: async (key: string) => ({ 'factory.logs.enabled': h.on, 'factory.learning.compareDays': 30, 'factory.learning.minTasks': 3 })[key],
}))
vi.mock('@/lib/db', () => {
  const none = { findMany: async () => [] }
  return { prisma: {
    factoryTask: { findMany: h.find, count: h.count, aggregate: async () => ({ _min: h.oldest }) },
    dispatcherCursor: { findUnique: async ({ where }: any) => where.id === 'tasks' ? h.sync && { updatedAt: h.sync } : h.link && { cursor: h.link } },
    factoryAttempt: none, factoryGateRound: none, specStage: none, specSlice: none, bug: none,
  } }
})

import { GET } from './route'

const get = async (query = '') => {
  const res = await GET(new NextRequest(`https://orion.example.com/api/admin/factory-measures${query}`))
  return { status: res.status, body: await res.json() }
}
const task = (id: string, over: Record<string, unknown> = {}) => ({
  id, repo: 'example/app', profile: 'web', role: 'work', originTask: null, state: 'done', gateState: 'approved', gateRound: 1,
  prUrl: null, attemptCount: 0, completeness: {}, createdAt: new Date(Date.now() - 7_200_000), finishedAt: new Date(Date.now() - 3_600_000), ...over,
})

beforeEach(() => {
  Object.assign(h, { denial: '', on: true, link: 'set', sync: null, tasks: [], oldest: { createdAt: null, firstSeenAt: null } })
  h.audit.mockReset()
  h.count.mockReset().mockResolvedValue(0)
  h.find.mockReset().mockImplementation(async () => h.tasks)
})

describe('GET /api/admin/factory-measures', () => {
  it.each([['Unauthorized', 401], ['MFA verification required', 403]])('refuses: %s', async (denial, status) => {
    h.denial = denial
    expect(await get()).toEqual({ status, body: { error: denial } })
    expect([h.find.mock.calls, h.audit.mock.calls]).toEqual([[], []])
  })

  it.each(['?days=1', '?days=365', `?repo=${'r'.repeat(200)}&profile=${'p'.repeat(200)}&kind=bug+fix`])('accepts %s', async query => {
    expect((await get(query)).status).toBe(200)
  })

  it.each(['?days=0', '?days=366', '?days=1.5', '?days=', '?days=1e2', '?days=7&days=8', '?kind=review', '?repo=',
    `?repo=${'r'.repeat(201)}`, `?profile=${'p'.repeat(201)}`, '?model=x'])('refuses %s without reading', async query => {
    expect((await get(query)).status).toBe(400)
    expect([h.find.mock.calls, h.audit.mock.calls]).toEqual([[], []])
  })

  it('covers compareDays by default, or the days asked for, and audits the read', async () => {
    const { period } = (await get()).body
    expect([period.days, Date.parse(period.to) - Date.parse(period.from)]).toEqual([30, 30 * 86_400_000])
    expect((await get('?days=2&kind=slice')).body.period.days).toBe(2)
    expect(h.audit).toHaveBeenLastCalledWith({
      userId: 'admin-1', action: 'factory.logs.measures.read', target: 'factory-measures',
      detail: { days: 2, repo: undefined, kind: 'slice', profile: undefined }, ipAddress: '10.0.0.5', userAgent: 'test',
    })
  })

  it('says why recording is off, apart from a period without tasks', async () => {
    const state = async () => { const { body } = await get(); return [body.recording, body.measures] }
    const off = (offBecause: string) => [{ on: false, offBecause }, []]
    expect(await state()).toEqual([{ on: true, offBecause: null }, []])
    h.on = false
    expect(await state()).toEqual(off('setting off'))
    h.on = true
    h.link = 'unset'
    expect(await state()).toEqual(off('no dispatcher connection'))
    h.link = null
    expect(await state()).toEqual(off('no dispatcher connection'))
    h.sync = new Date()
    expect(await state()).toEqual([{ on: true, offBecause: null }, []])
  })

  it('shows since when records exist, the last sync and what is not fully recorded', async () => {
    expect((await get()).body.records).toEqual({ since: null, lastSyncAt: null, notFullyRecorded: 0 })
    h.oldest = { createdAt: null, firstSeenAt: new Date(2000) }
    h.sync = new Date(9000)
    h.count.mockResolvedValue(4)
    expect((await get()).body.records).toEqual({ since: new Date(2000).toISOString(), lastSyncAt: new Date(9000).toISOString(), notFullyRecorded: 4 })
    h.oldest.createdAt = new Date(1000)
    expect((await get()).body.records.since).toBe(new Date(1000).toISOString())
    const { where } = h.count.mock.calls[0][0]
    expect([where.purgedAt, where.OR.length, where.OR[0]]).toEqual([null, 5, { completeness: { equals: {} } }])
  })

  it('gives counts without a percentage or median below minTasks, and the figure from there on', async () => {
    h.tasks = [task('a'), task('b')]
    const [few] = (await get()).body.measures
    expect(few.firstPass).toEqual({ result: 'too few', passed: 2, of: 2, noData: 0, unknown: 0 })
    expect(few.rounds).toEqual({ result: 'too few', of: 2, noData: 0 })
    expect(few.costPerMergedPr).toEqual({ result: 'no data', of: 0, noData: 0 })
    expect(few.neverMerged).toEqual({ result: 'no data', of: 0, noData: 0 })
    expect(few.pullRequests).toEqual({ merged: 0, waiting: 2, unknown: 0 })
    h.tasks.push(task('c'))
    const [enough] = (await get()).body.measures
    expect([enough.firstPass.result, enough.firstPass.percent, enough.rounds.median]).toEqual(['ok', 100, 1])
  })

  it('keeps unknown and missing data apart from numbers', async () => {
    h.tasks = [task('a', { gateState: null, state: 'mystery', attemptCount: null })]
    expect((await get()).body.measures[0].firstPass).toEqual({ result: 'unknown', passed: 0, of: 0, noData: 0, unknown: 1 })
    h.tasks = [task('a', { gateRound: 0 })]
    expect((await get()).body.measures[0].rounds).toEqual({ result: 'no data', of: 0, noData: 1 })
  })

  it('filters by repo, kind and profile', async () => {
    h.tasks = [task('a'), task('b', { repo: 'example/other', profile: 'api' })]
    const repos = async (query: string) => (await get(query)).body.measures.map((m: any) => m.repo)
    expect(await repos('')).toEqual(['example/app', 'example/other'])
    expect(await repos('?repo=example/other')).toEqual(['example/other'])
    expect(await repos('?profile=web&kind=other')).toEqual(['example/app'])
    expect(await repos('?kind=spec')).toEqual([])
  })
})
