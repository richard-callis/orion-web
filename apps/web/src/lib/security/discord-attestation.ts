/**
 * Private-channel attestation (docs/design/discord-integration.md §4.1, slice D1): until the bot can verify a channel's
 * overwrites (D8), path B posts only to a webhook whose channel an admin has attested private. The record is bound to the
 * webhook id, so any change of webhook voids it; D4 shows it as "attested, not verified"; D8 replaces it.
 */
import { prisma } from '@/lib/db'
import { logAudit } from '@/lib/audit'

/** Placeholder DiscordChannel rows for path-B webhooks have this purposeKey prefix; the channel manager and Reconcile (D8, D10) must filter them out. */
export const PATH_B_PURPOSE_PREFIX = 'path-b:'
export const attestationKey = (channelId: string) => `discord.privateAttestation.${channelId}`
const webhookId = (url: string) => /\/webhooks\/(\d+)\//.exec(url)?.[1] ?? null

/** Record that an admin attests the webhook's channel is private to chosen people. Audited. Throws for a non-admin or a non-webhook URL. */
export async function attestChannelPrivate(channelId: string, url: string, actor: { id: string; role?: string }): Promise<void> {
  const id = webhookId(url)
  if (actor.role !== 'admin') throw new Error('Only an admin may attest a channel private')
  if (!id) throw new Error('Not a Discord webhook URL')
  const value = { webhookId: id, by: actor.id, at: new Date().toISOString() }
  await prisma.systemSetting.upsert({ where: { key: attestationKey(channelId) }, update: { value }, create: { key: attestationKey(channelId), value } })
  await logAudit({ userId: actor.id, action: 'discord.channel.attest_private', target: `notification-channel:${channelId}`, detail: { webhookId: id } })
}

/** True when an attestation exists for this channel and was made for this webhook. */
export async function isAttestedPrivate(channelId: string, url: string): Promise<boolean> {
  const row = await prisma.systemSetting.findUnique({ where: { key: attestationKey(channelId) } })
  const v = row?.value as { webhookId?: unknown } | null | undefined
  const id = webhookId(url)
  return !!id && !!v && typeof v === 'object' && v.webhookId === id
}
