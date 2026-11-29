import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  model: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
  store: vi.fn(),
  post: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/db', () => ({ prisma: { notificationChannel: h.model } }))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: vi.fn(async () => false) }))
vi.mock('@/lib/vault', () => ({ updateVaultSecret: h.store, readVaultSecret: vi.fn(async () => ({ webhook_url: 'https://discord.com/api/webhooks/1/vaultval' })) }))
vi.mock('@/lib/security/discord-alert', async orig => ({ ...(await orig<typeof import('@/lib/security/discord-alert')>()), postDiscordWebhook: h.post }))

import { POST } from './route'
import { PUT } from './[id]/route'
import { POST as TEST } from './[id]/test/route'

const URL_OK = 'https://discord.com/api/webhooks/123/secrettoken'
const req = (body: unknown, method = 'POST') => new NextRequest('http://x', { method, body: JSON.stringify(body) })
const ctx = { params: Promise.resolve({ id: 'ch1' }) }

beforeEach(() => {
  vi.clearAllMocks()
  h.model.create.mockImplementation(async ({ data }) => ({ id: 'ch1', ...data }))
  h.model.update.mockImplementation(async ({ data }) => ({ id: 'ch1', type: 'discord', ...data }))
  h.post.mockResolvedValue({ ok: true })
  h.model.delete.mockResolvedValue({})
})

describe('notification channel routes', () => {
  it('stores a new Discord URL in Vault and never echoes it', async () => {
    const res = await POST(req({ name: 'ops', type: 'discord', webhookUrl: URL_OK, events: '["security_alert"]', minSeverity: 70 }))
    expect(res.status).toBe(201)
    expect(h.store).toHaveBeenCalledWith('orion/notification-channels/ch1', { webhook_url: URL_OK })
    expect(h.model.create.mock.calls[0][0].data).toMatchObject({ webhookUrl: '****oken', minSeverity: 70 })
    expect(JSON.stringify(await res.json())).not.toContain('secrettoken')
  })

  it('rejects non-Discord URLs and bad severities for a Discord channel', async () => {
    expect((await POST(req({ name: 'x', type: 'discord', webhookUrl: 'https://example.com/hook' }))).status).toBe(400)
    expect((await POST(req({ name: 'x', type: 'discord', webhookUrl: URL_OK, minSeverity: 500 }))).status).toBe(400)
    expect(h.model.create).not.toHaveBeenCalled()
  })

  it('rolls the row back when Vault is unavailable', async () => {
    h.store.mockRejectedValueOnce(new Error('sealed'))
    expect((await POST(req({ name: 'x', type: 'discord', webhookUrl: URL_OK }))).status).toBe(502)
    expect(h.model.delete).toHaveBeenCalledWith({ where: { id: 'ch1' } })
  })

  it('moves a legacy DB-stored URL into Vault on request', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch1', type: 'discord', webhookUrl: URL_OK })
    const res = await PUT(req({ moveToVault: true }, 'PUT'), ctx)
    expect(h.store).toHaveBeenCalledWith('orion/notification-channels/ch1', { webhook_url: URL_OK })
    expect(h.model.update.mock.calls[0][0].data.webhookUrl).toBe('****oken')
    expect((await res.json()).inVault).toBe(true)
  })

  it('test-send posts an embed built from the Vault URL', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch2', type: 'discord', name: 'ops', webhookUrl: '****oken' })
    const res = await TEST(req({}), { params: Promise.resolve({ id: 'ch2' }) })
    expect(await res.json()).toEqual({ ok: true })
    expect(h.post).toHaveBeenCalledWith('https://discord.com/api/webhooks/1/vaultval', expect.objectContaining({ allowed_mentions: { parse: [] } }))
  })
})
