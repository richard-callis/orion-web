import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  model: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
  store: vi.fn(),
  del: vi.fn(),
  destroy: vi.fn(),
  post: vi.fn(),
  admin: vi.fn(async (): Promise<{ id: string; role?: string }> => ({ id: 'admin-1' })),
  dcDelete: vi.fn(async () => ({})), settingDelete: vi.fn(async () => ({})), settingFind: vi.fn(async (): Promise<{ value: unknown } | null> => null),
  settingUpsert: vi.fn(async () => ({})), audit: vi.fn(async () => {}),
}))
vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => ({})) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.admin }))
vi.mock('@/lib/db', () => ({ prisma: {
  notificationChannel: h.model,
  discordChannel: { deleteMany: h.dcDelete },
  systemSetting: { deleteMany: h.settingDelete, findUnique: h.settingFind, upsert: h.settingUpsert },
} }))
vi.mock('@/lib/audit', () => ({ logAudit: h.audit }))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: vi.fn(async (u: string) => u.includes('10.0.0.5')) }))
vi.mock('@/lib/vault', () => ({ updateVaultSecret: h.store, deleteVaultSecretMetadata: h.del, destroyOldVaultVersions: h.destroy, readVaultSecret: vi.fn(async () => ({ webhook_url: 'https://discord.com/api/webhooks/1/vaultval' })) }))
vi.mock('@/lib/security/discord-alert', async orig => ({ ...(await orig<typeof import('@/lib/security/discord-alert')>()), postDiscordWebhook: h.post }))

import { GET, POST } from './route'
import { DELETE, PUT } from './[id]/route'
import { POST as TEST } from './[id]/test/route'
import { GET as ATTEST_GET, POST as ATTEST } from './[id]/attest-private/route'

const URL_OK = 'https://discord.com/api/webhooks/123/secrettoken'
const req = (body: unknown, method = 'POST') => new NextRequest('http://x', { method, body: JSON.stringify(body) })
const ctx = { params: Promise.resolve({ id: 'ch1' }) }

beforeEach(() => {
  vi.clearAllMocks()
  h.model.create.mockImplementation(async ({ data }) => ({ id: 'ch1', ...data }))
  h.model.update.mockImplementation(async ({ data }) => ({ id: 'ch1', type: 'discord', ...data }))
  h.post.mockResolvedValue({ ok: true })
  h.model.delete.mockResolvedValue({})
  h.admin.mockResolvedValue({ id: 'admin-1' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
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
    const res = await POST(req({ name: 'x', type: 'discord', webhookUrl: URL_OK }))
    expect(res.status).toBe(502)
    expect((await res.json()).error).toMatch(/sealed or unreachable/)
    expect(h.model.delete).toHaveBeenCalledWith({ where: { id: 'ch1' } })
  })

  it('explains when the Vault setup wizard has not been run', async () => {
    h.store.mockRejectedValueOnce(new Error('Vault admin token not configured — has the Vault setup wizard been completed?'))
    const res = await POST(req({ name: 'x', type: 'slack', webhookUrl: 'https://hooks.example.com/x' }))
    expect((await res.json()).error).toMatch(/Vault is not set up/)
  })

  it('returns 401 instead of throwing when not an admin', async () => {
    h.admin.mockRejectedValue(new Error('no'))
    expect((await GET()).status).toBe(401)
    expect((await POST(req({}))).status).toBe(401)
  })

  it('masks URLs in the list and flags legacy rows', async () => {
    h.model.findMany.mockResolvedValue([
      { id: 'a', webhookUrl: URL_OK }, { id: 'b', webhookUrl: '****oken' },
    ])
    const list = await (await GET()).json()
    expect(JSON.stringify(list)).not.toContain('secrettoken')
    expect(list.map((c: { inVault: boolean }) => c.inVault)).toEqual([false, true])
  })

  it('rejects security_alert on a Slack channel', async () => {
    const res = await POST(req({ name: 'x', type: 'slack', webhookUrl: 'https://hooks.example.com/x', events: '["security_alert"]' }))
    expect(res.status).toBe(400)
    expect(h.model.create).not.toHaveBeenCalled()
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
    h.settingFind.mockResolvedValueOnce({ value: { webhookId: '1' } })
    const res = await TEST(req({}), { params: Promise.resolve({ id: 'ch2' }) })
    expect(await res.json()).toEqual({ ok: true })
    expect(h.post).toHaveBeenCalledWith('https://discord.com/api/webhooks/1/vaultval', expect.objectContaining({ allowed_mentions: { parse: [] } }))
  })

  it('test-send refuses a non-Discord or internal URL for a Vault-backed row, and reports Vault being unavailable', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch3', type: 'discord', name: 'ops', webhookUrl: '****oken' })
    const vault = await import('@/lib/vault')
    vi.mocked(vault.readVaultSecret).mockResolvedValueOnce({ webhook_url: 'https://evil.example.com/hook' })
    expect((await TEST(req({}), { params: Promise.resolve({ id: 'ch3' }) })).status).toBe(400)
    h.model.findUnique.mockResolvedValue({ id: 'ch4', type: 'webhook', name: 'w', webhookUrl: '****oken' })
    vi.mocked(vault.readVaultSecret).mockResolvedValueOnce({ webhook_url: 'http://10.0.0.5/x' })
    expect((await TEST(req({}), { params: Promise.resolve({ id: 'ch4' }) })).status).toBe(400)
    h.model.findUnique.mockResolvedValue({ id: 'ch5', type: 'discord', name: 'ops', webhookUrl: '****oken' })
    vi.mocked(vault.readVaultSecret).mockResolvedValueOnce(null)
    const res = await TEST(req({}), { params: Promise.resolve({ id: 'ch5' }) })
    expect(res.status).toBe(502)
    expect(h.post).not.toHaveBeenCalled()
  })

  it('test-send posts a green embed without a severity field', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch6', type: 'discord', name: 'ops', webhookUrl: URL_OK })
    await TEST(req({}), { params: Promise.resolve({ id: 'ch6' }) })
    const embed = (h.post.mock.calls[0][1] as { embeds: { color: number; fields: { name: string }[] }[] }).embeds[0]
    expect(embed.color).toBe(0x57f287)
    expect(embed.fields.map(f => f.name)).not.toContain('Severity')
  })

  it('test-send warns when the Discord channel is not attested private', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch7', type: 'discord', name: 'ops', webhookUrl: URL_OK })
    expect(await (await TEST(req({}), { params: Promise.resolve({ id: 'ch7' }) })).json()).toEqual({ ok: true, warning: expect.stringContaining('not attested private') })
    h.settingFind.mockResolvedValueOnce({ value: { webhookId: '123' } })
    expect(await (await TEST(req({}), { params: Promise.resolve({ id: 'ch7' }) })).json()).toEqual({ ok: true })
  })

  it('attest-private records an audited attestation for an admin and never echoes the URL', async () => {
    h.admin.mockResolvedValue({ id: 'admin-1', role: 'admin' })
    h.model.findUnique.mockResolvedValue({ id: 'ch1', type: 'discord', name: 'ops', webhookUrl: '****oken' })
    const res = await ATTEST(req({}), ctx)
    expect(res.status).toBe(200)
    const text = JSON.stringify(await res.json())
    expect(text).toBe('{"ok":true}')
    expect(h.settingUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'discord.privateAttestation.ch1' } }))
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'discord.channel.attest_private', userId: 'admin-1' }))
    h.model.findUnique.mockResolvedValue({ id: 'ch9', type: 'discord', name: 'ops', webhookUrl: '****oken' }) // fresh id: no cached URL
    h.settingFind.mockResolvedValueOnce({ value: { webhookId: '1' } })
    expect(await (await ATTEST_GET(req({}), { params: Promise.resolve({ id: 'ch9' }) })).json()).toEqual({ attested: true })
  })

  it('attest-private refuses a non-admin (403), an unknown channel (404) and a non-Discord channel (400)', async () => {
    h.admin.mockRejectedValue(new Error('Unauthorized'))
    expect((await ATTEST(req({}), ctx)).status).toBe(403)
    h.admin.mockResolvedValue({ id: 'admin-1', role: 'admin' })
    h.model.findUnique.mockResolvedValue(null)
    expect((await ATTEST(req({}), ctx)).status).toBe(404)
    h.model.findUnique.mockResolvedValue({ id: 'ch1', type: 'slack', webhookUrl: '****oken' })
    expect((await ATTEST(req({}), ctx)).status).toBe(400)
    expect(h.settingUpsert).not.toHaveBeenCalled()
  })

  it('DELETE removes the Vault secret (all versions), the path-B placeholder and the attestation, and 404s for an unknown id', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch1', webhookUrl: '****oken' })
    expect((await DELETE(req({}, 'DELETE'), ctx)).status).toBe(204)
    expect(h.del).toHaveBeenCalledWith('orion/notification-channels/ch1')
    expect(h.dcDelete).toHaveBeenCalledWith({ where: { purposeKey: 'path-b:ch1' } })
    expect(h.settingDelete).toHaveBeenCalledWith({ where: { key: 'discord.privateAttestation.ch1' } })
    h.model.findUnique.mockResolvedValue(null)
    h.model.delete.mockClear()
    expect((await DELETE(req({}, 'DELETE'), ctx)).status).toBe(404)
    expect(h.model.delete).not.toHaveBeenCalled()
  })

  it('PUT with a new URL validates it, stores it, purges old versions, and reports Vault errors', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch1', type: 'discord', webhookUrl: '****oken', events: '[]' })
    expect((await PUT(req({ webhookUrl: 'https://example.com/x' }, 'PUT'), ctx)).status).toBe(400)
    expect(h.store).not.toHaveBeenCalled()
    expect((await PUT(req({ webhookUrl: URL_OK }, 'PUT'), ctx)).status).toBe(200)
    expect(h.store).toHaveBeenCalledWith('orion/notification-channels/ch1', { webhook_url: URL_OK })
    expect(h.destroy).toHaveBeenCalledWith('orion/notification-channels/ch1')
    h.store.mockRejectedValueOnce(new Error('sealed'))
    expect((await PUT(req({ webhookUrl: URL_OK }, 'PUT'), ctx)).status).toBe(502)
  })

  it('PUT validates the stored URL when the type changes, and rejects unknown types / misplaced security_alert', async () => {
    h.model.findUnique.mockResolvedValue({ id: 'ch1', type: 'webhook', webhookUrl: 'https://internal.example.com/hook', events: '[]' })
    expect((await PUT(req({ type: 'discord', events: '["security_alert"]' }, 'PUT'), ctx)).status).toBe(400)
    expect((await PUT(req({ type: 'bogus' }, 'PUT'), ctx)).status).toBe(400)
    expect((await PUT(req({ events: '["security_alert"]' }, 'PUT'), ctx)).status).toBe(400)
    expect(h.model.update).not.toHaveBeenCalled()
  })
})
