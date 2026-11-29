import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ channels: [] as object[], resolve: vi.fn(), priv: vi.fn(async () => false), fetch: vi.fn(async () => ({ ok: true })) }))
vi.mock('./db', () => ({ prisma: { notificationChannel: { findMany: vi.fn(async () => h.channels) } } }))
vi.mock('./ssrf-guard', () => ({ isPrivateUrl: h.priv }))
vi.mock('./notification-secrets', () => ({ resolveWebhookUrl: h.resolve }))

import { notify } from './notifications'

const ch = (over: object) => ({ id: 'c1', name: 'n', type: 'discord', events: '["task_failed"]', agentFilter: null, webhookUrl: '****abcd', ...over })
const event = { type: 'task_failed', taskId: 't', taskTitle: 'T', agentId: 'a', agentName: 'A', error: 'e' } as never
const flush = () => new Promise(r => setTimeout(r, 0))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', h.fetch)
  h.priv.mockResolvedValue(false)
})

describe('notify URL resolution', () => {
  it('posts to the Vault-resolved URL with mentions disabled for Discord', async () => {
    h.channels = [ch({})]
    h.resolve.mockResolvedValue('https://discord.com/api/webhooks/1/fromvault')
    await notify(event)
    await flush()
    expect(h.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = h.fetch.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe('https://discord.com/api/webhooks/1/fromvault')
    expect(JSON.parse(init.body).allowed_mentions).toEqual({ parse: [] })
  })

  it('keeps delivering to a legacy DB URL for Slack and generic webhooks', async () => {
    h.channels = [ch({ id: 's', type: 'slack', webhookUrl: 'https://hooks.example.com/s' }), ch({ id: 'w', type: 'webhook', webhookUrl: 'https://hooks.example.com/w' })]
    h.resolve.mockImplementation(async (c: { webhookUrl: string }) => c.webhookUrl)
    await notify(event)
    await flush()
    expect(h.fetch.mock.calls.map(c => c[0])).toEqual(['https://hooks.example.com/s', 'https://hooks.example.com/w'])
  })

  it('skips a channel whose URL is unavailable or private', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.channels = [ch({ id: 'a' }), ch({ id: 'b' })]
    h.resolve.mockResolvedValueOnce(null).mockResolvedValueOnce('http://10.0.0.5/x')
    h.priv.mockResolvedValue(true)
    await notify(event)
    await flush()
    expect(h.fetch).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
