import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ update: vi.fn(), read: vi.fn(), del: vi.fn(), destroy: vi.fn(), lookup: vi.fn(async () => ({})) }))
vi.mock('./vault', () => ({ updateVaultSecret: h.update, readVaultSecret: h.read, deleteVaultSecretMetadata: h.del, destroyOldVaultVersions: h.destroy }))
vi.mock('node:dns/promises', () => ({ lookup: h.lookup }))
vi.mock('./ssrf-guard', () => ({ isPrivateUrl: vi.fn(async (u: string) => u.includes('10.0.0.5')) }))

import {
  eventsTypeError, maskUrl, removeWebhookUrl, resolveWebhookUrl, storeWebhookUrl, validateWebhookUrl, vaultPathFor, vaultWriteErrorMessage,
} from './notification-secrets'

beforeEach(() => { vi.clearAllMocks(); h.lookup.mockResolvedValue({}); delete process.env.NOTIFICATION_VAULT_PREFIX; delete process.env.VAULT_ALLOW_ENV_TOKEN })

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

  it('accepts thread_id / wait query params on Discord URLs but no others', async () => {
    expect(await validateWebhookUrl('discord', 'https://discord.com/api/webhooks/123/abc?thread_id=99&wait=true')).toBeNull()
    expect(await validateWebhookUrl('discord', 'https://discord.com/api/webhooks/123/abc?foo=1')).not.toBeNull()
    expect(await validateWebhookUrl('discord', 'https://u:p@discord.com/api/webhooks/123/abc')).not.toBeNull()
  })

  it('reports an unresolvable host instead of a private address', async () => {
    h.lookup.mockRejectedValueOnce(new Error('ENOTFOUND'))
    expect(await validateWebhookUrl('webhook', 'https://hoks.example.com/x')).toBe('Could not resolve the webhook host')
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
    process.env.NOTIFICATION_VAULT_PREFIX = 'secret/orion/notification-channels'
    expect(vaultPathFor('ch3')).toBe('orion/notification-channels/ch3')
    process.env.NOTIFICATION_VAULT_PREFIX = 'secret/data/orion/nc/'
    expect(vaultPathFor('ch4')).toBe('orion/nc/ch4')
  })

  it('purges old versions on rotation only, and deletes the whole secret on removal', async () => {
    await storeWebhookUrl('ch1', 'https://discord.com/api/webhooks/1/abcd')
    expect(h.destroy).not.toHaveBeenCalled()
    await storeWebhookUrl('ch1', 'https://discord.com/api/webhooks/1/efgh', { purgeOld: true })
    expect(h.destroy).toHaveBeenCalledWith('orion/notification-channels/ch1')
    await removeWebhookUrl('ch1')
    expect(h.del).toHaveBeenCalledWith('orion/notification-channels/ch1')
    h.del.mockRejectedValueOnce(new Error('sealed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(removeWebhookUrl('ch1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('reads with the same env-token rule as writes', async () => {
    h.read.mockResolvedValue({ webhook_url: 'https://discord.com/api/webhooks/1/qqqq' })
    process.env.VAULT_ALLOW_ENV_TOKEN = '1'
    await resolveWebhookUrl({ id: 'env-tok', webhookUrl: '****qqqq' })
    expect(h.read).toHaveBeenCalledWith('orion/notification-channels/env-tok', { allowEnvToken: true })
  })

  it('treats a whitespace-padded legacy URL as a URL and trims it', async () => {
    expect(await resolveWebhookUrl({ id: 'pad', webhookUrl: ' https://hooks.example.com/x ' })).toBe('https://hooks.example.com/x')
    expect(h.read).not.toHaveBeenCalled()
  })

  it('rejects security_alert on non-Discord channels and unknown types', () => {
    expect(eventsTypeError('slack', '["security_alert"]')).toMatch(/only supported for Discord/)
    expect(eventsTypeError('discord', '["security_alert"]')).toBeNull()
    expect(eventsTypeError('slack', '["task_failed"]')).toBeNull()
    expect(eventsTypeError('bogus', undefined)).toBe('Unknown channel type')
  })

  it('maps Vault write errors to admin-facing messages', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(vaultWriteErrorMessage(new Error('Vault admin token not configured — has the wizard…'))).toMatch(/setup wizard/)
    expect(vaultWriteErrorMessage(new Error('Vault responded 503'))).toBe('Vault is sealed or unreachable')
    err.mockRestore()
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
