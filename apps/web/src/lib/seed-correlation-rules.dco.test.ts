import { describe, it, expect, beforeEach, vi } from 'vitest'

type Ev = { id: string; type: string; source: string; severity: number; title: string; createdAt: Date; incidentId: string | null; environmentId: string | null; rawEvent: Record<string, unknown> }
const h = vi.hoisted(() => ({ events: [] as any[], upserts: [] as any[], queries: [] as any[], incidents: [] as any[] }))
vi.mock('@/lib/db', () => {
  const prisma: Record<string, any> = {
    correlationRule: { upsert: async (a: any) => { h.upserts.push(a.create) }, findMany: async () => h.upserts.map(r => ({ ...r })) },
    environment: { findMany: async () => [] },
    securityEvent: {
      // Honours the filters the pattern/threshold queries send, as the database would.
      findMany: async ({ where }: any) => {
        h.queries.push(where)
        return h.events.filter((e: Ev) => (where.incidentId === undefined || e.incidentId === where.incidentId)
          && (!where.source || where.source.in.includes(e.source)) && (!where.type || where.type.in.includes(e.type))
          && (!where.severity || e.severity >= where.severity.gte) && e.environmentId === where.environmentId)
      },
      count: async ({ where }: any) => h.events.filter((e: Ev) => e.incidentId === where.incidentId && e.environmentId === where.environmentId).length,
      // The correlator's linking step.
      updateMany: async ({ where, data }: any) => { const rs = h.events.filter((e: Ev) => where.id.in.includes(e.id) && e.incidentId === where.incidentId); rs.forEach(e => { e.incidentId = data.incidentId }); return { count: rs.length } },
    },
    incident: { findFirst: async () => null, create: async ({ data }: any) => { h.incidents.push(data); return { id: `inc-${h.incidents.length}`, ...data } }, update: async () => ({}), updateMany: async () => ({ count: 0 }), findMany: async () => [] },
    investigation: { findMany: async () => [], findFirst: async () => null, create: async (a: any) => a.data },
    investigationObservable: { upsert: async () => ({}) },
    investigationTimeline: { create: async () => ({}), findFirst: async () => null },
    sourceHealth: { findMany: async () => [], update: async () => ({}) },
  }
  prisma.$transaction = async (fn: (tx: unknown) => unknown) => fn(prisma)
  return { prisma }
})
vi.mock('@/lib/seed-system-epic', () => ({ getSystemRoomId: vi.fn(async () => null) }))
vi.mock('@/lib/room-agents', () => ({ triggerRoomAgentReplies: vi.fn(async () => undefined) }))

import { ensureCorrelationRules } from './seed-correlation-rules'
import { correlateEvents, type NamedRule } from './security/rule-engine'
import { runCorrelator } from '@/workers/security-correlator'

const ev = (data: Partial<Ev> & { type: string }): Ev => ({ id: `e${h.events.length + 1}`, source: 'power_probe', severity: 60, title: 'x', createdAt: new Date(), incidentId: null, environmentId: null, rawEvent: { assetId: 'asset-1' }, ...data })
let rules: NamedRule[]
const run = (names: string[] = ['dco_host_down', 'dco_power']) => correlateEvents('__global__', new Date(Date.now() - 600_000), rules.filter(r => names.includes(r.name)))

beforeEach(async () => {
  h.events = []; h.upserts = []; h.queries = []; h.incidents = []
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

  it('argocd_app opens an incident for degraded, missing and failed-sync events only (sev >= 60, source argocd)', async () => {
    const a = (type: string, severity: number, source = 'argocd') => ev({ type, severity, source, rawEvent: {} })
    h.events = [a('argocd.app.out_of_sync', 50), a('argocd.app.suspended', 20), a('argocd.app.unknown', 30), a('argocd.app.degraded', 70, 'unifi')]
    expect((await run(['argocd_app'])).drafts).toEqual([])
    h.events.push(a('argocd.app.degraded', 70), a('argocd.app.sync_failed', 60))
    expect((await run(['argocd_app'])).drafts.map(d => d.ruleName)).toEqual([expect.stringContaining('argocd')])
  })

  it('container health (sev >= 50) and a sealed Vault (sev 90) match their own rules by type and source; other sources and low severities do not', async () => {
    const names = ['dco_container', 'dco_vault_sealed']
    for (const n of names) expect(h.upserts.find(u => u.name === n)).toMatchObject({ ruleType: 'pattern', environmentId: null, enabled: true, severity: 60 })
    h.events = [ev({ type: 'dco.container.missing', source: 'unifi' }), ev({ type: 'dco.container.unhealthy', source: 'containers', severity: 40 }), ev({ type: 'dco.vault.sealed', source: 'vault_seal', severity: 50 }), ev({ type: 'dco.vault.sealed', source: 'containers', severity: 90 })]
    expect((await run(names)).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.container.missing', source: 'containers', severity: 70 }), ev({ type: 'dco.container.unhealthy', source: 'containers', severity: 50 }), ev({ type: 'dco.vault.sealed', source: 'vault_seal', severity: 90, rawEvent: {} }))
    expect((await run(names)).drafts.map(d => d.ruleName).sort()).toEqual(names)
  })

  it('an event already linked to an incident is not matched again, so one dco.host.down yields exactly one incident', async () => {
    h.events = [ev({ type: 'dco.host.down' })]
    for (let i = 0; i < 4; i++) await runCorrelator() // the real linking step, then later runs
    expect(h.incidents).toHaveLength(1)
    expect(h.incidents[0]).toMatchObject({ hostKey: 'asset-1', severity: 60 })
    expect(h.events[0].incidentId).toBe('inc-1')
    expect(h.queries.some(q => q.incidentId === null)).toBe(true)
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

  it('dco_backup matches stalled, failed and overrun backup events (sev >= 50) from longhorn_backups only', async () => {
    h.events = [ev({ type: 'dco.backup.stalled', source: 'power_probe', severity: 50 }), ev({ type: 'dco.backup.failed', severity: 40, source: 'longhorn_backups' })]
    expect((await run(['dco_backup'])).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.backup.stalled', severity: 50, source: 'longhorn_backups' }), ev({ type: 'dco.backup.window_overrun', severity: 50, source: 'longhorn_backups' }))
    expect((await run(['dco_backup'])).drafts.map(d => d.ruleName)).toEqual(['dco_backup'])
    expect(h.upserts.find(u => u.name === 'dco_backup')).toMatchObject({ enabled: true, environmentId: null })
  })
})

describe('DCO-F2 correlation rule', () => {
  it('dco_workload matches workload and node events of any severity from k8s_inventory only', async () => {
    h.events = [ev({ type: 'dco.workload.pending', source: 'unifi', severity: 40 }), ev({ type: 'dco.asset.new', source: 'k8s_inventory', severity: 50 })]
    expect((await run(['dco_workload'])).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.workload.crashloop', source: 'k8s_inventory', severity: 60, rawEvent: {} }), ev({ type: 'dco.node.cordoned', source: 'k8s_inventory', severity: 30, rawEvent: {} }))
    expect((await run(['dco_workload'])).drafts.map(d => d.ruleName)).toEqual(['dco_workload'])
  })
})

describe('DCO-F3 correlation rule', () => {
  it('dco_storage matches PVC and Longhorn events of any severity from k8s_inventory only', async () => {
    h.events = [ev({ type: 'dco.pvc.full', source: 'unifi', severity: 40 }), ev({ type: 'dco.workload.pending', source: 'k8s_inventory', severity: 40 })]
    expect((await run(['dco_storage'])).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.pvc.pending', source: 'k8s_inventory', severity: 30, rawEvent: {} }), ev({ type: 'dco.pvc.lost', source: 'k8s_inventory', severity: 80, rawEvent: {} }), ev({ type: 'dco.longhorn.volume_degraded', source: 'k8s_inventory', severity: 40, rawEvent: {} }))
    expect((await run(['dco_storage'])).drafts.map(d => d.ruleName)).toEqual(['dco_storage'])
  })
})

describe('DCO-F4 correlation rule', () => {
  it('dco_service_cert matches service and certificate events of any severity from k8s_inventory only', async () => {
    h.events = [ev({ id: 'x1', type: 'dco.cert.expiring', source: 'unifi', severity: 40 }), ev({ id: 'x2', type: 'dco.workload.pending', source: 'k8s_inventory', severity: 40 })]
    expect((await run(['dco_service_cert'])).drafts).toEqual([])
    h.events.push(ev({ id: 'm1', type: 'dco.service.no_endpoints', source: 'k8s_inventory', severity: 60, rawEvent: {} }), ev({ id: 'm2', type: 'dco.cert.not_ready', source: 'k8s_inventory', severity: 40, rawEvent: {} }))
    h.events.push(ev({ id: 'm3', type: 'dco.cert.expiring', source: 'k8s_inventory', severity: 30, rawEvent: {} }))
    const { drafts } = await run(['dco_service_cert'])
    expect(drafts.map(d => d.ruleName)).toEqual(['dco_service_cert'])
    expect([...drafts[0].eventIds].sort()).toEqual(['m1', 'm2', 'm3']) // not the unifi or workload events
  })
})

describe('DCO integration correlation rule', () => {
  it('matches integration outages from the check sources by type, and nothing else', async () => {
    h.events = [ev({ type: 'dco.integration.down', source: 'unifi' }), ev({ type: 'dco.host.down', source: 'gateway_inbound' }), ev({ type: 'dco.integration.down', source: 'vault_reach', severity: 30 })]
    expect((await run(['dco_integration_down'])).drafts).toEqual([])
    h.events.push(ev({ type: 'dco.integration.down', source: 'gateway_inbound', severity: 70, rawEvent: {} }), ev({ type: 'dco.integration.down', source: 'eso_sync', severity: 60, rawEvent: {} }))
    const { drafts } = await run(['dco_integration_down'])
    expect(drafts).toHaveLength(1)
    expect(drafts[0].eventIds).toHaveLength(2) // only the two outage events
  })
})
