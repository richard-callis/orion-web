/** Gateway heartbeat (PUT with a bearer token): it must not overwrite the `error` status the integration check sets. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ status: 'connected', updates: [] as any[], decrypt: vi.fn((v: string) => v) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    environment: {
      findUnique: async () => ({ gatewayToken: 'gw-token' /* already decrypted by the Prisma extension */, gatewayUrl: 'http://gw.example.com', status: h.status }),
      update: async (a: any) => { h.updates.push(a.data); return { id: 'env1', tools: [], agents: [], gitOpsPRs: [], ...a.data } },
    },
  },
}))
vi.mock('@/lib/encryption', () => ({ decrypt: h.decrypt }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(), requireAuth: vi.fn(), assertCanModify: vi.fn() }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(), getClientIp: () => null, getUserAgent: () => null }))
vi.mock('@/lib/environment-dto', () => ({ toEnvironmentDTO: (e: unknown) => e, isUnchangedSecret: () => false, mergeEnvironmentMetadata: () => ({}) }))
vi.mock('@/lib/environment-git-credentials', () => ({ revokeEnvironmentGitCredential: vi.fn() }))

import { PUT } from './route'

const beat = () => PUT(new Request('http://orion.example.com/x', { method: 'PUT', headers: { authorization: 'Bearer gw-token' }, body: JSON.stringify({ status: 'connected', lastSeen: '2026-11-29T10:00:00Z' }) }) as any, { params: Promise.resolve({ id: 'env1' }) })

beforeEach(() => { h.updates = [] })

describe('gateway heartbeat and the environment status', () => {
  it('keeps `error` (set while ORION cannot call the gateway) but still records lastSeen', async () => {
    h.status = 'error'
    await beat()
    expect(h.updates[0]).not.toHaveProperty('status')
    expect(h.updates[0].lastSeen).toEqual(new Date('2026-11-29T10:00:00Z'))
  })
  it('does not decrypt the already-decrypted token again (no plaintext-passthrough warning per heartbeat)', async () => {
    await beat()
    expect(h.decrypt).not.toHaveBeenCalled()
  })
  it('otherwise reports connected as before', async () => {
    h.status = 'disconnected'
    await beat()
    expect(h.updates[0]).toMatchObject({ status: 'connected' })
  })
})
