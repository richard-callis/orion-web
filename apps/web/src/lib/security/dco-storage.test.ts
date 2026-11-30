import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => undefined) }))

import { setConfigJson } from './dco-config'
import { syncStorage, type PvcRow, type VolumeHealth } from './dco-storage'

const T0 = new Date('2026-11-30T00:00:00Z').getTime(), MIN = 60_000, ENV = 'env-1', GI = 1024 ** 3
const at = (min: number) => new Date(T0 + min * MIN)
const pvc = (p: Partial<PvcRow> & { name: string }): PvcRow => ({ namespace: 'apps', phase: 'Bound', capacity: '10Gi', storageClass: 'longhorn', volume: `pvc-${p.name}`, ...p })
const vol = (name: string, used: number, v: VolumeHealth = {}) => ({ name, size: 100, actualSize: used, recurringJobs: [], ...v })
const run = (min: number, pvcs: PvcRow[] | null, volumes: ReturnType<typeof vol>[] | null = []) =>
  syncStorage(ENV, { cluster: { items: { pvcs } }, longhorn: { ok: true, items: { backups: [], volumes, recurringJobs: [] } } }, at(min))
const events = () => h.db.t.securityEvent as any[]
const setting = (key: string, v: number) => setConfigJson(key, v)
const healthy = { state: 'attached', robustness: 'healthy', desiredReplicas: 3, healthyReplicas: 3, attachExpected: true }

beforeEach(() => { h.db = fakeDb() })

describe('PVC pending and lost', () => {
  it('raises only after the grace, once per PVC, and retitles on recovery', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Pending' })]); await run(9, [pvc({ name: 'data', phase: 'Pending' })])
    expect(events()).toHaveLength(0)
    await run(10, [pvc({ name: 'data', phase: 'Pending' })]); await run(11, [pvc({ name: 'data', phase: 'Pending' })])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.pvc.pending', source: 'k8s_inventory', severity: 40, title: 'Volume claim is pending', environmentId: ENV })
    expect(events()[0].rawEvent).toMatchObject({ namespace: 'apps', pvc: 'data', phase: 'Pending' })
    await run(12, [pvc({ name: 'data' })])
    expect(events()[0].title).toBe('Volume claim is pending (recovered)')
  })
  it('a claim that binds within the grace never raises, and a new episode is a new event', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Pending' })]); await run(5, [pvc({ name: 'data' })]); await run(6, [pvc({ name: 'data', phase: 'Pending' })]); await run(12, [pvc({ name: 'data', phase: 'Pending' })])
    expect(events()).toHaveLength(0)
    await run(16, [pvc({ name: 'data', phase: 'Pending' })])
    expect(events()).toHaveLength(1)
    await run(17, [pvc({ name: 'data' })]); await run(18, [pvc({ name: 'data', phase: 'Pending' })]); await run(28, [pvc({ name: 'data', phase: 'Pending' })])
    expect(events()).toHaveLength(2)
  })
  it('lost is critical and has its own event; the grace is read at run time', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Lost' })]); await run(4, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events()).toHaveLength(0)
    await setting('dco.f.pvc.graceMinutes', 3)
    await run(5, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events()[0]).toMatchObject({ type: 'dco.pvc.lost', severity: 80, title: 'Volume claim is lost' })
  })
  it('a bound claim raises nothing', async () => {
    await run(0, [pvc({ name: 'data' })]); await run(60, [pvc({ name: 'data' })])
    expect(events()).toHaveLength(0)
  })
})

describe('PVC full', () => {
  const full = (used: number, extra: Partial<PvcRow> = {}) => [[pvc({ name: 'data', ...extra })], [vol('pvc-data', used)]] as const
  it.each([[84, 0], [85, 40], [94, 40], [95, 80], [100, 80]])('%i %% used → severity %i (0 = none)', async (used, sev) => {
    await run(0, ...full(used))
    expect(events().map(e => e.severity)).toEqual(sev ? [sev] : [])
    if (sev) expect(events()[0]).toMatchObject({ type: 'dco.pvc.full', title: 'Volume claim is nearly full' })
  })
  it('warn then critical is two events of one episode, both retitled on recovery; usage is in rawEvent only', async () => {
    await run(0, ...full(90)); await run(1, ...full(96)); await run(2, ...full(96))
    expect(events().map(e => e.severity)).toEqual([40, 80])
    expect(events()[1].rawEvent).toMatchObject({ actualSize: 96, size: 100, usedPct: 96 })
    await run(3, ...full(10))
    expect(events().map(e => e.title)).toEqual(['Volume claim is nearly full (recovered)', 'Volume claim is nearly full (recovered)'])
  })
  it('reads the percentages at run time', async () => {
    await run(0, ...full(70))
    expect(events()).toHaveLength(0)
    await setting('dco.f.pvc.warnPct', 70)
    await run(1, ...full(70))
    expect(events()[0].severity).toBe(40)
    await setting('dco.f.pvc.criticalPct', 70)
    await run(2, ...full(70))
    expect(events()).toHaveLength(2)
    expect(events()[1].severity).toBe(80)
  })
  it('skips storage that is not Longhorn-backed, and a Longhorn volume without a size', async () => {
    await run(0, [pvc({ name: 'nfs', storageClass: 'nfs', volume: 'pvc-nfs' }), pvc({ name: 'blank', volume: null }), pvc({ name: 'nosize' })], [vol('pvc-other', 99), { ...vol('pvc-nosize', 99), size: null }])
    expect(events()).toHaveLength(0)
  })
  it('a volume listing that failed judges no "full" and keeps what is open', async () => {
    await run(0, ...full(96))
    await run(1, [pvc({ name: 'data' })], null)
    expect(events()[0].title).toBe('Volume claim is nearly full')
    await run(2, ...full(10))
    expect(events()[0].title).toBe('Volume claim is nearly full (recovered)')
  })
})

describe('Longhorn volume health', () => {
  const v = (x: VolumeHealth) => [vol('pvc-data', 10, { ...healthy, ...x })]
  it('degraded needs fewer healthy replicas than desired for the setting\'s minutes, then raises once', async () => {
    const bad = v({ robustness: 'degraded', healthyReplicas: 2 })
    await run(0, [], bad); await run(9, [], bad)
    expect(events()).toHaveLength(0)
    await run(10, [], bad); await run(11, [], bad)
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.longhorn.volume_degraded', severity: 40, title: 'Longhorn volume is degraded' })
    expect(events()[0].rawEvent).toMatchObject({ volume: 'pvc-data', desiredReplicas: 3, healthyReplicas: 2 })
    await run(12, [], v({}))
    expect(events()[0].title).toBe('Longhorn volume is degraded (recovered)')
  })
  it('a volume made with one replica by design is healthy at 1 of 1, even if robustness says degraded', async () => {
    const one = v({ desiredReplicas: 1, healthyReplicas: 1, robustness: 'degraded' })
    await run(0, [], one); await run(60, [], one)
    expect(events()).toHaveLength(0)
    const lost = v({ desiredReplicas: 1, healthyReplicas: 0 })
    await run(61, [], lost); await run(80, [], lost)
    expect(events()).toHaveLength(1)
  })
  it('without replica counts, robustness decides', async () => {
    const bad = v({ robustness: 'degraded', desiredReplicas: null, healthyReplicas: null })
    await run(0, [], bad); await run(10, [], bad)
    expect(events()).toHaveLength(1)
  })
  it('the minutes are read at run time', async () => {
    const bad = v({ robustness: 'degraded', healthyReplicas: 1 })
    await run(0, [], bad); await run(5, [], bad)
    expect(events()).toHaveLength(0)
    await setting('dco.f.longhornDegraded.minutes', 5)
    await run(6, [], bad)
    expect(events()).toHaveLength(1)
  })
  it('faulted is critical at once, and a faulted volume is not also degraded', async () => {
    await run(0, [], v({ robustness: 'faulted', healthyReplicas: 0 }))
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.longhorn.volume_faulted', severity: 80, title: 'Longhorn volume is faulted' })
  })
  it('detached raises only when a workload expects it attached, after the minutes', async () => {
    const det = (attachExpected: boolean) => v({ state: 'detached', attachExpected, healthyReplicas: 3 })
    await run(0, [], det(false)); await run(60, [], det(false))
    expect(events()).toHaveLength(0)
    await run(61, [], det(true)); await run(70, [], det(true))
    expect(events()).toHaveLength(0)
    await run(71, [], det(true))
    expect(events()[0]).toMatchObject({ type: 'dco.longhorn.volume_detached', severity: 60, title: 'Longhorn volume is detached' })
    await run(72, [], v({}))
    expect(events()[0].title).toBe('Longhorn volume is detached (recovered)')
  })
  it('a healthy volume, an attaching one and a healthy detached one raise nothing', async () => {
    for (const x of [{}, { state: 'attaching' }, { state: 'detached', attachExpected: false }]) await run(0, [], v(x))
    await run(60, [], v({}))
    expect(events()).toHaveLength(0)
  })
  it('is inert for volumes in the shape the gateway sends today', async () => {
    await run(0, [], [vol('pvc-data', 10)]); await run(60, [], [vol('pvc-data', 10)])
    expect(events()).toHaveLength(0)
  })
})

describe('missing data', () => {
  it('does nothing without the listings, and a failed PVC listing keeps open episodes', async () => {
    await syncStorage(ENV, {}, at(0))
    expect(h.db.t.securityConfig).toHaveLength(0)
    await run(0, [pvc({ name: 'data', phase: 'Lost' })]); await run(10, [pvc({ name: 'data', phase: 'Lost' })])
    await run(11, null)
    expect(events()[0].title).toBe('Volume claim is lost')
  })
})
