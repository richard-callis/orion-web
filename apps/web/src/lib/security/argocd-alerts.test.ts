import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { evaluateArgoCD, causesOf, type ArgoApp } from './argocd-alerts'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const events = (type?: string) => h.db.t.securityEvent.filter((e: any) => !type || e.type === type)
const app = (data: Partial<ArgoApp> = {}): ArgoApp => ({ name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy', revision: 'abc1234', ...data })
/** One watcher report at minute `min`, evaluated at the same minute. */
const tick = (min: number, apps: ArgoApp[], reportedMin = min) => evaluateArgoCD({ id: 'env1', metadata: { argocd: { reportedAt: at(reportedMin).toISOString(), applications: apps } } }, at(min))

beforeEach(() => { h.db = fakeDb() })

describe('Argo CD alert states', () => {
  it.each([
    ['degraded', { healthStatus: 'Degraded' }, 5, 70, 'Argo CD application degraded'],
    ['missing', { healthStatus: 'Missing' }, 5, 70, 'Argo CD application missing'],
    ['out_of_sync', { syncStatus: 'OutOfSync' }, 10, 50, 'Argo CD application out of sync'],
    ['unknown', { healthStatus: 'Unknown' }, 10, 30, 'Argo CD application state unknown'],
  ] as const)('%s alerts only after its grace, is recovered by retitling the same event, and never leaks the app name into the title', async (cond, state, grace, severity, title) => {
    const bad = app({ ...state, name: 'payments-scan', message: 'secret app message' })
    for (let m = 0; m < grace; m++) await tick(m, [bad])
    expect(events()).toEqual([])
    await tick(grace, [bad]); await tick(grace + 1, [bad])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: `argocd.app.${cond}`, source: 'argocd', severity, title, environmentId: 'env1' })
    expect(events()[0].rawEvent).toMatchObject({ app: 'payments-scan', message: 'secret app message' })
    await tick(grace + 2, [app({ name: 'payments-scan' })])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe(`${title} (recovered)`)
    // a later episode is a new event
    await tick(grace + 3, [bad]); for (let m = 1; m <= grace; m++) await tick(grace + 3 + m, [bad])
    expect(events()).toHaveLength(2)
  })

  it('a condition that clears inside its grace raises nothing, not even a recovery', async () => {
    await tick(0, [app({ healthStatus: 'Degraded' })]); await tick(4, [app({ healthStatus: 'Degraded' })])
    await tick(5, [app()]); await tick(20, [app()])
    expect(events()).toEqual([])
  })

  it('a failed sync operation alerts at once, per operation, and recovers when it succeeds', async () => {
    const failed = app({ syncStatus: 'OutOfSync', operation: { phase: 'Failed', message: 'one or more objects failed to apply', finishedAt: '2026-11-28T09:59:00Z' } })
    await tick(0, [failed])
    expect(events('argocd.app.sync_failed')).toMatchObject([{ severity: 60, title: 'Argo CD sync operation failed' }])
    expect(events('argocd.app.sync_failed')[0].dedupKey).toContain('2026-11-28T09:59:00Z')
    await tick(1, [app({ operation: { phase: 'Succeeded' } })])
    expect(events('argocd.app.sync_failed')[0].title).toBe('Argo CD sync operation failed (recovered)')
  })

  it('the grace period is configurable', async () => {
    h.db.t.securityConfig.push({ id: 'c1', environmentId: null, key: 'dco.argocd.graceMin', value: JSON.stringify({ degraded: 1 }) })
    await tick(0, [app({ healthStatus: 'Degraded' })]); expect(events()).toEqual([])
    await tick(1, [app({ healthStatus: 'Degraded' })]); expect(events()).toHaveLength(1)
  })

  it('an invalid grace value is ignored: the default applies', async () => {
    h.db.t.securityConfig.push({ id: 'c1', environmentId: null, key: 'dco.argocd.graceMin', value: JSON.stringify({ degraded: 'x', missing: -1, bogus: 1 }) })
    for (let m = 0; m < 5; m++) await tick(m, [app({ healthStatus: 'Degraded' })])
    expect(events()).toEqual([])
    await tick(5, [app({ healthStatus: 'Degraded' })])
    expect(events()).toHaveLength(1)
  })

  it('a retry of a failed sync is the same episode: Failed -> Running -> Failed raises one event and no recovery', async () => {
    const failed = (finishedAt: string) => app({ syncStatus: 'OutOfSync', operation: { phase: 'Failed', finishedAt } })
    await tick(0, [failed('2026-11-28T09:59:00Z')])
    await tick(1, [app({ syncStatus: 'OutOfSync', operation: { phase: 'Running' } })])
    await tick(2, [failed('2026-11-28T10:01:30Z')])
    expect(events('argocd.app.sync_failed')).toHaveLength(1)
    expect(events('argocd.app.sync_failed')[0].title).toBe('Argo CD sync operation failed')
    await tick(3, [app({ operation: { phase: 'Succeeded' } })])
    expect(events('argocd.app.sync_failed')[0].title).toBe('Argo CD sync operation failed (recovered)')
  })

  it('Suspended: informational, only when a known app becomes suspended', async () => {
    await tick(0, [app({ name: 'a', healthStatus: 'Suspended' }), app({ name: 'b' })])
    expect(events()).toEqual([]) // already suspended when first seen
    await tick(1, [app({ name: 'a', healthStatus: 'Suspended' }), app({ name: 'b', healthStatus: 'Suspended' })])
    await tick(2, [app({ name: 'a', healthStatus: 'Suspended' }), app({ name: 'b', healthStatus: 'Suspended' })])
    expect(events()).toMatchObject([{ type: 'argocd.app.suspended', severity: 20, title: 'Argo CD application suspended', rawEvent: { app: 'b' } }])
  })

  it('an app that disappears has its open alert retitled as removed, not recovered', async () => {
    for (let m = 0; m <= 5; m++) await tick(m, [app({ healthStatus: 'Degraded' })])
    await tick(6, [app({ name: 'other' })])
    expect(events()[0]).toMatchObject({ title: 'Argo CD application degraded (removed)', rawEvent: { removed: true } })
  })

  it('when the last app leaves (empty report), its open alert is retitled as removed and its timers are cleared', async () => {
    for (let m = 0; m <= 5; m++) await tick(m, [app({ healthStatus: 'Degraded' })])
    expect(await tick(6, [])).toBe('ok')
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ title: 'Argo CD application degraded (removed)', rawEvent: { removed: true } })
    expect(await tick(7, [])).toBe('skipped') // nothing left to resolve
    await tick(8, [app({ healthStatus: 'Degraded' })])
    await tick(12, [app({ healthStatus: 'Degraded' })])
    expect(events()).toHaveLength(1) // a returning app starts a new grace, not the old `since`
    await tick(13, [app({ healthStatus: 'Degraded' })])
    expect(events()).toHaveLength(2)
  })

  it('no argocd key (what the sync-status route stores for an empty list) resolves open alerts as removed and clears the timers', async () => {
    for (let m = 0; m <= 5; m++) await tick(m, [app({ healthStatus: 'Degraded' })])
    expect(await evaluateArgoCD({ id: 'env1', metadata: {} }, at(6))).toBe('ok')
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ title: 'Argo CD application degraded (removed)', rawEvent: { removed: true } })
    expect(await evaluateArgoCD({ id: 'env1', metadata: {} }, at(7))).toBe('skipped') // nothing left to resolve
    await tick(8, [app({ healthStatus: 'Degraded' })]); await tick(12, [app({ healthStatus: 'Degraded' })])
    expect(events()).toHaveLength(1) // a returning app starts a new grace and a new episode
    await tick(13, [app({ healthStatus: 'Degraded' })])
    expect(events()).toHaveLength(2)
  })

  it('an environment with no Argo CD data and no saved state is skipped and writes no state', async () => {
    expect(await evaluateArgoCD({ id: 'env1', metadata: {} }, at(0))).toBe('skipped')
    expect(await evaluateArgoCD({ id: 'env1', metadata: null }, at(0))).toBe('skipped')
    expect(h.db.t.securityConfig).toEqual([])
    expect(events()).toEqual([])
  })

  it('stale data (the watcher stopped reporting) judges nothing and keeps the timers; no data is skipped', async () => {
    await tick(0, [app({ healthStatus: 'Degraded' })])
    expect(await tick(30, [app({ healthStatus: 'Degraded' })], 0)).toBe('stale')
    expect(events()).toEqual([])
    expect(await evaluateArgoCD({ id: 'env2', metadata: {} }, at(30))).toBe('skipped')
    expect(await tick(31, [app({ healthStatus: 'Degraded' })])).toBe('ok')
    expect(events()).toHaveLength(1) // the 5 min grace ran from minute 0
  })
})

describe('app-of-apps attribution', () => {
  const child = app({ name: 'child', healthStatus: 'Degraded', resources: [{ kind: 'Deployment', name: 'api', namespace: 'prod', status: 'Synced', health: 'Degraded', message: 'ProgressDeadlineExceeded' }, { kind: 'Service', name: 'api', status: 'Synced', health: 'Healthy' }] })
  const parent = app({ name: 'root', healthStatus: 'Degraded', resources: [{ kind: 'Application', name: 'child', namespace: 'argocd', status: 'Synced', health: 'Degraded' }, { kind: 'Application', name: 'fine', status: 'Synced', health: 'Healthy' }] })

  it('the parent raises no event of its own when only the degraded child explains it; the child does', async () => {
    for (let m = 0; m <= 5; m++) await tick(m, [parent, child])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'argocd.app.degraded', rawEvent: { app: 'child' } })
  })

  it('names the child app and its unhealthy resource in rawEvent when the parent has other causes too', async () => {
    const mixed = { ...parent, resources: [...parent.resources!, { kind: 'Service', name: 'lb', status: 'Synced', health: 'Degraded' }] }
    for (let m = 0; m <= 5; m++) await tick(m, [mixed, child])
    const rootEvent = events().find((e: any) => e.rawEvent.app === 'root')
    expect(rootEvent.rawEvent.causes).toEqual([expect.objectContaining({ kind: 'Application', name: 'child', child: expect.objectContaining({ app: 'child', healthStatus: 'Degraded', causes: [expect.objectContaining({ kind: 'Deployment', name: 'api', message: 'ProgressDeadlineExceeded' })] }) }), expect.objectContaining({ kind: 'Service', name: 'lb' })])
  })

  it('an app that lists itself is not expanded into itself', () => {
    const self = app({ name: 'root', resources: [{ kind: 'Application', name: 'root', health: 'Degraded' }] })
    expect(causesOf(self, new Map([['root', self]]))).toEqual([expect.not.objectContaining({ child: expect.anything() })])
  })

  it('terminates on an Application cycle and stays bounded', () => {
    const a = app({ name: 'a', resources: [{ kind: 'Application', name: 'b', health: 'Degraded' }] }), b = app({ name: 'b', resources: [{ kind: 'Application', name: 'a', health: 'Degraded' }] })
    expect(JSON.stringify(causesOf(a, new Map([['a', a], ['b', b]])))).toContain('"name":"b"')
    const many = app({ resources: Array.from({ length: 50 }, (_, i) => ({ kind: 'Pod', name: `p${i}`, health: 'Degraded' })) })
    expect(causesOf(many, new Map())).toHaveLength(5)
  })
})
