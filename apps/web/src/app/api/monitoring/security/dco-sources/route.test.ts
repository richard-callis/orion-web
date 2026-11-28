/** Sources form API: credentials go to Vault only, saving creates the health row, disabling deletes it. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ cfg: new Map<string, string>(), vault: null as Record<string, string> | null, vaultWrites: [] as any[], health: [] as any[], fail: false }))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    securityConfig: {
      findFirst: vi.fn(async ({ where }: any) => (h.cfg.has(where.key) ? { id: where.key, value: h.cfg.get(where.key) } : null)),
      update: vi.fn(async ({ where, data }: any) => { h.cfg.set(where.id, data.value) }),
      create: vi.fn(async ({ data }: any) => { h.cfg.set(data.key, data.value) }),
    },
    sourceHealth: {
      upsert: vi.fn(async ({ create, update }: any) => { h.health = [{ ...create, ...update }] }),
      deleteMany: vi.fn(async () => { h.health = [] }),
    },
  },
}))
vi.mock('@/lib/vault', () => ({
  readVaultSecret: vi.fn(async () => h.vault),
  updateVaultSecret: vi.fn(async (path: string, set: Record<string, string>) => {
    if (h.fail) throw new Error('vault down')
    h.vaultWrites.push({ path, set }); h.vault = { ...h.vault, ...set }
  }),
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
const unifi = { enabled: true, host: '10.0.0.1', site: 'default', verifyTls: false, username: 'viewer', password: 's3cret-pw' }

beforeEach(() => { h.cfg = new Map(); h.vault = null; h.vaultWrites = []; h.health = []; h.fail = false })

describe('PUT /dco-sources', () => {
  it('writes credentials to Vault, keeps them out of the DB, and creates the health row with lastSeenAt = now', async () => {
    const res = await put({ unifi })
    expect(res.status).toBe(200)
    expect(h.vaultWrites).toEqual([{ path: 'secret/orion/dco/unifi', set: { username: 'viewer', password: 's3cret-pw' } }])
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

  it('a Vault failure is a 502 and does not enable the source', async () => {
    h.fail = true
    expect((await put({ unifi })).status).toBe(502)
    expect(h.health).toEqual([])
    expect(h.cfg.has('dco.unifi')).toBe(false)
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
})
