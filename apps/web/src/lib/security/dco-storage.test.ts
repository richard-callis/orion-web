import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => undefined) }))

import { setConfigJson } from './dco-config'
import { syncStorage, type PvcRow, type VolumeHealth } from './dco-storage'

const T0 = new Date('2026-11-30T00:00:00Z').getTime(), MIN = 60_000, ENV = 'env-1'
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
  it('pending then lost: lost raises at the original grace and pending is never posted as recovered while lost is open', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Pending' })]); await run(10, [pvc({ name: 'data', phase: 'Pending' })])
    await run(11, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events().map(e => [e.type, e.title])).toEqual([['dco.pvc.pending', 'Volume claim is pending'], ['dco.pvc.lost', 'Volume claim is lost']])
    await run(12, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events().map(e => e.title)).toEqual(['Volume claim is pending', 'Volume claim is lost'])
    await run(13, [pvc({ name: 'data' })])
    expect(events().map(e => e.title)).toEqual(['Volume claim is pending (recovered)', 'Volume claim is lost (recovered)'])
  })
  it('a claim that goes pending then lost inside the grace raises lost when the grace from the first poll is over', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Pending' })]); await run(6, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events()).toHaveLength(0)
    await run(10, [pvc({ name: 'data', phase: 'Lost' })])
    expect(events().map(e => e.type)).toEqual(['dco.pvc.lost'])
    expect(events()[0].rawEvent).toMatchObject({ minutes: 10 })
  })
  it('a claim deleted while its episode is open is retitled', async () => {
    await run(0, [pvc({ name: 'data', phase: 'Pending' })]); await run(10, [pvc({ name: 'data', phase: 'Pending' })])
    await run(11, [])
    expect(events()[0].title).toBe('Volume claim is pending (recovered)')
  })
  it('the same claim in two environments keeps two episodes', async () => {
    const snap = { cluster: { items: { pvcs: [pvc({ name: 'data', phase: 'Lost' })] } } }
    await setting('dco.f.pvc.graceMinutes', 1)
    for (const env of ['env-1', 'env-2']) { await syncStorage(env, snap, at(0)); await syncStorage(env, snap, at(1)) }
    expect(events().map(e => e.environmentId)).toEqual(['env-1', 'env-2'])
    expect(new Set(events().map(e => e.dedupKey)).size).toBe(2)
    expect(h.db.t.securityConfig.map((c: any) => c.key).sort()).toEqual(['dco.f.pvc.graceMinutes', 'dco.k8s.storage.env-1', 'dco.k8s.storage.env-2'])
    await syncStorage('env-1', { cluster: { items: { pvcs: [pvc({ name: 'data' })] } } }, at(2))
    expect(events().map(e => e.title)).toEqual(['Volume claim is lost (recovered)', 'Volume claim is lost'])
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
  it('critical falling to warn retitles the critical event and a second critical crossing is a new event', async () => {
    await run(0, ...full(96)); await run(1, ...full(90))
    expect(events().map(e => [e.severity, e.title])).toEqual([[80, 'Volume claim is nearly full (recovered)'], [40, 'Volume claim is nearly full']])
    await run(2, ...full(96))
    expect(events().map(e => [e.severity, e.title])).toEqual([[80, 'Volume claim is nearly full (recovered)'], [40, 'Volume claim is nearly full'], [80, 'Volume claim is nearly full']])
    expect(events()[2].dedupKey).not.toBe(events()[0].dedupKey)
    await run(3, ...full(96))
    expect(events()).toHaveLength(3)
  })
  it('an open episode is held while usage is within 2 points of warnPct (84 / 85 / 84 / 85 is one event)', async () => {
    await run(0, ...full(85)); await run(1, ...full(84)); await run(2, ...full(85))
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Volume claim is nearly full')
    await run(3, ...full(83))
    expect(events()[0].title).toBe('Volume claim is nearly full')
    await run(4, ...full(82))
    expect(events()[0].title).toBe('Volume claim is nearly full (recovered)')
    await run(7, ...full(84))
    expect(events()).toHaveLength(1)
  })
  it('a claim deleted while full is retitled, and a volume listing without actualSize closes the episode', async () => {
    await run(0, ...full(90)); await run(1, [])
    expect(events()[0].title).toBe('Volume claim is nearly full (recovered)')
    await run(2, ...full(90)); await run(3, [pvc({ name: 'data' })], [{ ...vol('pvc-data', 90), actualSize: null }])
    expect(events()[1].title).toBe('Volume claim is nearly full (recovered)')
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
    for (const x of [{}, { state: 'attaching', attachExpected: false }, { state: 'detached', attachExpected: false }]) { await run(0, [], v(x)); await run(60, [], v(x)) }
    expect(events()).toHaveLength(0)
  })
  it('a rebuilding replica (counted healthy) still raises degraded when the volume wants more than one replica', async () => {
    const reb = v({ robustness: 'degraded', healthyReplicas: 3 })
    await run(0, [], reb); await run(10, [], reb)
    expect(events().map(e => e.type)).toEqual(['dco.longhorn.volume_degraded'])
  })
  it('degraded then faulted: faulted raises at once and degraded is not posted as recovered; faulted then degraded keeps the grace', async () => {
    const deg = v({ robustness: 'degraded', healthyReplicas: 2 }), fau = v({ robustness: 'faulted', healthyReplicas: 0 })
    await run(0, [], deg); await run(10, [], deg); await run(11, [], fau); await run(12, [], fau)
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is degraded', 'Longhorn volume is faulted'])
    await run(13, [], deg)
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is degraded', 'Longhorn volume is faulted'])
    await run(14, [], v({}))
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is degraded (recovered)', 'Longhorn volume is faulted (recovered)'])
    await run(20, [], fau); await run(21, [], deg)
    await run(30, [], deg)
    expect(events().map(e => e.type)).toEqual(['dco.longhorn.volume_degraded', 'dco.longhorn.volume_faulted', 'dco.longhorn.volume_faulted', 'dco.longhorn.volume_degraded'])
    expect(events()[2].title).toBe('Longhorn volume is faulted')
  })
  it('a volume that is attaching while a workload needs it raises detached after the minutes', async () => {
    const att = v({ state: 'attaching', attachExpected: true })
    await run(0, [], att); await run(9, [], att)
    expect(events()).toHaveLength(0)
    await run(10, [], att)
    expect(events()[0]).toMatchObject({ type: 'dco.longhorn.volume_detached', title: 'Longhorn volume is detached' })
  })
  it('the minutes for detached are read at run time', async () => {
    const det = v({ state: 'detached', attachExpected: true })
    await run(0, [], det); await run(5, [], det)
    expect(events()).toHaveLength(0)
    await setting('dco.f.longhornDegraded.minutes', 5)
    await run(6, [], det)
    expect(events()).toHaveLength(1)
  })
  it('a volume deleted, or a listing that is OK but empty, retitles open volume episodes', async () => {
    await run(0, [], v({ robustness: 'faulted' })); await run(1, [], v({ state: 'detached', attachExpected: true, healthyReplicas: 3 }))
    await run(2, [], [])
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is faulted (recovered)'])
    await run(3, [], v({ state: 'detached', attachExpected: true })); await run(13, [], v({ state: 'detached', attachExpected: true }))
    await run(14, [], [])
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is faulted (recovered)', 'Longhorn volume is detached (recovered)'])
  })
  it('a gateway that stops sending the health fields closes open volume episodes', async () => {
    await run(0, [], v({ robustness: 'faulted' }))
    await run(1, [], [vol('pvc-data', 10)])
    expect(events()[0].title).toBe('Longhorn volume is faulted (recovered)')
  })
  it('a failed (null) volume listing keeps degraded, faulted and detached episodes', async () => {
    const three = [vol('pvc-a', 10, { ...healthy, robustness: 'degraded', healthyReplicas: 2 }), vol('pvc-b', 10, { ...healthy, robustness: 'faulted' }), vol('pvc-c', 10, { ...healthy, state: 'detached' })]
    await run(0, [], three); await run(10, [], three)
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is faulted', 'Longhorn volume is degraded', 'Longhorn volume is detached'])
    await run(11, [], null)
    expect(events().map(e => e.title)).toEqual(['Longhorn volume is faulted', 'Longhorn volume is degraded', 'Longhorn volume is detached'])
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
