import { describe, it, expect, beforeEach, vi } from 'vitest'

type Ev = { id: string; type: string; source: string; severity: number; title: string; createdAt: Date; incidentId: string | null; environmentId: string | null; rawEvent: Record<string, unknown> }
const h = vi.hoisted(() => ({ events: [] as any[], upserts: [] as any[], queries: [] as any[] }))
vi.mock('@/lib/db', () => ({
  prisma: {
    correlationRule: { upsert: async (a: any) => { h.upserts.push(a.create) } },
    securityEvent: {
      // Honours the filters the pattern/threshold queries send, as the database would.
      findMany: async ({ where }: any) => {
        h.queries.push(where)
        return h.events.filter((e: Ev) => (where.incidentId === undefined || e.incidentId === where.incidentId)
          && (!where.source || where.source.in.includes(e.source)) && (!where.type || where.type.in.includes(e.type))
          && (!where.severity || e.severity >= where.severity.gte) && e.environmentId === where.environmentId)
      },
    },
  },
}))

import { ensureCorrelationRules } from './seed-correlation-rules'
import { correlateEvents, type NamedRule } from './security/rule-engine'

const ev = (data: Partial<Ev> & { type: string }): Ev => ({ id: `e${h.events.length + 1}`, source: 'power_probe', severity: 60, title: 'x', createdAt: new Date(), incidentId: null, environmentId: null, rawEvent: { assetId: 'asset-1' }, ...data })
let rules: NamedRule[]
const run = (names: string[] = ['dco_host_down', 'dco_power']) => correlateEvents('__global__', new Date(Date.now() - 600_000), rules.filter(r => names.includes(r.name)))

beforeEach(async () => {
  h.events = []; h.upserts = []; h.queries = []
  await ensureCorrelationRules()
  rules = h.upserts.map(r => ({ name: r.name, params: r.params }))
})

describe('DCO power/host correlation rules', () => {
  it('are seeded as global, enabled pattern rules scoped to type and the DCO source names', () => {
    for (const name of ['dco_host_down', 'dco_power']) {
      const r = h.upserts.find(u => u.name === name)
      expect(r).toMatchObject({ ruleType: 'pattern', environmentId: null, enabled: true, severity: 60 })
      expect(r.params).toMatchObject({ type: 'pattern', field: 'type' })
      expect(r.params.sourceFilter.length).toBeGreaterThan(0)
    }
  })

  it('host.down at sev 60 and power events at sev >= 50 match; asset events, other sources and low severities do not', async () => {
    h.events = [ev({ type: 'dco.asset.ip_changed', severity: 30, source: 'unifi' }), ev({ type: 'dco.host.down', source: 'unifi' }), ev({ type: 'dco.power.window', severity: 40 })]
    expect((await run()).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.power.window', severity: 50 }), ev({ type: 'dco.power.unplanned_up' }), ev({ type: 'dco.host.down' }))
    const { drafts } = await run()
    expect(drafts.map(d => d.ruleName).sort()).toEqual(['dco_host_down', 'dco_power'])
    expect(drafts.every(d => d.hostKey === 'asset-1')).toBe(true) // the matched event's rawEvent.assetId
  })

  it('an event already linked to an incident is not matched again, so one dco.host.down yields exactly one incident', async () => {
    h.events = [ev({ type: 'dco.host.down' })]
    const first = await run()
    expect(first.drafts).toHaveLength(1)
    h.events[0].incidentId = 'inc-1' // what the correlator does when it persists the incident
    for (let i = 0; i < 3; i++) expect((await run()).drafts).toEqual([]) // later 30 s runs
    expect(h.queries.every(q => q.incidentId === null)).toBe(true)
  })

  it('a threshold rule skips events that are already in an incident', async () => {
    h.events = [ev({ type: 'x', incidentId: 'inc-1' }), ev({ type: 'x' })]
    const t: NamedRule = { name: 't', params: { type: 'threshold', field: 'type', op: 'gte', value: 2, window: 600, groupBy: ['type'], typeFilter: ['x'] } }
    expect((await correlateEvents('__global__', new Date(Date.now() - 600_000), [t])).drafts).toEqual([])
  })

  it('no dco.* event title is matched by the port_scan rule, whatever a device calls itself', async () => {
    h.events = [ev({ type: 'dco.power.window', title: 'Power window overdue · owner heartbeat lost', severity: 50 })]
    expect((await run(['port_scan'])).drafts).toEqual([])
  })
})
