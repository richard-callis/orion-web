import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

type Row = Record<string, any>
const h = vi.hoisted(() => ({ db: null as any, env: [] as any[], health: new Map<string, any>(), fetch: null as any, disp: null as any }))

/** A map-backed stand-in for SourceHealth / EnvironmentSourceHealth (unique per source, or per environment + source). */
const healthModel = (prefix: string) => {
  const k = (w: Row) => (w.environmentId_source ? `${prefix}:${w.environmentId_source.environmentId}:${w.environmentId_source.source}` : `${prefix}:${w.source}`)
  return {
    findUnique: async ({ where }: Row) => h.health.get(k(where)) ?? null,
    upsert: async ({ where, update, create }: Row) => { const r = h.health.get(k(where)); h.health.set(k(where), r ? Object.assign(r, update) : { ...create }) },
    deleteMany: async ({ where }: Row) => { for (const key of [...h.health.keys()]) if (key.startsWith(prefix) && key.endsWith(`:${where.source}`) && (!where.environmentId || key.includes(`:${where.environmentId}:`))) h.health.delete(key) },
    findMany: async ({ where }: Row) => [...h.health.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, r]) => ({ ...r, environmentId: key.split(':')[1], source: key.split(':')[2] }))
      .filter(r => where.source.in.includes(r.source) && !where.environmentId.notIn.includes(r.environmentId)),
  }
}
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/dispatcher-requests', () => ({ dispatcherConfig: () => h.disp }))

import { runIntegrationHealth } from './dco-integration-health'

const T0 = new Date('2026-11-29T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const GW = 'http://gw.example.com:8080'
const netErr = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect failed to http://gw.example.com:8080 with token tok-secret'), { code }) })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const list = (items: unknown[]) => ({ result: JSON.stringify({ items }) })
const es = (name: string, ready: 'True' | 'False', minAgo: number) => ({ metadata: { namespace: 'apps', name }, status: { conditions: [{ type: 'Ready', status: ready, reason: ready === 'True' ? 'SecretSynced' : 'SecretSyncedError', message: 'could not read secret/data/private/path', lastTransitionTime: at(-minAgo).toISOString() }] } })

const events = () => h.db.t.securityEvent as Row[]
const gwEvents = () => events().filter(e => e.source === 'gateway_inbound')
const env = () => h.env[0]
/** Every request goes through here; `gw` / `tools` / `other` decide the answers for one test. */
const net = { gw: (): Response | Error => json({ ok: true }), tools: (_r: string): Response | Error => json(list([])), other: (): Response | Error => json({}) }
async function tick(min: number, heartbeat: 'fresh' | 'stale' = 'fresh') {
  env().lastSeen = heartbeat === 'fresh' ? new Date(at(min).getTime() - 30_000) : at(-60)
  await runIntegrationHealth(at(min))
}

beforeEach(() => {
  h.db = fakeDb(); h.health = new Map(); h.disp = null
  h.env = [{ id: 'env1', name: 'prod', type: 'cluster', status: 'connected', gatewayUrl: GW, gatewayToken: 'tok-secret', lastSeen: null }]
  h.db.prisma.environment = {
    findMany: async ({ where }: Row) => h.env.filter(e => where.status.in.includes(e.status) && e.gatewayUrl && e.gatewayToken),
    update: async ({ where, data }: Row) => Object.assign(h.env.find(e => e.id === where.id), data),
  }
  h.db.prisma.sourceHealth = healthModel('g'); h.db.prisma.environmentSourceHealth = healthModel('e')
  net.gw = () => json([]); net.tools = () => json(list([])); net.other = () => json({})
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: Row) => {
    const u = String(url)
    const r = u.startsWith(GW) ? (init?.method === 'POST' ? net.tools(JSON.parse(init.body ?? '{}').arguments?.resource) : net.gw()) : net.other()
    if (r instanceof Error) throw r
    return r
  }))
  vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('gateway reachability', () => {
  it('heartbeat fresh but ORION → gateway failing is raised as the asymmetric case, then recovers', async () => {
    await tick(0)
    net.gw = () => netErr('UND_ERR_CONNECT_TIMEOUT')
    await tick(1)
    expect(gwEvents()).toEqual([]) // one failed run is within the grace
    expect(env().status).toBe('connected')
    await tick(2)
    expect(gwEvents()).toHaveLength(1)
    expect(gwEvents()[0]).toMatchObject({ type: 'dco.integration.down', source: 'gateway_inbound', severity: 70, environmentId: 'env1', title: 'Gateway unreachable from ORION while its heartbeats still arrive' })
    expect(gwEvents()[0].rawEvent).toMatchObject({
      targetKind: 'gateway', target: 'gw.example.com:8080', failureClass: 'tcp_timeout', errorCode: 'UND_ERR_CONNECT_TIMEOUT', asymmetric: true,
      reverseDirection: { works: true, ageMs: 30_000 }, downForMs: 120_000, lastSuccessAt: at(0),
    })
    expect(env().status).toBe('error') // "connected" no longer hides it
    await tick(3)
    expect(gwEvents()).toHaveLength(1) // one event per outage, refreshed
    expect(gwEvents()[0].rawEvent.downForMs).toBe(180_000)

    net.gw = () => json([])
    await tick(4)
    expect(gwEvents()).toHaveLength(1)
    expect(gwEvents()[0].title).toBe('Gateway reachable from ORION again')
    expect(gwEvents()[0].rawEvent.recoveredAt).toEqual(at(4))
    expect(env().status).toBe('connected')
  })

  it('without a fresh heartbeat it is a plain outage', async () => {
    await tick(0, 'stale')
    net.gw = () => netErr('ECONNREFUSED')
    await tick(1, 'stale'); await tick(2, 'stale')
    expect(gwEvents()[0]).toMatchObject({ title: 'Gateway unreachable from ORION' })
    expect(gwEvents()[0].rawEvent).toMatchObject({ failureClass: 'tcp_refused', asymmetric: false, reverseDirection: { works: false } })
  })

  it('a second outage after recovery is a new event', async () => {
    await tick(0)
    net.gw = () => netErr('ENOTFOUND')
    await tick(1); await tick(2)
    net.gw = () => json({}); await tick(3)
    net.gw = () => netErr('ENOTFOUND'); await tick(4); await tick(5)
    expect(gwEvents().map(e => e.title)).toEqual(['Gateway reachable from ORION again', 'Gateway unreachable from ORION while its heartbeats still arrive'])
  })

  it('keeps no URL, token or error text in titles, diagnosis or logs', async () => {
    await tick(0)
    net.gw = () => netErr('ECONNREFUSED')
    await tick(1); await tick(2)
    const out = JSON.stringify(gwEvents()) + JSON.stringify((console.warn as any).mock.calls) + JSON.stringify((console.error as any).mock.calls)
    expect(out).not.toMatch(/tok-secret|http:\/\/gw|connect failed/)
  })

  it('a rejected gateway token is an auth failure (the probe is an authenticated route)', async () => {
    await tick(0)
    net.gw = () => json({ error: 'Unauthorized' }, 401)
    await tick(1); await tick(2)
    expect(gwEvents()[0].rawEvent).toMatchObject({ failureClass: 'auth', httpStatus: 401 })
    const call = (fetch as any).mock.calls.find((c: any[]) => String(c[0]) === `${GW}/tools`)
    expect(call[1].headers.Authorization).toBe('Bearer tok-secret')
  })

  it('a check that has never succeeded reports no last success, and its grace starts at the first failure', async () => {
    net.gw = () => netErr('ETIMEDOUT')
    await tick(0); await tick(1)
    expect(gwEvents()).toEqual([])
    await tick(2)
    expect(gwEvents()).toHaveLength(1)
    expect(gwEvents()[0].rawEvent).toMatchObject({ lastSuccessAt: null, downForMs: 120_000 })
    expect(h.health.get('e:env1:gateway_inbound').lastSeenAt).toBeNull()
    net.gw = () => json([])
    await tick(3)
    expect(gwEvents()[0].title).toBe('Gateway reachable from ORION again')
  })

  it('a heartbeat time far ahead of ORION (the gateway clock) is not a fresh heartbeat', async () => {
    await tick(0)
    net.gw = () => netErr('ETIMEDOUT')
    env().lastSeen = at(1 + 30)
    await runIntegrationHealth(at(1)); env().lastSeen = at(2 + 30); await runIntegrationHealth(at(2))
    expect(gwEvents()[0]).toMatchObject({ title: 'Gateway unreachable from ORION' })
    expect(gwEvents()[0].rawEvent.reverseDirection.works).toBe(false)
  })

  it('an environment that is no longer connected loses its open outage and health rows', async () => {
    await tick(0)
    net.gw = () => netErr('ETIMEDOUT')
    await tick(1); await tick(2)
    env().status = 'disconnected'
    await tick(3)
    expect(gwEvents()[0].title).toBe('Gateway check stopped: environment no longer connected')
    expect(h.health.has('e:env1:gateway_inbound')).toBe(false)
    expect(h.health.has('e:env1:eso_sync')).toBe(false)
  })

  it('does not probe a disconnected environment', async () => {
    env().status = 'disconnected'
    await tick(0)
    expect((fetch as any).mock.calls.filter((c: any[]) => String(c[0]).startsWith(GW))).toEqual([])
  })
})

describe('ExternalSecret / ClusterSecretStore sync health', () => {
  const tools = (items: Record<string, unknown[]>) => (net.tools = (r: string) => json(list(items[r.split('.')[0]] ?? [])))

  it('a not-Ready ExternalSecret counts only after the grace; a Ready one never', async () => {
    tools({ externalsecrets: [es('young', 'False', 5), es('fine', 'True', 120)] })
    await tick(0); await tick(1); await tick(2)
    expect(events()).toEqual([])
    tools({ externalsecrets: [es('stuck', 'False', 15), es('fine', 'True', 120)] })
    await tick(3)
    expect(events()).toHaveLength(0) // the check's own 90 s grace still applies after the last healthy run
    await tick(4)
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ source: 'eso_sync', severity: 60, title: 'ExternalSecret or ClusterSecretStore sync failing' })
    expect(events()[0].rawEvent.problems).toEqual([expect.objectContaining({ kind: 'ExternalSecret', namespace: 'apps', name: 'stuck', reason: 'SecretSyncedError' })])
    expect(JSON.stringify(events())).not.toContain('private/path') // the condition message is never kept
  })

  it('a ClusterSecretStore that is not Ready is reported, and recovery retitles the event', async () => {
    const store = { metadata: { name: 'vault' }, status: { conditions: [{ type: 'Ready', status: 'False', reason: 'InvalidProviderConfig', lastTransitionTime: at(-30).toISOString() }] } }
    tools({ clustersecretstores: [store] })
    await tick(0); await tick(1); await tick(2)
    expect(events()[0].rawEvent.problems).toEqual([expect.objectContaining({ kind: 'ClusterSecretStore', name: 'vault', reason: 'InvalidProviderConfig' })])
    tools({})
    await tick(3)
    expect(events()[0]).toMatchObject({ title: 'ExternalSecret sync recovered' })
  })

  it('a gateway that cannot be reached is reported as the cause, not as silence', async () => {
    await tick(0)
    net.gw = () => netErr('ETIMEDOUT')
    await tick(1); await tick(2)
    expect(events().map(e => [e.source, e.title])).toEqual(expect.arrayContaining([['eso_sync', 'ExternalSecret sync health unknown: gateway unreachable']]))
    expect(events().find(e => e.source === 'eso_sync')).toMatchObject({ severity: 50, rawEvent: { cause: 'gateway_unreachable', failureClass: 'tcp_timeout' } })
  })

  it('an ExternalSecret read that fails is reported as unknown, with the class and no message text', async () => {
    await tick(0)
    net.tools = () => json({ error: 'forbidden: cannot list externalsecrets at https://10.0.0.1:6443' }, 500)
    await tick(1); await tick(2)
    const e = events().find(x => x.source === 'eso_sync')
    expect(e).toMatchObject({ severity: 50, title: 'ExternalSecret sync health unknown: read failed', rawEvent: { cause: 'read_failed' } })
    expect(JSON.stringify(events()) + JSON.stringify((console.warn as any).mock.calls)).not.toMatch(/10\.0\.0\.1|forbidden/)
    net.tools = () => json(list([]))
    await tick(3)
    expect(events().find(x => x.source === 'eso_sync')!.title).toBe('ExternalSecret sync health readable again')
  })

  it('kubectl output cut at the size cap (unparseable JSON) is reported, not swallowed', async () => {
    await tick(0)
    net.tools = () => json({ result: '{"items":[{"metadata":{"name":"a"' })
    await tick(1); await tick(2)
    expect(events().find(x => x.source === 'eso_sync')).toMatchObject({ title: 'ExternalSecret sync health unknown: read failed', rawEvent: { cause: 'read_failed', errorCode: 'SyntaxError' } })
    expect((console.error as any).mock.calls).toEqual([])
  })

  it('a ClusterSecretStore read that fails is not counted as healthy', async () => {
    await tick(0)
    net.tools = (r: string) => (r.startsWith('clustersecretstores') ? json({ error: 'boom' }, 500) : json(list([])))
    await tick(1); await tick(2)
    expect(events().find(x => x.source === 'eso_sync')).toMatchObject({ title: 'ExternalSecret sync health unknown: read failed' })
  })

  it('a real sync failure that follows an "unknown" period is filed at its own severity', async () => {
    await tick(0)
    net.gw = () => netErr('ETIMEDOUT')
    await tick(1); await tick(2)
    net.gw = () => json([])
    tools({ externalsecrets: [es('stuck', 'False', 30)] })
    await tick(3); await tick(4); await tick(5)
    const eso = events().filter(x => x.source === 'eso_sync')
    expect(eso.map(x => [x.severity, x.title])).toEqual([[50, 'ExternalSecret sync health readable again'], [60, 'ExternalSecret or ClusterSecretStore sync failing']])
  })

  it('a cluster without ExternalSecrets that recovers from a gateway outage does not leave the unknown event open', async () => {
    await tick(0)
    net.gw = () => netErr('ETIMEDOUT')
    await tick(1); await tick(2)
    expect(events().find(x => x.source === 'eso_sync')).toBeDefined()
    net.gw = () => json([])
    net.tools = () => json({ error: "the server doesn't have a resource type \"externalsecrets\"" }, 500)
    await tick(3)
    expect(h.health.has('e:env1:eso_sync')).toBe(false)
    expect(events().find(x => x.source === 'eso_sync')!.title).toBe('ExternalSecret check stopped: ExternalSecrets not installed')
  })

  it("kubectl's 'no matches for kind' also means ExternalSecrets are not installed", async () => {
    net.tools = () => json({ error: 'error: no matches for kind "ExternalSecret" in version "external-secrets.io/v1beta1"' }, 500)
    await tick(0)
    expect(h.health.has('e:env1:eso_sync')).toBe(false)
    expect(events().find(x => x.source === 'eso_sync')).toBeUndefined()
  })

  it('a cluster without ExternalSecrets has no health row', async () => {
    net.tools = () => json({ error: "the server doesn't have a resource type \"externalsecrets\"" }, 500)
    await tick(0)
    expect(h.health.has('e:env1:eso_sync')).toBe(false)
    expect(h.health.has('e:env1:gateway_inbound')).toBe(true)
  })
})

describe('other outbound dependencies', () => {
  it('the Git server is probed only when GITEA_URL is set; removing it retitles an open outage and drops the row', async () => {
    vi.stubEnv('GITEA_URL', 'https://git.example.com/')
    await tick(0)
    net.other = () => netErr('ENOTFOUND')
    await tick(1); await tick(2)
    expect(events().find(x => x.source === 'gitea_reach')).toMatchObject({ severity: 50, title: 'Git server unreachable from ORION', rawEvent: { target: 'git.example.com', failureClass: 'dns' } })
    expect((fetch as any).mock.calls.some((c: any[]) => String(c[0]) === 'https://git.example.com/api/v1/version')).toBe(true)
    vi.stubEnv('GITEA_URL', '')
    await tick(3)
    expect(events().find(x => x.source === 'gitea_reach')!.title).toBe('Git server check stopped: no longer configured')
    expect(h.health.has('g:gitea_reach')).toBe(false)
  })


  it('Vault is probed read-only and an outage raises one event', async () => {
    await tick(0)
    net.other = () => netErr('ECONNREFUSED')
    await tick(1); await tick(2)
    const e = events().filter(x => x.source === 'vault_reach')
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ severity: 80, title: 'Vault unreachable from ORION', environmentId: null, rawEvent: { targetKind: 'vault', failureClass: 'tcp_refused' } })
    const call = (fetch as any).mock.calls.find((c: any[]) => String(c[0]).includes('/v1/sys/health'))
    expect(call[1].method ?? 'GET').toBe('GET')
  })

  it('the dispatcher is probed with its token only when configured; the token never reaches an event', async () => {
    await tick(0)
    expect(h.health.has('g:dispatcher_reach')).toBe(false)
    h.disp = { url: 'https://dispatcher.example.com', token: 'disp-secret', repo: 'o/r' }
    await tick(1)
    net.other = () => json({ error: 'nope' }, 401)
    await tick(2); await tick(3)
    const e = events().find(x => x.source === 'dispatcher_reach')!
    expect(e).toMatchObject({ title: 'Dispatcher unreachable from ORION', severity: 40, rawEvent: { failureClass: 'auth', httpStatus: 401, target: 'dispatcher.example.com' } })
    expect(JSON.stringify(events())).not.toContain('disp-secret')
    expect((fetch as any).mock.calls.some((c: any[]) => c[1]?.headers?.Authorization === 'Bearer disp-secret')).toBe(true)
    h.disp = null
    await tick(4)
    expect(h.health.has('g:dispatcher_reach')).toBe(false)
  })
})
