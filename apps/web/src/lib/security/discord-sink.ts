/**
 * Alert sink for SOC/DCO alerts (docs/design/discord-integration.md §4.6, §10.1, slice D1; path B, webhook only).
 * Severity bands, the route template and the quiet-hours bypass are registry settings, read on every send.
 */
import { prisma } from '@/lib/db'
import { BANDS, getSetting, type Band } from '@/lib/settings-registry'
import { resolveWebhookUrl, validateWebhookUrl } from '@/lib/notification-secrets'
import { isPrivateUrl } from '@/lib/ssrf-guard'
import { buildAlertPayload, postDiscordWebhook } from './discord-alert'
import { isAttestedPrivate } from './discord-attestation'

export interface SinkAlert {
  title: string; body: string; severity: number; source: string
  link?: string // path inside Orion
  dedupKey?: string // enables the quiet-hours drop record and the ping-once rule
  quiet: boolean // quiet hours are active
  urgent?: boolean // always delivered
}
export interface AlertSink { send(alert: SinkAlert): Promise<void> }

type Bands = Record<Exclude<Band, 'Info'>, number>
type Template = { routes: Record<Band, string>; purposes: Record<string, { pingMinSeverity: Band | null; pingRole: string | null }> }
const floorOf = (b: Band, bands: Bands) => (b === 'Info' ? 0 : bands[b])
const bandOf = (sev: number, bands: Bands): Band => BANDS.find(b => sev >= floorOf(b, bands)) ?? 'Info'
const PATH_B_PURPOSE = 'alerts' // the only purpose with a webhook until the route screen and channel manager (D9, D8)

/** The Orion admins role id stored in `discord.config` (D4 adds its form and registers the key). Null when unset or malformed. */
async function adminsRoleId(): Promise<string | null> {
  try {
    let v: unknown = (await prisma.systemSetting.findUnique({ where: { key: 'discord.config' } }))?.value
    if (typeof v === 'string') v = JSON.parse(v)
    const id = (v as { adminsRoleId?: unknown } | null)?.adminsRoleId
    return typeof id === 'string' && /^\d{17,20}$/.test(id) ? id : null
  } catch { return null }
}

export const discordSink: AlertSink = {
  async send(a) {
    try {
      const channels = await prisma.notificationChannel.findMany({ where: { enabled: true, type: 'discord' } })
      if (!channels.length) return
      const [bands, tpl, bypass, roleId] = await Promise.all([
        getSetting<Bands>('alerting.severityBands'), getSetting<Template>('discord.routes.defaults'),
        getSetting<Band>('discord.quietHours.bypassMinSeverity'), adminsRoleId(),
      ])
      const sev = a.severity
      const band = bandOf(sev, bands)
      const purpose = tpl.routes[band]
      if (purpose !== PATH_B_PURPOSE) return // ntfy only
      const policy = tpl.purposes[purpose]
      const threshold = policy?.pingMinSeverity ? floorOf(policy.pingMinSeverity, bands) : null
      const mentionable = !!roleId && (policy?.pingRole === 'orion-admins' || policy?.pingRole === roleId)
      const base = (process.env.ORION_PUBLIC_URL || process.env.NEXTAUTH_URL || '').replace(/\/$/, '')
      const link = base ? `${base}${a.link ?? '/security'}` : undefined
      const dropped = a.quiet && !a.urgent && sev < floorOf(bypass, bands)

      await Promise.allSettled(channels.map(async ch => {
        let events: unknown
        try { events = JSON.parse(ch.events) } catch { return }
        if (!Array.isArray(events) || !events.includes('security_alert') || sev < (ch.minSeverity ?? 0)) return
        const url = await resolveWebhookUrl(ch)
        if (!url) { console.warn(`[notifications] No webhook URL available for channel ${ch.id}`); return }
        if (await validateWebhookUrl('discord', url) || await isPrivateUrl(url)) {
          console.warn(`[notifications] Refusing to post to a non-Discord or internal URL for channel ${ch.id}`)
          return
        }
        if (!(await isAttestedPrivate(ch.id, url))) {
          console.warn(`[notifications] Channel ${ch.id} is not attested private; not posting`)
          return
        }
        // Until D9 creates DiscordChannel rows, one placeholder row per webhook carries the dedup records.
        const dc = a.dedupKey ? await prisma.discordChannel.upsert({
          where: { purposeKey: `path-b:${ch.id}` }, update: {},
          create: { discordChannelId: `webhook:${ch.id}`, purposeKey: `path-b:${ch.id}`, name: 'Alerts webhook (path B)', direction: 'egress' },
        }) : null
        const key = dc && a.dedupKey ? { dedupKey_channelId: { dedupKey: a.dedupKey, channelId: dc.id } } : null
        const prior = key ? await prisma.discordAlertMessage.findUnique({ where: key }) : null
        if (dropped) {
          if (dc && a.dedupKey && !prior) await prisma.discordAlertMessage.create({ data: { dedupKey: a.dedupKey, channelId: dc.id, outcome: 'dropped_quiet_hours', severity: Math.round(sev) } })
          return
        }
        const sent = prior?.outcome === 'sent'
        // Ping on the first post, and again only when severity rises across the threshold (§4.6).
        const ping = mentionable && threshold !== null && sev >= threshold && (!sent || (prior.severity ?? 0) < threshold)
        const payload = buildAlertPayload({ title: a.title, body: a.body, severity: sev, band, source: a.source, link }, new Date(), ping ? roleId! : undefined)
        const res = await postDiscordWebhook(url, payload)
        if (!res.ok) { console.warn(`[notifications] Discord delivery failed for channel ${ch.id}: ${res.error}`); return }
        if (key && dc && a.dedupKey) {
          const data = { messageId: null, outcome: 'sent', severity: Math.round(sev) }
          await prisma.discordAlertMessage.upsert({ where: key, update: data, create: { dedupKey: a.dedupKey, channelId: dc.id, ...data } })
        }
      }))
    } catch (e) {
      console.error('[notifications] Discord dispatch error:', e)
    }
  },
}
