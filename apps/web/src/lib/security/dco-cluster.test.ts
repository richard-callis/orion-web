import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => undefined) }))

import { setConfigJson } from './dco-config'
import { syncCluster } from './dco-cluster'

const T0 = new Date('2026-11-30T00:00:00Z').getTime(), MIN = 60_000, DAY = 86_400_000, ENV = 'env-1'
const at = (min: number) => new Date(T0 + min * MIN)
const slice = (o: Partial<{ service: string; ready: number; notReady: number; headless: boolean; managedBy: string | null }> = {}) =>
  ({ namespace: 'apps', service: 'web', ready: 0, notReady: 2, headless: false, managedBy: 'endpointslice-controller.k8s.io', ...o })
const cert = (days: number | null, o: Partial<{ name: string; ready: 'True' | 'False' | 'Unknown' | null; renewalTime: string | null }> = {}) =>
  ({ namespace: 'apps', name: 'site', ready: 'True' as const, notAfter: days === null ? null : new Date(T0 + days * DAY).toISOString(), renewalTime: null as string | null, ...o })
type Items = { endpointSlices?: ReturnType<typeof slice>[] | null; certificates?: ReturnType<typeof cert>[] | null }
const run = (min: number, items: Items, errors?: Record<string, string>) => syncCluster(ENV, { cluster: { items, errors } }, at(min))
const events = () => h.db.t.securityEvent as any[]

beforeEach(() => { h.db = fakeDb() })

describe('service without endpoints', () => {
  it('raises after the minutes, once per episode, then retitles on recovery', async () => {
    await run(0, { endpointSlices: [slice()] })
    await run(4, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(0)
    await run(5, { endpointSlices: [slice()] })
    await run(6, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.service.no_endpoints', source: 'k8s_inventory', severity: 60, title: 'Service has no ready endpoints', environmentId: ENV })
    expect(events()[0].rawEvent).toMatchObject({ namespace: 'apps', service: 'web', ready: 0, notReady: 2 })
    await run(7, { endpointSlices: [slice({ ready: 1, notReady: 1 })] })
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Service has no ready endpoints (recovered)')
    await run(8, { endpointSlices: [slice()] }); await run(14, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(2) // a new episode, a new event
  })
  it('keeps a raised episode open through 0 ready / 0 not-ready, and ends it when a ready endpoint appears', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(5, { endpointSlices: [slice()] })
    await run(6, { endpointSlices: [slice({ notReady: 0 })] })
    expect(events()[0].title).toBe('Service has no ready endpoints')
    await run(7, { endpointSlices: [slice({ ready: 1 })] })
    expect(events()[0].title).toBe('Service has no ready endpoints (recovered)')
  })
  it('a blip shorter than the minutes never raises', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(3, { endpointSlices: [slice({ ready: 1 })] }); await run(6, { endpointSlices: [slice()] })
    await run(9, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(0)
  })
  it.each([
    ['headless', { headless: true }],
    ['selector-less (slices not managed by the controller)', { managedBy: null }],
    ['scaled to zero or no pods (0 ready, 0 not ready)', { notReady: 0 }],
    ['with a ready endpoint', { ready: 1 }],
  ])('excludes a %s service', async (_n, o) => {
    await run(0, { endpointSlices: [slice(o)] }); await run(10, { endpointSlices: [slice(o)] })
    expect(events()).toHaveLength(0)
  })
  it('honours the opt-out list at run time', async () => {
    await setConfigJson('dco.f.serviceOptOut', ['apps/web'])
    await run(0, { endpointSlices: [slice(), slice({ service: 'api' })] }); await run(10, { endpointSlices: [slice(), slice({ service: 'api' })] })
    expect(events().map(e => e.rawEvent.service)).toEqual(['api'])
  })
  it('retitles a raised episode as opted out, not recovered, when the service is added to the opt-out list', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(5, { endpointSlices: [slice()] })
    expect(events()[0].title).toBe('Service has no ready endpoints')
    await setConfigJson('dco.f.serviceOptOut', ['apps/web'])
    await run(6, { endpointSlices: [slice()] })
    expect(events()[0].title).toBe('Service has no ready endpoints (opted out)')
  })
  it('retitles a raised episode as opted out, not recovered, when it is opted out at 0 ready / 0 not-ready', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(5, { endpointSlices: [slice()] })
    await setConfigJson('dco.f.serviceOptOut', ['apps/web'])
    await run(6, { endpointSlices: [slice({ notReady: 0 })] })
    expect(events()[0].title).toBe('Service has no ready endpoints (opted out)')
  })
  it('warns about opt-out entries without a namespace', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await setConfigJson('dco.f.serviceOptOut', ['web', 'apps/api'])
    await run(0, { endpointSlices: [slice()] })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('web'))
    expect(warn.mock.calls[0][0]).not.toContain('apps/api')
    warn.mockRestore()
  })
  it('takes the minutes from the settings at run time', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(2, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(0)
    await setConfigJson('dco.f.noEndpoints.minutes', 2)
    await run(3, { endpointSlices: [slice()] })
    expect(events()).toHaveLength(1)
  })
})

describe('certificate expiry', () => {
  it.each([[22, null], [21, 40], [8, 40], [7, 60], [3, 60], [2, 80], [-1, 80]])('%s days left → severity %s', async (days, sev) => {
    await run(0, { certificates: [cert(days)] })
    if (sev === null) return expect(events()).toHaveLength(0)
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.cert.expiring', severity: sev, title: 'Certificate is expiring' })
    expect(events()[0].rawEvent).toMatchObject({ namespace: 'apps', certificate: 'site' })
  })
  it('reports only a certificate whose renewal is overdue, unknown or failing', async () => {
    const ahead = new Date(T0 + 2 * DAY).toISOString(), past = new Date(T0 - DAY).toISOString()
    await run(0, { certificates: [cert(5, { renewalTime: ahead })] })
    expect(events()).toHaveLength(0)
    await run(1, { certificates: [cert(5, { renewalTime: ahead, ready: 'Unknown' })] })
    expect(events()).toHaveLength(1)
    h.db = fakeDb()
    await run(0, { certificates: [cert(5, { renewalTime: past })] })
    expect(events().map(e => e.severity)).toEqual([60])
    h.db = fakeDb()
    await run(0, { certificates: [cert(5, { renewalTime: null })] })
    expect(events().map(e => e.severity)).toEqual([60])
  })
  it('a renewal inside the warn window ends the episode and opens a new one', async () => {
    await run(0, { certificates: [cert(10)] })
    await run(1, { certificates: [cert(15)] })
    expect(events()).toHaveLength(2)
    expect(events().map(e => e.title)).toEqual(['Certificate is expiring (recovered)', 'Certificate is expiring'])
    expect(events()[0].dedupKey).not.toBe(events()[1].dedupKey)
  })
  it('escalates within one episode on the same event, and recovers on renewal', async () => {
    await run(0, { certificates: [cert(10)] })
    await run(60, { certificates: [cert(10)] })
    expect(events()).toHaveLength(1)
    expect(events()[0].severity).toBe(40)
    const c = cert(10)
    await syncCluster(ENV, { cluster: { items: { certificates: [c] } } }, new Date(T0 + 4 * DAY)) // 6 days left
    await syncCluster(ENV, { cluster: { items: { certificates: [c] } } }, new Date(T0 + 4 * DAY + MIN))
    expect(events()).toHaveLength(1)
    expect(events()[0].severity).toBe(60)
    await run(5 * 1440, { certificates: [{ ...cert(90), notAfter: new Date(T0 + 95 * DAY).toISOString() }] })
    expect(events()[0].title).toBe('Certificate is expiring (recovered)')
    expect(events()).toHaveLength(1)
  })
  it('takes the levels from the settings at run time', async () => {
    await run(0, { certificates: [cert(5)] })
    expect(events()[0].severity).toBe(60)
    await setConfigJson('dco.f.cert.criticalDays', 6)
    await run(1, { certificates: [cert(5)] })
    expect(events()[0].severity).toBe(80)
    expect(events()).toHaveLength(1)
  })
  it('ignores a certificate without a readable notAfter', async () => {
    await run(0, { certificates: [cert(null), { ...cert(1), notAfter: 'soon' }] })
    expect(events()).toHaveLength(0)
  })
})

describe('certificate not ready', () => {
  it('raises only for Ready=False after the grace, and recovers', async () => {
    const bad = cert(60, { ready: 'False' })
    await run(0, { certificates: [bad, cert(60, { name: 'u', ready: 'Unknown' }), cert(60, { name: 'n', ready: null })] })
    const all = [bad, cert(60, { name: 'u', ready: 'Unknown' }), cert(60, { name: 'n', ready: null })]
    await run(29, { certificates: all })
    expect(events()).toHaveLength(0)
    await run(30, { certificates: all })
    expect(events()).toHaveLength(1)
    expect(events().filter(e => e.type === 'dco.cert.not_ready').map(e => e.rawEvent.certificate)).toEqual(['site'])
    expect(events()[0]).toMatchObject({ type: 'dco.cert.not_ready', severity: 40, title: 'Certificate is not ready' })
    await run(31, { certificates: [cert(60)] })
    expect(events()[0].title).toBe('Certificate is not ready (recovered)')
  })
  it('takes the grace from the settings at run time', async () => {
    await setConfigJson('dco.f.cert.notReadyMinutes', 5)
    await run(0, { certificates: [cert(60, { ready: 'False' })] }); await run(5, { certificates: [cert(60, { ready: 'False' })] })
    expect(events()).toHaveLength(1)
  })
})

describe('listings that are absent', () => {
  it('raises nothing without cert-manager, an older gateway or no cluster part', async () => {
    await run(0, { certificates: null, endpointSlices: null }); await run(60, { certificates: null })
    await syncCluster(ENV, {}, at(90)); await syncCluster(ENV, { cluster: {} }, at(120))
    expect(events()).toHaveLength(0)
  })
  it('a listing that fails keeps its open episodes, and the other listing still works', async () => {
    await run(0, { certificates: [cert(1)] })
    await run(1, { certificates: null, endpointSlices: [slice()] })
    expect(events()[0].title).toBe('Certificate is expiring')
    await run(7, { certificates: null, endpointSlices: [slice()] })
    expect(events().map(e => e.type)).toEqual(['dco.cert.expiring', 'dco.service.no_endpoints'])
    await run(8, { certificates: [], endpointSlices: [slice()] }) // an empty listing is a real "none": the episode ends
    expect(events()[0].title).toBe('Certificate is expiring (recovered)')
  })
  it('a failed endpoint listing keeps a raised no_endpoints episode', async () => {
    await run(0, { endpointSlices: [slice()] }); await run(5, { endpointSlices: [slice()] })
    await run(6, { endpointSlices: null, certificates: [] }, { endpointSlices: 'forbidden' })
    expect(events()[0].title).toBe('Service has no ready endpoints')
    await run(7, { endpointSlices: [slice({ ready: 1 })] })
    expect(events()[0].title).toBe('Service has no ready endpoints (recovered)')
  })
  it('a failed certificate listing keeps a raised not_ready episode', async () => {
    await run(0, { certificates: [cert(60, { ready: 'False' })] }); await run(30, { certificates: [cert(60, { ready: 'False' })] })
    await run(31, { certificates: null, endpointSlices: [] })
    expect(events()[0].title).toBe('Certificate is not ready')
    await run(32, { certificates: [cert(60)] })
    expect(events()[0].title).toBe('Certificate is not ready (recovered)')
  })
  it('closes the episodes of a listing that is gone (cert-manager uninstalled, no cluster part)', async () => {
    await run(0, { certificates: [cert(1)] })
    await run(1, { certificates: null }, { certificates: 'the server doesn\'t have a resource type "certificates"' })
    expect(events()[0].title).toBe('Certificate is expiring (recovered)')
    await run(2, { certificates: [cert(1)] })
    expect(events()).toHaveLength(2)
    await syncCluster(ENV, {}, at(3))
    expect(events()[1].title).toBe('Certificate is expiring (recovered)')
  })
})
