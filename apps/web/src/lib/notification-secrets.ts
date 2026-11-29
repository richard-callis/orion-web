/**
 * Notification channel webhook URLs are secrets (a Discord/Slack URL grants posting rights).
 * They live in Vault at `<NOTIFICATION_VAULT_PREFIX>/<channelId>` (field `webhook_url`);
 * the DB keeps only a masked hint. Rows created before this still hold the raw URL and
 * keep working until moved.
 */
import { lookup } from 'node:dns/promises'
import { deleteVaultSecretMetadata, destroyOldVaultVersions, readVaultSecret, updateVaultSecret } from './vault'
import { isPrivateUrl } from './ssrf-guard'

const FIELD = 'webhook_url'
const CACHE_MS = 60_000
const cache = new Map<string, { url: string; exp: number }>()

const DISCORD_HOST = /^(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com$/
const DISCORD_PATH = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/
const DISCORD_QUERY = new Set(['thread_id', 'wait'])
export const CHANNEL_TYPES = ['slack', 'discord', 'webhook']

function isDiscordWebhookUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && DISCORD_HOST.test(u.hostname) && DISCORD_PATH.test(u.pathname)
      && !u.username && !u.password && [...u.searchParams.keys()].every(k => DISCORD_QUERY.has(k))
  } catch {
    return false
  }
}

export function vaultPathFor(channelId: string): string {
  const prefix = (process.env.NOTIFICATION_VAULT_PREFIX || 'orion/notification-channels')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^secret\/(data\/)?/, '') // KV path without the mount: vault.ts reads and writes strip it differently
  return `${prefix}/${channelId}`
}

export function maskUrl(url: string): string {
  return url.length <= 4 ? '****' : '****' + url.slice(-4)
}

/** True when the DB column holds a real URL (legacy) rather than a masked hint. */
export function isLegacyUrl(stored: string): boolean {
  return /^\s*https?:\/\//i.test(stored)
}

/** Returns an error message, or null when the URL is acceptable for this channel type. */
export async function validateWebhookUrl(type: string, url: string): Promise<string | null> {
  if (type === 'discord') {
    return isDiscordWebhookUrl(url) ? null : 'Discord webhook URL must look like https://discord.com/api/webhooks/<id>/<token>'
  }
  if (type !== 'slack' && type !== 'webhook') return 'Unknown channel type'
  if (!/^https?:\/\//i.test(url)) return 'Webhook URL must be http(s)'
  try { await lookup(new URL(url).hostname) } catch { return 'Could not resolve the webhook host' }
  return (await isPrivateUrl(url)) ? 'Webhook URL targets a private/internal address' : null
}

/** Error text for a channel type/events combination, or null. Security alerts are delivered to Discord only. */
export function eventsTypeError(type: string, events: string | undefined): string | null {
  if (!CHANNEL_TYPES.includes(type)) return 'Unknown channel type'
  if (!events) return null
  let parsed: unknown
  try { parsed = JSON.parse(events) } catch { return null }
  return Array.isArray(parsed) && parsed.includes('security_alert') && type !== 'discord'
    ? 'security_alert is only supported for Discord channels'
    : null
}

/** Admin-facing message for a failed Vault write; the original error is logged server-side. */
export function vaultWriteErrorMessage(e: unknown): string {
  console.error('[notification-channels] Vault write failed:', e)
  return e instanceof Error && e.message.includes('Vault admin token not configured')
    ? 'Vault is not set up. Complete the Vault setup wizard first.'
    : 'Vault is sealed or unreachable'
}

/** Write the URL to Vault (merge-update, never replacing sibling fields). Throws if Vault is unavailable. */
export async function storeWebhookUrl(channelId: string, url: string, opts: { purgeOld?: boolean } = {}): Promise<void> {
  const path = vaultPathFor(channelId)
  await updateVaultSecret(path, { [FIELD]: url })
  cache.set(channelId, { url, exp: Date.now() + CACHE_MS })
  // A rotated URL must not stay readable in KV v2 version history.
  if (opts.purgeOld) {
    try { await destroyOldVaultVersions(path) } catch (e) {
      console.warn(`[notification-channels] Could not destroy old Vault versions for ${channelId}:`, e)
    }
  }
}

/** Delete the secret with all its versions (field removal would leave the URL in history). */
export async function removeWebhookUrl(channelId: string): Promise<void> {
  cache.delete(channelId)
  try { await deleteVaultSecretMetadata(vaultPathFor(channelId)) } catch (e) {
    console.warn(`[notification-channels] Could not delete the Vault secret for channel ${channelId}:`, e)
  }
}

/** Resolve the deliverable URL at send time: legacy DB value, else Vault (cached briefly). Null if unavailable. */
export async function resolveWebhookUrl(channel: { id: string; webhookUrl: string }): Promise<string | null> {
  if (isLegacyUrl(channel.webhookUrl)) return channel.webhookUrl.trim()
  const hit = cache.get(channel.id)
  if (hit && hit.exp > Date.now()) return hit.url
  try {
    const url = (await readVaultSecret(vaultPathFor(channel.id), { allowEnvToken: process.env.VAULT_ALLOW_ENV_TOKEN === '1' }))?.[FIELD]
    if (!url) return null
    cache.set(channel.id, { url, exp: Date.now() + CACHE_MS })
    return url
  } catch {
    return null
  }
}

/** Never returns the URL: a masked hint plus whether it is still stored raw in the DB (legacy). */
export function publicChannel<T extends { webhookUrl: string }>(c: T) {
  return { ...c, webhookUrl: maskUrl(c.webhookUrl), inVault: !isLegacyUrl(c.webhookUrl) }
}

export function parseMinSeverity(v: unknown): number | null | undefined {
  if (v === undefined) return undefined
  if (v === null) return null
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100 ? (v as number) : undefined
}
