import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ update: vi.fn(), read: vi.fn() }))
vi.mock('./vault', () => ({ updateVaultSecret: h.update, readVaultSecret: h.read }))
vi.mock('./ssrf-guard', () => ({ isPrivateUrl: vi.fn(async (u: string) => u.includes('10.0.0.5')) }))

import { maskUrl, resolveWebhookUrl, storeWebhookUrl, validateWebhookUrl, vaultPathFor } from './notification-secrets'

beforeEach(() => { vi.clearAllMocks(); delete process.env.NOTIFICATION_VAULT_PREFIX })

describe('validateWebhookUrl', () => {
  it('accepts discord.com and discordapp.com webhook URLs only', async () => {
    expect(await validateWebhookUrl('discord', 'https://discord.com/api/webhooks/123/abc_DEF-1')).toBeNull()
    expect(await validateWebhookUrl('discord', 'https://discordapp.com/api/v10/webhooks/123/abc')).toBeNull()
    for (const bad of [
      'http://discord.com/api/webhooks/123/abc',
      'https://discord.com.evil.example/api/webhooks/123/abc',
      'https://evil.example/discord.com/api/webhooks/123/abc',
      'https://discord.com/api/webhooks/123',
    ]) expect(await validateWebhookUrl('discord', bad)).not.toBeNull()
  })

  it('keeps the SSRF guard for generic webhooks', async () => {
    expect(await validateWebhookUrl('webhook', 'https://hooks.example.com/x')).toBeNull()
    expect(await validateWebhookUrl('webhook', 'http://10.0.0.5/x')).toMatch(/private/)
    expect(await validateWebhookUrl('slack', 'ftp://example.com')).not.toBeNull()
  })
})

describe('Vault storage', () => {
  it('writes via updateVaultSecret at the default or configured prefix', async () => {
    await storeWebhookUrl('ch1', 'https://discord.com/api/webhooks/1/abcd')
    expect(h.update).toHaveBeenCalledWith('orion/notification-channels/ch1', { webhook_url: 'https://discord.com/api/webhooks/1/abcd' })
    process.env.NOTIFICATION_VAULT_PREFIX = '/custom/prefix/'
    expect(vaultPathFor('ch2')).toBe('custom/prefix/ch2')
  })

  it('reads at send time (cached) when the DB holds only a hint', async () => {
    h.read.mockResolvedValue({ webhook_url: 'https://discord.com/api/webhooks/1/zzzz' })
    const ch = { id: 'ch-read', webhookUrl: maskUrl('https://discord.com/api/webhooks/1/zzzz') }
    expect(ch.webhookUrl).toBe('****zzzz')
    expect(await resolveWebhookUrl(ch)).toBe('https://discord.com/api/webhooks/1/zzzz')
    await resolveWebhookUrl(ch)
    expect(h.read).toHaveBeenCalledTimes(1)
  })

  it('falls back to a legacy DB URL without touching Vault, and returns null when Vault fails', async () => {
    expect(await resolveWebhookUrl({ id: 'old', webhookUrl: 'https://hooks.example.com/x' })).toBe('https://hooks.example.com/x')
    expect(h.read).not.toHaveBeenCalled()
    h.read.mockRejectedValue(new Error('sealed'))
    expect(await resolveWebhookUrl({ id: 'sealed', webhookUrl: '****abcd' })).toBeNull()
  })
})
