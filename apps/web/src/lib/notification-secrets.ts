/**
 * Notification channel webhook URLs are secrets (a Discord/Slack URL grants posting rights).
 * They live in Vault at `<NOTIFICATION_VAULT_PREFIX>/<channelId>` (field `webhook_url`);
 * the DB keeps only a masked hint. Rows created before this still hold the raw URL and
 * keep working until moved.
 */
import { readVaultSecret, updateVaultSecret } from './vault'
import { isPrivateUrl } from './ssrf-guard'

const FIELD = 'webhook_url'
const CACHE_MS = 60_000
const cache = new Map<string, { url: string; exp: number }>()

const DISCORD_URL = /^https:\/\/(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/

export function vaultPathFor(channelId: string): string {
  const prefix = (process.env.NOTIFICATION_VAULT_PREFIX || 'orion/notification-channels').replace(/^\/+|\/+$/g, '')
  return `${prefix}/${channelId}`
}

export function maskUrl(url: string): string {
  return url.length <= 4 ? '****' : '****' + url.slice(-4)
}

/** True when the DB column holds a real URL (legacy) rather than a masked hint. */
export function isLegacyUrl(stored: string): boolean {
  return /^https?:\/\//i.test(stored)
}

/** Returns an error message, or null when the URL is acceptable for this channel type. */
export async function validateWebhookUrl(type: string, url: string): Promise<string | null> {
  if (type === 'discord') {
    return DISCORD_URL.test(url) ? null : 'Discord webhook URL must look like https://discord.com/api/webhooks/<id>/<token>'
  }
  if (type !== 'slack' && type !== 'webhook') return 'Unknown channel type'
  if (!/^https?:\/\//i.test(url)) return 'Webhook URL must be http(s)'
  return (await isPrivateUrl(url)) ? 'Webhook URL targets a private/internal address' : null
}

/** Write the URL to Vault (merge-update, never replacing sibling fields). Throws if Vault is unavailable. */
export async function storeWebhookUrl(channelId: string, url: string): Promise<void> {
  await updateVaultSecret(vaultPathFor(channelId), { [FIELD]: url })
  cache.set(channelId, { url, exp: Date.now() + CACHE_MS })
}

export async function removeWebhookUrl(channelId: string): Promise<void> {
  cache.delete(channelId)
  try { await updateVaultSecret(vaultPathFor(channelId), {}, [FIELD]) } catch { /* best effort */ }
}

/** Resolve the deliverable URL at send time: legacy DB value, else Vault (cached briefly). Null if unavailable. */
export async function resolveWebhookUrl(channel: { id: string; webhookUrl: string }): Promise<string | null> {
  if (isLegacyUrl(channel.webhookUrl)) return channel.webhookUrl
  const hit = cache.get(channel.id)
  if (hit && hit.exp > Date.now()) return hit.url
  try {
    const url = (await readVaultSecret(vaultPathFor(channel.id)))?.[FIELD]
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
