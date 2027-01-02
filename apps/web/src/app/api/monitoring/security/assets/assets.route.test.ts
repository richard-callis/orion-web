/** Assets API: admin auth, filters, host page payload, merged redirect, known PATCH. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ admin: true, asset: null as any, events: [] as any[], where: null as any, updateCount: 1, patched: null as any, aliasOnly: false, rows: [] as any[], env: [] as any[], envQuery: null as any, take: 0 as number | undefined, finds: [] as any[] }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (!h.admin) throw new Error('no'); return {} }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    asset: {
      findMany: vi.fn(async (a: any) => { if (a.distinct) return [{ vlan: 'lab' }]; h.where = a.where.AND[0]; h.take = a.take; h.finds.push(a); return h.rows }),
      count: vi.fn(async (a: any) => (a.where === h.where ? 47 : -1)),
      fields: { primaryMac: 'primaryMac-column' },
      findUnique: vi.fn(async () => h.asset),
      updateMany: vi.fn(async (a: any) => { h.patched = a; return { count: h.updateCount } }),
    },
    sourceHealth: { findMany: vi.fn(async () => [{ source: 'unifi', lastSeenAt: new Date(Date.now() - 3_600_000), staleAfterMs: 300_000 }]) },
    environmentSourceHealth: { findMany: vi.fn(async (a: any) => { h.envQuery = a.where; return h.env }) },
    securityEvent: { findMany: vi.fn(async (a: any) => { h.where = a.where; return h.events }) },
  },
}))

import { GET as list } from './route'
import { GET as one, PATCH } from './[id]/route'

const ctx = { params: Promise.resolve({ id: 'a1' }) }
const patch = (body: unknown) => PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }), ctx)
const base = { id: 'a1', mergedIntoId: null, addresses: [], workloadAddresses: [], stateChanges: [], powerWindows: [] }

beforeEach(() => { h.admin = true; h.asset = null; h.events = []; h.where = null; h.updateCount = 1; h.patched = null; h.rows = []; h.env = []; h.envQuery = null; h.finds = [] })

describe('GET /assets', () => {
  it('rejects non-admins', async () => {
    h.admin = false
    expect((await list(new Request('http://x/api'))).status).toBe(401)
  })
  it('builds filters from the query and reports stale sources', async () => {
    const res = await list(new Request('http://x/api?kind=nas&state=up&network=lab&unknown=1&q=AA-BB'))
    const body = await res.json()
    expect(h.where).toMatchObject({ mergedIntoId: null, kind: 'nas', state: 'up', vlan: 'lab', known: false })
    expect(h.where.OR.some((c: any) => c.primaryMac?.contains === 'aa:bb')).toBe(true)
    expect(body.sources[0]).toMatchObject({ source: 'unifi', status: 'down' })
    expect(body.networks).toEqual(['lab'])
  })
})

describe('GET /assets (filters together and the count)', () => {
  it('applies every filter at once and counts the matches of the same filters, not of the page', async () => {
    const body = await (await list(new Request('http://x/api?q=cam&kind=iot&state=new&network=lab&unnamed=1'))).json()
    expect(h.where).toMatchObject({ kind: 'iot', known: false, vlan: 'lab', name: { equals: 'primaryMac-column' } })
    expect(h.where).not.toHaveProperty('state')
    expect(h.where.OR).toContainEqual({ name: { contains: 'cam', mode: 'insensitive' } })
    expect(body.total).toBe(47)
    expect(h.take).toBe(25)
  })
  it('fills the page with named devices first and the rest with unnamed ones, in a stable order', async () => {
    h.rows = [{ id: 'a1' }]
    const body = await (await list(new Request('http://x/api'))).json()
    const unnamed = { name: { equals: 'primaryMac-column' } }
    expect(h.finds.map(f => [f.where.AND[1], f.take])).toEqual([[{ OR: [{ primaryMac: null }, { NOT: unnamed }] }, 25], [unnamed, 24]])
    expect(h.finds[1].orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }])
    expect(body.assets).toHaveLength(2)
  })
  it('returns every match with all=1', async () => {
    await list(new Request('http://x/api?all=1'))
    expect(h.take).toBeUndefined()
  })
})

describe('GET /assets (MAC search forms)', () => {
  const macTerms = async (q: string) => {
    await list(new Request(`http://x/api?q=${encodeURIComponent(q)}`))
    return h.where.OR.filter((c: any) => c.primaryMac).map((c: any) => c.primaryMac.contains)
  }
  it.each(['00:00:5e:00:53:01', '00-00-5E-00-53-01', '00005e005301', '0000.5e00.5301', '00:00:5E:00:53:01', '0000-5E00-5301'])('searches %s as the colon form', async q => {
    expect(await macTerms(q)).toEqual(['00:00:5e:00:53:01'])
    expect(h.where.OR).toContainEqual({ addresses: { some: { value: { contains: '00:00:5e:00:53:01' } } } })
  })
  it('does not rewrite a non-MAC query that contains 12 hex chars among other characters', async () => {
    expect(await macTerms('Host-00005e005301')).toEqual(['host:00005e005301'])
    expect(await macTerms('cafe-00005e005301.lab')).toEqual(['cafe:00005e005301.lab'])
  })
  it('keeps partial MACs and other lengths as before', async () => {
    expect(await macTerms('00-00-5E')).toEqual(['00:00:5e'])
    expect(await macTerms('00005e0053012')).toEqual(['00005e0053012'])
  })
})

describe('GET /assets (sources)', () => {
  it('names the cluster of a per-environment source', async () => {
    h.env = [{ source: 'k8s_inventory', lastSeenAt: null, staleAfterMs: 300_000, environmentId: 'e1', environment: { name: 'lab' } }]
    const body = await (await list(new Request('http://x/api'))).json()
    expect(body.sources).toContainEqual(expect.objectContaining({ source: 'k8s_inventory', environmentId: 'e1', environmentName: 'lab' }))
  })
})

describe('GET /assets/[id]', () => {
  it('rejects non-admins, 404s unknown ids, and redirects merged ones', async () => {
    h.admin = false
    expect((await one(new Request('http://x'), ctx)).status).toBe(401)
    h.admin = true
    expect((await one(new Request('http://x'), ctx)).status).toBe(404)
    h.asset = { ...base, mergedIntoId: 'a2' }
    expect(await (await one(new Request('http://x'), ctx)).json()).toEqual({ mergedIntoId: 'a2' })
  })
  it('flags an overdue, orphaned run and scopes alerts to dco.* events for this asset', async () => {
    const opened = new Date(Date.now() - 3 * 86_400_000)
    h.asset = { ...base, powerWindows: [{ name: 'nightly', ownerRef: 'systemd:x@example', maxDurationMin: 240, graceMin: 30, heartbeatEveryMin: 5,
      runs: [{ id: 'r1', openedAt: opened, expectedOffAt: null, lastHeartbeatAt: opened, status: 'open' }] }] }
    const body = await (await one(new Request('http://x'), ctx)).json()
    expect(body.windows[0]).toMatchObject({ runId: 'r1', overdue: true, orphaned: true })
    expect(h.where).toEqual({ type: { startsWith: 'dco.' }, rawEvent: { path: ['assetId'], equals: 'a1' } })
  })
  it('ignores a stale stored status when the heartbeat is current, and reports windows, BMC and the cluster inventory source', async () => {
    const now = new Date()
    h.asset = { ...base, environmentId: 'e1', probe: { bmcRef: 'bmc/x' }, powerWindows: [{ name: 'n', ownerRef: 'o', maxDurationMin: 240, graceMin: 30, heartbeatEveryMin: 5, runs: [{ id: 'r1', openedAt: now, expectedOffAt: null, lastHeartbeatAt: now, status: 'orphaned' }] }] }
    h.env = [{ source: 'k8s_inventory', lastSeenAt: now }]
    const body = await (await one(new Request('http://x'), ctx)).json()
    expect(body.windows[0]).toMatchObject({ overdue: false, orphaned: false })
    expect(body).toMatchObject({ windowNames: ['n'], hasBmc: true })
    expect(h.envQuery).toEqual({ environmentId: 'e1', source: 'k8s_inventory' })
    expect(body.sources.some((s: any) => s.source === 'k8s_inventory')).toBe(true)
  })
  it('reports a fresh run as neither overdue nor orphaned', async () => {
    const now = new Date()
    h.asset = { ...base, powerWindows: [{ name: 'n', ownerRef: 'o', maxDurationMin: 240, graceMin: 30, heartbeatEveryMin: 5, runs: [{ id: 'r1', openedAt: now, expectedOffAt: null, lastHeartbeatAt: now, status: 'open' }] }] }
    const body = await (await one(new Request('http://x'), ctx)).json()
    expect(body.windows[0]).toMatchObject({ overdue: false, orphaned: false })
  })
})

describe('PATCH /assets/[id]', () => {
  it('rejects non-admins and bad bodies', async () => {
    h.admin = false
    expect((await patch({ known: true })).status).toBe(401)
    h.admin = true
    expect((await patch({ known: 'yes' })).status).toBe(400)
    expect(h.patched).toBeNull()
  })
  it('sets only `known` and 404s a missing asset', async () => {
    expect((await patch({ known: true })).status).toBe(200)
    expect(h.patched.data).toEqual({ known: true })
    h.updateCount = 0
    expect((await patch({ known: true })).status).toBe(404)
  })
})
