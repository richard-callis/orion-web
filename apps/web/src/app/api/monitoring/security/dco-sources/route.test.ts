/** Sources form API: credentials go to Vault only, saving creates the health row, disabling deletes it. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ cfg: new Map<string, string>(), vault: null as Record<string, string> | null, vaultWrites: [] as any[], health: [] as any[], backupDeletes: [] as any[], fail: false, readFails: false, envHealth: [] as any[], envs: [{ id: 'e1', name: 'prod', type: 'cluster' }, { id: 'e2', name: 'lab', type: 'cluster' }, { id: 'e3', name: 'local', type: 'localhost' }] }))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    securityConfig: {
      findFirst: vi.fn(async ({ where }: any) => (h.cfg.has(where.key) ? { id: where.key, value: h.cfg.get(where.key) } : null)),
      updateMany: vi.fn(async ({ where, data }: any) => { if (!h.cfg.has(where.key)) return { count: 0 }; h.cfg.set(where.key, data.value); return { count: 1 } }),
      create: vi.fn(async ({ data }: any) => { h.cfg.set(data.key, data.value) }),
    },
    environment: {
      findMany: vi.fn(async ({ where }: any) => h.envs.filter(e => (!where?.id || where.id.in.includes(e.id)) && where.type.in.includes(e.type)).map(({ id, name }) => ({ id, name }))),
    },
    environmentSourceHealth: {
      upsert: vi.fn(async ({ where, create }: any) => { const k = where.environmentId_source; if (!h.envHealth.some(r => r.environmentId === k.environmentId)) h.envHealth.push({ ...create }) }),
      deleteMany: vi.fn(async ({ where }: any) => { h.envHealth = h.envHealth.filter(r => where.environmentId.notIn.includes(r.environmentId)) }),
    },
    backupJob: { deleteMany: vi.fn(async ({ where }: any) => { h.backupDeletes.push(where) }) },
    sourceHealth: {
      upsert: vi.fn(async ({ create, update }: any) => { h.health = h.health.length ? [{ ...h.health[0], ...update }] : [{ ...create }] }),
      deleteMany: vi.fn(async () => { h.health = [] }),
    },
  },
}))
vi.mock('@/lib/vault', () => ({
  readVaultSecret: vi.fn(async () => { if (h.readFails) throw new Error('sealed'); return h.vault }),
  updateVaultSecret: vi.fn(async (path: string, set: Record<string, string>) => {
    if (h.fail) throw new Error('vault down')
    h.vaultWrites.push({ path, set }); h.vault = { ...h.vault, ...set }
  }),
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
const unifi = { enabled: true, host: '10.0.0.1', site: 'default', verifyTls: false, username: 'viewer', password: 's3cret-pw' }

beforeEach(() => { h.cfg = new Map(); h.vault = null; h.vaultWrites = []; h.health = []; h.fail = false; h.readFails = false; h.envHealth = []; h.backupDeletes = [] })

describe('PUT /dco-sources', () => {
  it('writes credentials to Vault, keeps them out of the DB, and creates the health row with lastSeenAt = now', async () => {
    const res = await put({ unifi })
    expect(res.status).toBe(200)
    expect(h.vaultWrites).toEqual([{ path: 'secret/data/orion/dco/unifi', set: { username: 'viewer', password: 's3cret-pw' } }])
    expect([...h.cfg.values()].join('')).not.toContain('s3cret-pw')
    expect(h.health).toHaveLength(1)
    expect(h.health[0]).toMatchObject({ source: 'unifi', staleAfterMs: 300_000 })
    expect(Date.now() - h.health[0].lastSeenAt.getTime()).toBeLessThan(5000)
  })

  it('disabling deletes the health row', async () => {
    await put({ unifi })
    await put({ unifi: { enabled: false } })
    expect(h.health).toEqual([])
  })

  it('refuses to enable without credentials or with a bad host, and writes no health row', async () => {
    expect((await put({ unifi: { enabled: true, host: '10.0.0.1' } })).status).toBe(400)
    expect((await put({ unifi: { ...unifi, host: 'x/../y' } })).status).toBe(400)
    expect((await put({ unifi: { host: '10.0.0.1', username: 'only-user' } })).status).toBe(400)
    expect(h.health).toEqual([])
  })

  it('a blank username or password is a 400 and writes nothing to Vault', async () => {
    for (const creds of [{ username: 'viewer', password: '' }, { username: '  ', password: 'pw' }, { username: '', password: '' }]) expect((await put({ unifi: { ...unifi, ...creds } })).status).toBe(400)
    expect(h.vaultWrites).toEqual([])
    expect(h.health).toEqual([])
  })

  it('a Vault failure is a 502 and does not enable the source', async () => {
    h.fail = true
    expect((await put({ unifi })).status).toBe(502)
    expect(h.health).toEqual([])
    expect(h.cfg.has('dco.unifi')).toBe(false)
  })

  it('Vault unreadable on enable is a 502, not a "needs credentials" 400', async () => {
    h.readFails = true
    expect((await put({ unifi: { enabled: true, host: '10.0.0.1' } })).status).toBe(502)
    expect(h.health).toEqual([])
  })

  it('re-saving an enabled source does not refresh its lastSeenAt', async () => {
    await put({ unifi })
    const first = h.health[0].lastSeenAt
    h.health[0].lastSeenAt = new Date(first.getTime() - 3_600_000)
    await put({ unifi: { enabled: true } })
    expect(h.health[0].lastSeenAt.getTime()).toBe(first.getTime() - 3_600_000)
  })

  it('a corrected host or site resets the back-off; an unrelated save does not', async () => {
    await put({ unifi })
    const bo = JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString(), failures: 3 })
    h.cfg.set('dco.unifi.backoff', bo)
    await put({ unifi: { verifyTls: true } })
    expect(h.cfg.get('dco.unifi.backoff')).toBe(bo)
    await put({ unifi: { host: '10.0.0.2' } })
    expect(JSON.parse(h.cfg.get('dco.unifi.backoff')!).failures).toBe(0)
    h.cfg.set('dco.unifi.backoff', bo)
    await put({ unifi: { site: 'other' } })
    expect(JSON.parse(h.cfg.get('dco.unifi.backoff')!).failures).toBe(0)
  })

  it('rejects malformed bodies and changes nothing', async () => {
    const vlan = { name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }
    for (const body of [
      { vlans: 'x' }, { vlans: [{ ...vlan, name: 5 }] }, { vlans: [{ ...vlan, allow: ['nope'] }] }, { vlans: [{ ...vlan, allow: 'x' }] },
      { vlans: [vlan], unifi: { enabled: 'false' } }, { vlans: [vlan], unifi: { host: '10.0.0.1:99999' } }, { vlans: [vlan], unifi: { verifyTls: 'no' } },
      { vlans: [vlan], unifi: { username: 5, password: 'x' } }, { vips: ['999.1.1.1'] }, { vips: 'x' }, { unifi: { caPem: 'not a cert' } },
    ]) expect((await put(body)).status).toBe(400)
    expect(h.cfg.size).toBe(0)
    expect(h.vaultWrites).toEqual([])
    expect(h.health).toEqual([])
  })

  it('a request rejected after VLAN validation leaves the VLANs unsaved', async () => {
    const res = await put({ vlans: [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }], unifi: { enabled: true, host: '10.0.0.1' } })
    expect(res.status).toBe(400)
    expect(h.cfg.has('dco.vlans')).toBe(false)
  })

  it('stores VIPs and a CA, and GET returns them with the back-off and status', async () => {
    const caPem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'
    expect((await put({ vips: ['10.0.0.50'], unifi: { ...unifi, caPem, verifyTls: true } })).status).toBe(200)
    h.cfg.set('dco.unifi.backoff', JSON.stringify({ until: 'x', failures: 2 }))
    h.cfg.set('dco.unifi.status', JSON.stringify({ lastOkAt: null, lastError: 'UniFi answered 403', lastErrorAt: 'y' }))
    const body = await (await GET()).json()
    expect(body.vips).toEqual(['10.0.0.50'])
    expect(body.unifi.caPem).toBe(caPem)
    expect(body.backoff.failures).toBe(2)
    expect(body.status.lastError).toBe('UniFi answered 403')
  })

  it('validates and stores VLANs', async () => {
    expect((await put({ vlans: [{ name: 'iot', cidr: '10.0.20.0/33', trust: 'iot' }] })).status).toBe(400)
    expect((await put({ vlans: [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'weird' }] })).status).toBe(400)
    const res = await put({ vlans: [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }] })
    expect((await res.json()).vlans).toEqual([{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot', allow: [] }])
  })
})

describe('GET /dco-sources', () => {
  it('never returns the username or password, only whether they exist', async () => {
    await put({ unifi })
    const text = JSON.stringify(await (await GET()).json())
    expect(text).not.toContain('s3cret-pw')
    expect(text).not.toContain('viewer')
    expect(JSON.parse(text).unifi).toMatchObject({ enabled: true, host: '10.0.0.1', hasCredentials: true })
  })

  it('Vault unavailable: hasCredentials is null with vaultError, not false', async () => {
    h.readFails = true
    const { unifi: u } = await (await GET()).json()
    expect(u.hasCredentials).toBeNull()
    expect(u.vaultError).toBe(true)
  })
})

describe('k8s inventory toggle', () => {
  it('not configured by default: no environment enabled, no status, GET lists the cluster environments', async () => {
    const body = await (await GET()).json()
    expect(body.k8s).toMatchObject({ environmentIds: [], environments: [{ id: 'e1', name: 'prod' }, { id: 'e2', name: 'lab' }], status: { e1: null, e2: null }, backoff: { e1: null, e2: null } })
    expect(body.unifi).toMatchObject({ enabled: false, hasCredentials: false })
    expect(h.envHealth).toEqual([])
  })

  it('enabling an environment creates its k8s_inventory health row (lastSeenAt = now) and resets its back-off; disabling deletes it', async () => {
    h.cfg.set('dco.k8s.backoff.e1', JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString(), failures: 4 }))
    const res = await put({ k8s: { environmentIds: ['e1'] } })
    expect(res.status).toBe(200)
    expect((await res.json()).k8s.environmentIds).toEqual(['e1'])
    expect(h.envHealth).toHaveLength(1)
    expect(h.envHealth[0]).toMatchObject({ environmentId: 'e1', source: 'k8s_inventory', staleAfterMs: 180_000 })
    expect(Date.now() - h.envHealth[0].lastSeenAt.getTime()).toBeLessThan(5000)
    expect(JSON.parse(h.cfg.get('dco.k8s.backoff.e1')!).failures).toBe(0)
    await put({ k8s: { environmentIds: [] } })
    expect(h.backupDeletes.at(-1)).toEqual({ environmentId: { notIn: [] } }) // backup rows of disabled environments go with them
    expect(h.envHealth).toEqual([])
    expect(JSON.parse(h.cfg.get('dco.k8s')!)).toEqual({ environmentIds: [] })
  })

  it('rejects a malformed list and changes nothing', async () => {
    for (const k8s of [{ environmentIds: 'e1' }, { environmentIds: [1] }, 'x']) expect((await put({ k8s })).status).toBe(400)
    expect(h.cfg.size).toBe(0)
    expect(h.envHealth).toEqual([])
  })

  it('a stale id (environment deleted) is hidden by GET and dropped by PUT instead of failing every save', async () => {
    h.cfg.set('dco.k8s', JSON.stringify({ environmentIds: ['e1', 'gone'] }))
    expect((await (await GET()).json()).k8s.environmentIds).toEqual(['e1'])
    const res = await put({ k8s: { environmentIds: ['e1', 'gone', 'e3'] } }) // e3 is a localhost environment: not a k8s source
    expect(res.status).toBe(200)
    expect(JSON.parse(h.cfg.get('dco.k8s')!)).toEqual({ environmentIds: ['e1'] })
    expect((await put({ vlans: [{ name: 'iot', cidr: '10.0.20.0/24', trust: 'iot' }] })).status).toBe(200)
  })

  it('a k8s-only save succeeds with Vault down, since it never touches Vault', async () => {
    h.readFails = true; h.fail = true
    expect((await put({ k8s: { environmentIds: ['e1'] } })).status).toBe(200)
    expect(h.vaultWrites).toEqual([])
  })

  it('re-enabling an environment clears its old error status', async () => {
    h.cfg.set('dco.k8s.status.e1', JSON.stringify({ lastOkAt: null, lastError: 'Unknown tool', lastErrorAt: 'y' }))
    await put({ k8s: { environmentIds: ['e1'] } })
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!)).toEqual({ lastOkAt: null, lastError: null, lastErrorAt: null })
  })

  it('re-enabling an environment resets its backup baseline, so old failed backups are history again', async () => {
    h.cfg.set('dco.backup.baselined.e1', 'true')
    await put({ k8s: { environmentIds: ['e1'] } })
    expect(JSON.parse(h.cfg.get('dco.backup.baselined.e1')!)).toBe(false)
  })

  it('shows the last k8s status and back-off per environment', async () => {
    h.cfg.set('dco.k8s.status.e1', JSON.stringify({ lastOkAt: null, lastError: 'Unknown tool: dco_k8s_snapshot', lastErrorAt: 'y' }))
    expect((await (await GET()).json()).k8s.status.e1.lastError).toMatch(/Unknown tool/)
  })
})
