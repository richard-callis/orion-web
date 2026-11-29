import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Row = Record<string, any>
const db = vi.hoisted(() => ({ bugs: [] as Row[], events: [] as Row[], settings: new Map<string, unknown>() }))
const client = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }))

vi.mock('@/lib/db', () => ({
  prisma: {
    systemSetting: { findUnique: async ({ where }: any) => (db.settings.has(where.key) ? { value: db.settings.get(where.key) } : null), upsert: async ({ where, create }: any) => { db.settings.set(where.key, create.value) } },
    backgroundJob: { findMany: async () => [] }, jobRun: { findMany: async () => [] },
    sourceHealth: { findMany: async () => [{ source: 'vault_reach', lastSeenAt: new Date('2026-11-29T08:00:00Z'), staleAfterMs: 180_000, environmentId: null }] },
    environmentSourceHealth: { findMany: async () => [] },
    securityEvent: { findMany: async ({ where }: any) => db.events.filter(e => e.type === where.type && where.source.in.includes(e.source) && e.lastSeen >= where.lastSeen.gte) },
    bug: {
      findMany: async ({ where }: any) => db.bugs.filter(b => (where.fingerprint ? where.fingerprint.in.includes(b.fingerprint) : true)),
      findFirst: async () => db.bugs.find(b => b.status === 'open' && b.severity === 'high' && !b.fixRequestRef) ?? null,
      create: async ({ data }: any) => { db.bugs.push({ id: `bug${db.bugs.length + 1}`, createdAt: new Date(), fixRequestRef: null, ...data }) },
      update: async ({ where, data }: any) => { Object.assign(db.bugs.find(b => b.id === where.id)!, data) },
    },
  },
}))
vi.mock('@/lib/token-budget', () => ({ recordTokenUsage: vi.fn() }))
vi.mock('@/lib/dispatcher-requests', () => ({
  isDispatcherConfigured: () => true, listRequests: client.list, createRequest: client.create,
  dispatcherConfig: () => ({ url: 'https://dispatcher.example.com', token: 't', repo: 'owner/name' }),
}))

import { runSelfDiagnosis } from './self-diagnosis'
import { runSelfImprovement } from './self-improvement'

const NOW = new Date('2026-11-29T10:00:00Z')
const ev = (over: Row = {}): Row => ({
  type: 'dco.integration.down', source: 'gateway_inbound', environmentId: 'env1', severity: 70, title: 'Gateway unreachable from ORION while its heartbeats still arrive',
  dedupKey: 'dco.integration.down:gateway:env1:2026-11-29T09:50:00.000Z', lastSeen: new Date(NOW.getTime() - 60_000),
  rawEvent: { targetKind: 'gateway', target: 'gw.example.com:8080', failureClass: 'tcp_timeout', asymmetric: true, reverseDirection: { works: true }, downForMs: 600_000 }, ...over,
})

beforeEach(() => {
  db.bugs = []; db.events = [ev()]; db.settings = new Map()
  client.list.mockReset(); client.create.mockReset()
  client.list.mockResolvedValue({ ok: true, overview: { configured: true, paused: false, last_24h: 0, max_per_day: 3, open: 0, max_open: 2, usd_last_24h: 0, max_usd_per_day: 20, usage_last_24h: {}, requests: [] } })
  client.create.mockResolvedValue({ ok: true, outcome: 'accepted', request: { task_id: 't1', branch: 'fix/x', state: 'queued' } })
  vi.stubEnv('ORION_SELF_IMPROVEMENT', 'on')
  vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('integration failures → Bug → dispatcher request', () => {
  it('a failing check becomes one high-severity Bug whose evidence is the diagnosis', async () => {
    await runSelfDiagnosis(NOW)
    expect(db.bugs).toHaveLength(1)
    expect(db.bugs[0]).toMatchObject({ severity: 'high', status: 'open', source: 'self-diagnosis', area: 'gateway_inbound', reportedBy: 'orion' })
    expect(db.bugs[0].evidence[0].excerpt).toContain('"failureClass":"tcp_timeout"')
    expect(db.bugs[0].evidence[0].excerpt).toContain('propose a fix; change nothing in the running system')
    await runSelfDiagnosis(new Date(NOW.getTime() + 600_000)) // the same outage again: still one Bug, not a second one
    expect(db.bugs).toHaveLength(1)
  })

  it('hands the Bug to the dispatcher request mechanism with the diagnosis, within its own limits', async () => {
    await runSelfDiagnosis(NOW)
    const r = await runSelfImprovement(NOW)
    expect(r.sent).toBe(db.bugs[0].id)
    expect(client.create).toHaveBeenCalledTimes(1)
    const sent = client.create.mock.calls[0][0]
    expect(sent.ref).toBe(db.bugs[0].id)
    expect(sent.evidence).toContain('tcp_timeout')
    expect(sent.evidence).toContain('gw.example.com:8080')
    // The dispatcher's own limit applies: at its open-request cap nothing is sent.
    db.bugs[0].fixRequestRef = null; client.create.mockClear()
    client.list.mockResolvedValue({ ok: true, overview: { configured: true, paused: false, last_24h: 3, max_per_day: 3, open: 0, max_open: 2, usd_last_24h: 0, max_usd_per_day: 20, usage_last_24h: {}, requests: [] } })
    expect((await runSelfImprovement(NOW)).skipped).toBe('limit')
    expect(client.create).not.toHaveBeenCalled()
  })

  it('files nothing for a recovered outage, a stale event, or an ExternalSecret check that only says the gateway is down', async () => {
    db.events = [
      ev({ rawEvent: { recoveredAt: NOW } }),
      ev({ dedupKey: 'old', lastSeen: new Date(NOW.getTime() - 3_600_000) }),
      ev({ source: 'eso_sync', dedupKey: 'eso', rawEvent: { cause: 'gateway_unreachable' } }),
    ]
    await runSelfDiagnosis(NOW)
    expect(db.bugs).toEqual([])
  })

  it('files only an outage that has lasted 10 minutes, names the environment, and files the dispatcher check as low', async () => {
    db.events = [
      ev({ dedupKey: 'short', rawEvent: { downForMs: 120_000, environment: 'prod' } }),
      ev({ source: 'dispatcher_reach', environmentId: null, dedupKey: 'disp', rawEvent: { downForMs: 900_000 } }),
      ev({ dedupKey: 'long-a', rawEvent: { downForMs: 900_000, environment: 'prod' } }),
      ev({ dedupKey: 'long-b', environmentId: 'env2', rawEvent: { downForMs: 900_000, environment: 'staging' } }),
    ]
    await runSelfDiagnosis(NOW)
    expect(db.bugs.map(b => [b.area, b.severity, b.title])).toEqual([
      ['dispatcher_reach', 'low', expect.stringContaining('dispatcher_reach')],
      ['gateway_inbound', 'high', expect.stringContaining('(prod)')],
      ['gateway_inbound', 'high', expect.stringContaining('(staging)')],
    ])
  })

  it('an outage that continues into a later hour adds an occurrence, keeping the Bug fresh', async () => {
    await runSelfDiagnosis(NOW)
    await runSelfDiagnosis(new Date(NOW.getTime() + 3_600_000))
    db.events[0].lastSeen = new Date(NOW.getTime() + 3_600_000 - 60_000)
    await runSelfDiagnosis(new Date(NOW.getTime() + 3_600_000))
    expect(db.bugs).toHaveLength(1)
    expect(db.bugs[0].occurrences).toBeGreaterThan(1)
  })

  it('a dispatcher outage seen in 3 consecutive hours stays one occurrence at low', async () => {
    db.events = [ev({ source: 'dispatcher_reach', environmentId: null, dedupKey: 'disp', rawEvent: { downForMs: 900_000 } })]
    for (const h of [0, 1, 2]) {
      const at = new Date(NOW.getTime() + h * 3_600_000)
      db.events[0].lastSeen = new Date(at.getTime() - 60_000)
      await runSelfDiagnosis(at)
    }
    expect(db.bugs).toHaveLength(1)
    expect(db.bugs[0]).toMatchObject({ area: 'dispatcher_reach', severity: 'low', occurrences: 1 })
  })

  it('a failing ExternalSecret check gets its own Bug, and its health row does not also file a stale-source Bug', async () => {
    db.events = [ev({ source: 'eso_sync', dedupKey: 'eso2', title: 'ExternalSecret or ClusterSecretStore sync failing', rawEvent: { problems: [{ kind: 'ExternalSecret', name: 'x', reason: 'SecretSyncedError' }], downForMs: 900_000 } })]
    await runSelfDiagnosis(NOW)
    expect(db.bugs.map(b => b.area)).toEqual(['eso_sync']) // vault_reach's stale health row (see the mock) adds nothing
  })
})
