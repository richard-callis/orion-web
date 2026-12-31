import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ envs: [] as any[], scans: [] as any[], byEnv: [] as any[] }))
vi.mock('@/lib/auth', () => ({ requireAuth: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    vulnerabilityFinding: { count: async () => 0, groupBy: async () => h.byEnv },
    environment: { findMany: async () => h.envs },
    vulnerabilityScan: {
      // h.scans is newest first, as `orderBy startedAt desc` answers.
      findMany: async () => h.scans.slice(0, 10),
      findFirst: async ({ where }: { where: Record<string, string> }) =>
        h.scans.find(s => Object.entries(where).every(([k, v]) => s[k] === v)) ?? null,
    },
  },
}))

import { GET } from './route'

const env = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, status: 'connected', gatewayUrl: 'http://gateway.example.com', createdAt: new Date('2026-01-01'), ...over,
})
const scan = (environmentId: string, day: number, over: Record<string, unknown> = {}) => ({
  environmentId, status: 'completed', triggeredBy: 'user', startedAt: new Date(Date.UTC(2026, 5, day)),
  completedAt: null, errorMessage: null, ...over,
})
const rows = async () => Object.fromEntries((await (await GET()).json()).environments.map((e: any) => [e.environmentId, e]))

beforeEach(() => { h.envs = []; h.scans = []; h.byEnv = [] })

describe('GET /api/vulnerabilities/summary environments', () => {
  it('lists a scannable environment with no findings, and keeps the existing fields', async () => {
    h.envs = [env('clean')]
    const body = await (await GET()).json()
    expect(body.environments).toEqual([
      { environmentId: 'clean', environmentName: 'clean', openCount: 0, maxSeverity: null, scannable: true, lastScan: null },
    ])
    expect(body).toMatchObject({ total: 0, envsAffected: 0, byEnvironment: [], recentScans: [] })
  })

  it('offers no scan where the scan code or the scans route would not run one', async () => {
    h.envs = [
      env('no-gateway', { gatewayUrl: null }), env('down', { status: 'error' }),
      env('old-findings', { status: 'disconnected' }), env('localhost', { status: 'disconnected' }),
    ]
    h.byEnv = [{ environmentId: 'old-findings', _count: { id: 3 }, _max: { severity: 91 } }]
    const r = await rows()
    expect(Object.keys(r).sort()).toEqual(['localhost', 'old-findings'])
    expect(r['old-findings']).toMatchObject({ openCount: 3, maxSeverity: 91, scannable: false })
    expect(r.localhost.scannable).toBe(false)
  })

  it('gives the latest scan per environment, beyond the 10 recent ones', async () => {
    h.envs = [env('busy'), env('quiet')]
    h.scans = [...Array.from({ length: 12 }, (_, i) => scan('busy', 20 - i)), scan('quiet', 2), scan('quiet', 1)]
    const r = await rows()
    expect(r.busy.lastScan.startedAt).toBe('2026-06-20T00:00:00.000Z')
    expect(r.quiet.lastScan.startedAt).toBe('2026-06-02T00:00:00.000Z')
  })

  it('returns a failed scan with its message', async () => {
    h.envs = [env('a')]
    h.scans = [scan('a', 2, { status: 'failed', errorMessage: 'line one\nline two' }), scan('a', 1)]
    expect((await rows()).a.lastScan).toMatchObject({ status: 'failed', errorMessage: 'line one\nline two' })
  })

  it('counts the daily scan, filed under localhost, for the environments it covered', async () => {
    h.envs = [env('localhost'), env('a'), env('new', { createdAt: new Date('2026-07-01') }), env('down', { status: 'error' })]
    h.byEnv = [{ environmentId: 'down', _count: { id: 1 }, _max: { severity: 50 } }]
    h.scans = [scan('localhost', 5, { triggeredBy: 'schedule' }), scan('a', 4)]
    const r = await rows()
    expect(r.a.lastScan.triggeredBy).toBe('schedule')
    expect(r.new.lastScan).toBeNull()
    expect(r.down.lastScan).toBeNull()
  })
})
