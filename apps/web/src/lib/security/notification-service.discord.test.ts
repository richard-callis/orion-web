import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  channels: [] as object[],
  quiet: false,
  post: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    notificationChannel: { findMany: vi.fn(async () => h.channels) },
  },
}))
vi.mock('@/lib/settings-registry', () => ({ getSetting: async () => (h.quiet ? { enabled: true, start: '00:00', end: '23:59' } : { enabled: false, start: '23:00', end: '07:00' }) }))
const secrets = vi.hoisted(() => ({
  url: 'https://discord.com/api/webhooks/1/x',
  validate: (u: string) => (/^https:\/\/discord\.com\/api\/webhooks\//.test(u) ? null : 'bad'),
  private: vi.fn(async () => false),
}))
vi.mock('@/lib/notification-secrets', () => ({
  resolveWebhookUrl: vi.fn(async () => secrets.url),
  validateWebhookUrl: vi.fn(async (_t: string, u: string) => secrets.validate(u)),
}))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: secrets.private }))
vi.mock('./discord-alert', async orig => ({ ...(await orig<typeof import('./discord-alert')>()), postDiscordWebhook: h.post }))

import { prisma } from '@/lib/db'
import { sendNotification } from './notification-service'

const ch = (over: object = {}) => ({ id: 'c1', type: 'discord', events: '["security_alert"]', minSeverity: null, webhookUrl: '****abcd', ...over })

beforeEach(() => { vi.clearAllMocks(); h.channels = [ch()]; h.quiet = false; secrets.url = 'https://discord.com/api/webhooks/1/x'; secrets.private.mockResolvedValue(false); delete process.env.ORION_PUBLIC_URL; delete process.env.NEXTAUTH_URL })

describe('Discord security alerts', () => {
  it('posts an embed to subscribed channels, linking to Orion when a base URL is set', async () => {
    process.env.ORION_PUBLIC_URL = 'https://orion.example.com/'
    await sendNotification({ title: 'Alert', body: 'b', priority: 4, link: '/security/incidents/i1' })
    expect(h.post).toHaveBeenCalledTimes(1)
    const payload = h.post.mock.calls[0][1] as { allowed_mentions: unknown; embeds: { url: string; color: number }[] }
    expect(payload.allowed_mentions).toEqual({ parse: [] })
    expect(payload.embeds[0].url).toBe('https://orion.example.com/security/incidents/i1')
  })

  it('skips channels not subscribed to security_alert and below minSeverity', async () => {
    h.channels = [ch({ id: 'a', events: '["task_failed"]' }), ch({ id: 'b', minSeverity: 80 }), ch({ id: 'c', minSeverity: 70 })]
    await sendNotification({ title: 'x', body: 'y', severity: 75 })
    expect(h.post).toHaveBeenCalledTimes(1)
  })

  it('suppresses during quiet hours below severity 90 and bypasses at >= 90', async () => {
    h.quiet = true
    await sendNotification({ title: 'x', body: 'y', priority: 3, severity: 89 })
    expect(h.post).not.toHaveBeenCalled()
    await sendNotification({ title: 'x', body: 'y', priority: 3, severity: 90 })
    expect(h.post).toHaveBeenCalledTimes(1)
  })

  it('never throws into the caller, even when loading the channels fails', async () => {
    vi.mocked(prisma.notificationChannel.findMany).mockRejectedValueOnce(new Error('db down'))
    await expect(sendNotification({ title: 'x', body: 'y' })).resolves.toBeUndefined()
    expect(h.post).not.toHaveBeenCalled()
  })

  it('refuses a non-Discord or internal URL (type changed to discord, legacy rows)', async () => {
    secrets.url = 'https://internal.example.com/hook'
    await sendNotification({ title: 'x', body: 'y' })
    secrets.url = 'https://discord.com/api/webhooks/1/x'
    secrets.private.mockResolvedValue(true)
    await sendNotification({ title: 'x', body: 'y' })
    expect(h.post).not.toHaveBeenCalled()
  })
})
