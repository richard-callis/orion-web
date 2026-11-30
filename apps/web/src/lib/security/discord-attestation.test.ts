import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ store: new Map<string, unknown>(), audit: vi.fn(async () => {}) }))
vi.mock('@/lib/db', () => ({
  prisma: { systemSetting: {
    findUnique: async ({ where }: { where: { key: string } }) => (h.store.has(where.key) ? { value: h.store.get(where.key) } : null),
    upsert: async ({ where, update, create }: { where: { key: string }; update: { value: unknown }; create: { value: unknown } }) => { h.store.set(where.key, h.store.has(where.key) ? update.value : create.value) },
  } },
}))
vi.mock('@/lib/audit', () => ({ logAudit: h.audit }))
import { attestChannelPrivate, isAttestedPrivate } from './discord-attestation'

const URL1 = 'https://discord.com/api/webhooks/000/example'
beforeEach(() => { h.store.clear(); h.audit.mockClear() })

describe('attestation', () => {
  it('is required, audited without the token, and bound to the webhook', async () => {
    expect(await isAttestedPrivate('c1', URL1)).toBe(false)
    await attestChannelPrivate('c1', URL1, { id: 'u1', role: 'admin' })
    expect(await isAttestedPrivate('c1', URL1)).toBe(true)
    expect(await isAttestedPrivate('c1', 'https://discord.com/api/webhooks/999/other')).toBe(false)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'discord.channel.attest_private', userId: 'u1' }))
    expect(JSON.stringify(h.audit.mock.calls)).not.toContain('example')
  })

  it('re-attesting after a webhook rotation replaces the record', async () => {
    const URL2 = 'https://discord.com/api/webhooks/999/other'
    await attestChannelPrivate('c1', URL1, { id: 'u1', role: 'admin' })
    expect(await isAttestedPrivate('c1', URL2)).toBe(false)
    await attestChannelPrivate('c1', URL2, { id: 'u1', role: 'admin' })
    expect(await isAttestedPrivate('c1', URL2)).toBe(true)
    expect(await isAttestedPrivate('c1', URL1)).toBe(false)
  })

  it('refuses a non-admin and a non-webhook URL', async () => {
    await expect(attestChannelPrivate('c1', URL1, { id: 'u2', role: 'user' })).rejects.toThrow()
    await expect(attestChannelPrivate('c1', 'https://example.com/x', { id: 'u1', role: 'admin' })).rejects.toThrow()
    expect(await isAttestedPrivate('c1', URL1)).toBe(false)
  })
})
