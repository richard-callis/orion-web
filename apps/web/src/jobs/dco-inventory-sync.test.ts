import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  cfg: new Map<string, string>(), vault: null as Record<string, string> | null, vaultFails: false, writes: [] as string[],
  fetch: vi.fn(), sync: vi.fn(async () => {})
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    securityConfig: {
      findFirst: vi.fn(async ({ where }: any) => (h.cfg.has(where.key) ? { id: where.key, value: h.cfg.get(where.key) } : null)),
      updateMany: vi.fn(async ({ where, data }: any) => { if (!h.cfg.has(where.key)) return { count: 0 }; h.writes.push(`config:${where.key}`); h.cfg.set(where.key, data.value); return { count: 1 } }),
      create: vi.fn(async ({ data }: any) => { h.writes.push(`config:${data.key}`); h.cfg.set(data.key, data.value) }),
    },
    sourceHealth: { updateMany: vi.fn(async () => { h.writes.push('health') }) },
  },
}))
vi.mock('@/lib/vault', () => ({ readVaultSecret: vi.fn(async () => { if (h.vaultFails) throw new Error('sealed'); return h.vault }) }))
vi.mock('@/lib/security/dco-unifi', async (orig) => ({ ...(await orig<any>()), fetchUnifi: h.fetch }))
vi.mock('@/lib/security/dco-inventory', () => ({ syncUnifi: h.sync }))

import { runUnifiSync } from './dco-inventory-sync'
import { UnifiBackoffError } from '@/lib/security/dco-unifi'

const on = { enabled: true, host: '10.0.0.1', site: 'default', verifyTls: false }

beforeEach(() => {
  h.cfg = new Map(); h.vault = { username: 'viewer', password: 'pw' }; h.vaultFails = false; h.writes = []; h.fetch.mockReset(); h.sync.mockClear()
})

describe('runUnifiSync', () => {
  it('not configured: no UniFi call, no writes, so no health row', async () => {
    expect(await runUnifiSync()).toBe('skipped')
    h.cfg.set('dco.unifi', JSON.stringify({ ...on, enabled: false }))
    expect(await runUnifiSync()).toBe('skipped')
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('enabled but no credentials in Vault: skipped without a call', async () => {
    h.cfg.set('dco.unifi', JSON.stringify(on)); h.vault = null
    expect(await runUnifiSync()).toBe('skipped')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each([429, 403, 401])('a %i login persists a back-off, and the next runs do not call UniFi', async status => {
    h.cfg.set('dco.unifi', JSON.stringify(on))
    h.fetch.mockRejectedValue(new UnifiBackoffError(status))
    expect(await runUnifiSync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.unifi.status')!)).toMatchObject({ lastOkAt: null, lastError: expect.stringContaining(String(status)) })
    const bo = JSON.parse(h.cfg.get('dco.unifi.backoff')!)
    expect(bo.failures).toBe(1)
    expect(Date.parse(bo.until) - Date.now()).toBeGreaterThan(14 * 60_000)
    expect(await runUnifiSync()).toBe('backoff')
    expect(await runUnifiSync()).toBe('backoff')
    expect(h.fetch).toHaveBeenCalledTimes(1)
    expect(h.writes).not.toContain('health')
  })

  it('consecutive rate limits double the wait', async () => {
    h.cfg.set('dco.unifi', JSON.stringify(on))
    h.cfg.set('dco.unifi.backoff', JSON.stringify({ until: new Date(Date.now() - 1000).toISOString(), failures: 1 }))
    h.fetch.mockRejectedValue(new UnifiBackoffError(429))
    await runUnifiSync()
    const bo = JSON.parse(h.cfg.get('dco.unifi.backoff')!)
    expect(bo.failures).toBe(2)
    expect(Date.parse(bo.until) - Date.now()).toBeGreaterThan(29 * 60_000)
  })

  it('success syncs, bumps the existing health row and clears an expired back-off', async () => {
    h.cfg.set('dco.unifi', JSON.stringify(on))
    h.cfg.set('dco.unifi.backoff', JSON.stringify({ until: new Date(Date.now() - 1000).toISOString(), failures: 2 }))
    h.fetch.mockResolvedValue({ clients: [], users: [], devices: [], networks: [] })
    expect(await runUnifiSync()).toBe('ok')
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(h.writes).toContain('health')
    expect(JSON.parse(h.cfg.get('dco.unifi.backoff')!).failures).toBe(0)
  })

  it('Vault unavailable is an error (not skipped), is recorded, and makes no UniFi call', async () => {
    h.cfg.set('dco.unifi', JSON.stringify(on)); h.vaultFails = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await runUnifiSync()).toBe('error')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Vault read failed'))
    warn.mockRestore()
    expect(JSON.parse(h.cfg.get('dco.unifi.status')!).lastError).toContain('Vault read failed')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('a non-back-off failure (e.g. TLS) is recorded in the status, and success clears it', async () => {
    h.cfg.set('dco.unifi', JSON.stringify(on))
    h.fetch.mockRejectedValueOnce(new Error('self-signed certificate'))
    expect(await runUnifiSync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.unifi.status')!)).toMatchObject({ lastError: 'self-signed certificate' })
    expect(h.cfg.has('dco.unifi.backoff')).toBe(false)
    h.fetch.mockResolvedValue({ clients: [], users: [], devices: [], networks: [] })
    expect(await runUnifiSync()).toBe('ok')
    const st = JSON.parse(h.cfg.get('dco.unifi.status')!)
    expect(st.lastError).toBeNull()
    expect(st.lastOkAt).toBeTruthy()
  })

  it('passes the configured CA to the UniFi client', async () => {
    h.cfg.set('dco.unifi', JSON.stringify({ ...on, verifyTls: true, caPem: '-----BEGIN CERTIFICATE-----' }))
    h.fetch.mockResolvedValue({ clients: [], users: [], devices: [], networks: [] })
    await runUnifiSync()
    expect(h.fetch).toHaveBeenCalledWith(expect.objectContaining({ verifyTls: true, caPem: '-----BEGIN CERTIFICATE-----' }))
  })
})
