import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, health: [] as any[] }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { runArgoCDWatch } from './argocd-watch'

const NOW = new Date('2026-11-28T10:00:00Z')
const meta = (reportedAt: Date, applications: object[] = [{ name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy' }]) => ({ argocd: { reportedAt: reportedAt.toISOString(), applications } })

beforeEach(() => {
  h.db = fakeDb(); h.health = []
  h.db.prisma.environment = { findMany: async ({ where }: any) => h.envs.filter((e: any) => !where?.type || e.type === where.type) }
  h.db.prisma.environmentSourceHealth = {
    upsert: vi.fn(async ({ create, update }: any) => { const r = h.health.find(x => x.environmentId === create.environmentId); if (r) Object.assign(r, update); else h.health.push(create); return {} }),
    deleteMany: vi.fn(async ({ where }: any) => { h.health = h.health.filter(x => where.environmentId.notIn.includes(x.environmentId)); return {} }),
  }
})

describe('Argo CD watch job', () => {
  it('writes nothing, and removes the source row, for environments without Argo CD data (not configured)', async () => {
    h.envs = [{ id: 'e0', type: 'cluster', metadata: {} }, { id: 'e1', type: 'cluster', metadata: null }, { id: 'e2', type: 'cluster', metadata: { argocd: { applications: [] } } }]
    h.health = [{ environmentId: 'e0', source: 'argocd' }]
    expect(await runArgoCDWatch(NOW)).toBe(0)
    expect(h.health).toEqual([])
    expect(h.db.t.securityEvent).toEqual([])
  })

  it('health follows the watcher report time: a fresh report is healthy, an old one leaves a stale row for the stale check', async () => {
    h.envs = [{ id: 'e1', type: 'cluster', metadata: meta(new Date(NOW.getTime() - 60_000)) }, { id: 'e2', type: 'cluster', metadata: meta(new Date(NOW.getTime() - 20 * 60_000)) }]
    expect(await runArgoCDWatch(NOW)).toBe(2)
    expect(h.health).toEqual([
      expect.objectContaining({ environmentId: 'e1', source: 'argocd', lastSeenAt: new Date(NOW.getTime() - 60_000), staleAfterMs: 600_000 }),
      expect.objectContaining({ environmentId: 'e2', lastSeenAt: new Date(NOW.getTime() - 20 * 60_000) }),
    ])
    expect(h.db.t.securityEvent).toEqual([]) // stale data judges no app
  })

  it('an empty report still resolves open alerts, and the source returns to not configured', async () => {
    const degraded = [{ name: 'web', syncStatus: 'Synced', healthStatus: 'Degraded' }]
    for (let m = 0; m <= 5; m++) { const t = new Date(NOW.getTime() + m * 60_000); h.envs = [{ id: 'e1', type: 'cluster', metadata: meta(t, degraded) }]; await runArgoCDWatch(t) }
    const t = new Date(NOW.getTime() + 6 * 60_000)
    h.envs = [{ id: 'e1', type: 'cluster', metadata: {} }] // the shape the sync-status route writes for an empty list
    expect(await runArgoCDWatch(t)).toBe(0)
    expect(h.health).toEqual([])
    expect(h.db.t.securityEvent).toEqual([expect.objectContaining({ title: 'Argo CD application degraded (removed)' })])
  })

  it('ignores Docker/localhost environments: their containers are not Argo CD apps', async () => {
    h.envs = [{ id: 'd1', type: 'docker', metadata: meta(new Date(NOW.getTime() - 60_000), [{ name: 'db', syncStatus: 'OutOfSync', healthStatus: 'Degraded' }]) }]
    for (let m = 0; m < 10; m++) await runArgoCDWatch(new Date(NOW.getTime() + m * 60_000))
    expect(h.health).toEqual([])
    expect(h.db.t.securityEvent).toEqual([])
  })
})
