import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ envs: [] as any[], scans: [] as any[], byEnv: [] as any[] }))
vi.mock('@/lib/auth', () => ({ requireAuth: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    vulnerabilityFinding: { count: async () => 0, groupBy: async () => h.byEnv },
    environment: { findMany: async () => h.envs },
    vulnerabilityScan: {
      findMany: async () => h.scans.slice(0, 10),
      findFirst: async ({ where, orderBy, select }: {
        where: Record<string, string>; orderBy: { startedAt: 'asc' | 'desc' }; select: Record<string, boolean>
      }) => {
        const [row] = h.scans
          .filter(s => Object.entries(where).every(([k, v]) => s[k] === v))
          .sort((a, b) => (a.startedAt - b.startedAt) * (orderBy.startedAt === 'asc' ? 1 : -1))
        return row ? Object.fromEntries(Object.keys(select).map(k => [k, row[k]])) : null
      },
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
    h.scans = [scan('quiet', 1), ...Array.from({ length: 12 }, (_, i) => scan('busy', 20 - i)), scan('quiet', 2)]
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
    h.envs = [
      env('localhost'), env('a'), env('b'), env('new', { createdAt: new Date('2026-07-01') }),
      env('down', { status: 'error' }), env('no-gateway', { gatewayUrl: null }),
    ]
    h.byEnv = ['down', 'no-gateway'].map(environmentId => ({ environmentId, _count: { id: 1 }, _max: { severity: 50 } }))
    h.scans = [scan('b', 6), scan('localhost', 5, { triggeredBy: 'schedule' }), scan('a', 4)]
    const r = await rows()
    expect(r.a.lastScan.triggeredBy).toBe('schedule')
    expect(r.b.lastScan.triggeredBy).toBe('user')
    expect(r.down.lastScan.triggeredBy).toBe('schedule')
    expect(r.new.lastScan).toBeNull()
    expect(r['no-gateway'].lastScan).toBeNull()
  })

  it('reports a scan still open after 6 hours as interrupted', async () => {
    h.envs = [env('old'), env('recent'), env('queued')]
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000)
    h.scans = [
      scan('old', 1, { status: 'running', startedAt: ago(7) }),
      scan('recent', 1, { status: 'running', startedAt: ago(5) }),
      scan('queued', 1, { status: 'pending', startedAt: ago(7) }),
    ]
    const r = await rows()
    expect([r.old, r.recent, r.queued].map(e => e.lastScan.status)).toEqual(['interrupted', 'running', 'interrupted'])
  })
})
