import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  cfg: new Map<string, string>(), vault: null as Record<string, string> | null, vaultFails: false, writes: [] as string[],
  fetch: vi.fn(), sync: vi.fn(async () => {}), k8sSync: vi.fn(async () => {}), backups: vi.fn(async (..._a: unknown[]) => {}), exec: vi.fn(), envs: [] as any[], envWhere: null as any
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    securityConfig: {
      findFirst: vi.fn(async ({ where }: any) => (h.cfg.has(where.key) ? { id: where.key, value: h.cfg.get(where.key) } : null)),
      updateMany: vi.fn(async ({ where, data }: any) => { if (!h.cfg.has(where.key)) return { count: 0 }; h.writes.push(`config:${where.key}`); h.cfg.set(where.key, data.value); return { count: 1 } }),
      create: vi.fn(async ({ data }: any) => { h.writes.push(`config:${data.key}`); h.cfg.set(data.key, data.value) }),
    },
    sourceHealth: { updateMany: vi.fn(async () => { h.writes.push('health') }) },
    environment: { findMany: vi.fn(async ({ where }: any) => { h.envWhere = where; return h.envs }) },
    environmentSourceHealth: { updateMany: vi.fn(async () => { h.writes.push('envhealth') }) },
  },
}))
vi.mock('@/lib/vault', () => ({ readVaultSecret: vi.fn(async () => { if (h.vaultFails) throw new Error('sealed'); return h.vault }) }))
vi.mock('@/lib/security/dco-unifi', async (orig) => ({ ...(await orig<any>()), fetchUnifi: h.fetch }))
vi.mock('@/lib/security/dco-inventory', () => ({ syncUnifi: h.sync }))
vi.mock('@/lib/security/dco-k8s', async orig => ({ ...(await orig<any>()), syncK8s: h.k8sSync }))
vi.mock('@/lib/security/dco-backup', () => ({ syncBackups: h.backups }))
vi.mock('@/lib/agent-runner/gateway-client', () => ({ GatewayClient: class { executeTool = h.exec } }))

import { runK8sInventorySync, runUnifiSync } from './dco-inventory-sync'
import { UnifiBackoffError } from '@/lib/security/dco-unifi'

const on = { enabled: true, host: '10.0.0.1', site: 'default', verifyTls: false }

beforeEach(() => {
  h.cfg = new Map(); h.vault = { username: 'viewer', password: 'pw' }; h.vaultFails = false; h.writes = []; h.fetch.mockReset(); h.sync.mockClear(); h.k8sSync.mockClear(); h.backups.mockReset(); h.backups.mockResolvedValue(undefined); h.exec.mockReset(); h.envs = [{ id: 'e1', status: 'connected', gatewayUrl: 'http://gw', gatewayToken: 't' }]; h.envWhere = null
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

describe('runK8sInventorySync', () => {
  const enable = () => h.cfg.set('dco.k8s', JSON.stringify({ environmentIds: ['e1'] }))
  const snapshot = JSON.stringify({ nodes: [{ name: 'n1', internalIPs: ['10.0.0.11'], ready: 'True' }], pods: [] })

  it('not configured: no gateway call and no writes', async () => {
    expect(await runK8sInventorySync()).toBe('skipped')
    h.cfg.set('dco.k8s', JSON.stringify({ environmentIds: [] }))
    expect(await runK8sInventorySync()).toBe('skipped')
    expect(h.exec).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('syncs an enabled environment, refreshes only its existing health row and records the status', async () => {
    enable(); h.exec.mockResolvedValue(snapshot)
    expect(await runK8sInventorySync()).toBe('ok')
    expect(h.exec).toHaveBeenCalledWith('dco_k8s_snapshot', {})
    expect(h.k8sSync).toHaveBeenCalledWith('e1', expect.objectContaining({ nodes: expect.any(Array) }))
    expect(h.writes).toContain('envhealth')
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!)).toMatchObject({ lastError: null })
  })

  it('hands the snapshot\'s longhorn part to the backup sync; a backup sync failure does not fail the inventory sync', async () => {
    enable(); h.exec.mockResolvedValue(JSON.stringify({ ...JSON.parse(snapshot), longhorn: { ok: true, items: { backups: [], volumes: [], recurringJobs: [] } } }))
    h.backups.mockRejectedValue(new Error('boom'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await runK8sInventorySync()).toBe('ok')
    expect(h.backups).toHaveBeenCalledWith('e1', expect.objectContaining({ ok: true }))
    h.backups.mockClear(); h.exec.mockResolvedValue(snapshot) // an older gateway: no longhorn part
    await runK8sInventorySync()
    expect(h.backups).not.toHaveBeenCalled()
  })

  it.each(["Tool 'dco_k8s_snapshot' is not enabled by ORION tool policy", 'Unknown tool: dco_k8s_snapshot'])('"%s" backs off, doubling, and later runs do not call the gateway', async msg => {
    enable(); h.exec.mockRejectedValue(new Error(msg))
    expect(await runK8sInventorySync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.k8s.backoff.e1')!).failures).toBe(1)
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!).lastError).toContain('backing off')
    expect(await runK8sInventorySync()).toBe('skipped') // the only environment is backing off
    expect(h.exec).toHaveBeenCalledTimes(1)
    h.cfg.set('dco.k8s.backoff.e1', JSON.stringify({ until: new Date(0).toISOString(), failures: 1 }))
    expect(await runK8sInventorySync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.k8s.backoff.e1')!).failures).toBe(2)
    expect(h.writes).not.toContain('envhealth')
  })

  it('a timeout is recorded without a back-off and the health row is not refreshed', async () => {
    enable(); h.exec.mockRejectedValue(new Error('This operation was aborted'))
    expect(await runK8sInventorySync()).toBe('error')
    expect(h.cfg.has('dco.k8s.backoff.e1')).toBe(false)
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!).lastError).toMatch(/aborted/)
    expect(h.writes).not.toContain('envhealth')
  })

  it('only the enabled cluster environments are queried, whatever their connection status', async () => {
    enable(); h.exec.mockResolvedValue(snapshot)
    await runK8sInventorySync()
    expect(h.envWhere).toEqual({ id: { in: ['e1'] }, type: { in: ['cluster'] } })
  })

  it('a disconnected environment is an error with a visible reason, no back-off, no gateway call', async () => {
    enable(); h.envs = [{ id: 'e1', status: 'disconnected', gatewayUrl: 'http://gw', gatewayToken: 't' }]
    expect(await runK8sInventorySync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!).lastError).toBe('environment is not connected')
    expect(h.cfg.has('dco.k8s.backoff.e1')).toBe(false)
    expect(h.exec).not.toHaveBeenCalled()
    expect(h.writes).not.toContain('envhealth')
  })

  it('a snapshot without nodes is an error: nothing synced, the health row is not refreshed', async () => {
    enable(); h.exec.mockResolvedValue('{"nodes":[],"pods":[]}')
    expect(await runK8sInventorySync()).toBe('error')
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!).lastError).toMatch(/no nodes/)
    expect(h.cfg.has('dco.k8s.backoff.e1')).toBe(false)
    expect(h.k8sSync).not.toHaveBeenCalled()
    expect(h.writes).not.toContain('envhealth')
  })

  it('any other failure (bad shape) is recorded without a back-off and the health row is not refreshed', async () => {
    enable(); h.exec.mockResolvedValue('{"nodes":1}')
    expect(await runK8sInventorySync()).toBe('error')
    expect(h.cfg.has('dco.k8s.backoff.e1')).toBe(false)
    expect(JSON.parse(h.cfg.get('dco.k8s.status.e1')!).lastError).toMatch(/unexpected shape/)
    expect(h.k8sSync).not.toHaveBeenCalled()
    expect(h.writes).not.toContain('envhealth')
  })

  it('an environment without a gateway is an error, not a crash', async () => {
    enable(); h.envs = [{ id: 'e1', status: 'connected', gatewayUrl: null, gatewayToken: null }]
    expect(await runK8sInventorySync()).toBe('error')
    expect(h.exec).not.toHaveBeenCalled()
  })
})
