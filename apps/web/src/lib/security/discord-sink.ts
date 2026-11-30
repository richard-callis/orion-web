/**
 * Alert sink for SOC/DCO alerts (docs/design/discord-integration.md §4.6, §10.1, slice D1; path B, webhook only).
 * Severity bands, the route template and the quiet-hours bypass are registry settings, read on every send.
 */
import { prisma } from '@/lib/db'
import { BANDS, getSetting, hasSettingRow, type Band } from '@/lib/settings-registry'
import { resolveWebhookUrl, validateWebhookUrl } from '@/lib/notification-secrets'
import { isPrivateUrl } from '@/lib/ssrf-guard'
import { buildAlertPayload, postDiscordWebhook } from './discord-alert'
import { isAttestedPrivate, PATH_B_PURPOSE_PREFIX } from './discord-attestation'

export { PATH_B_PURPOSE_PREFIX }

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
const isP2002 = (e: unknown) => (e as { code?: unknown } | null)?.code === 'P2002'
const warnedUnattested = new Set<string>() // channel ids already warned about, once per process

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
      const [bands, tpl, bypass, roleId, seeded] = await Promise.all([
        getSetting<Bands>('alerting.severityBands'), getSetting<Template>('discord.routes.defaults'),
        getSetting<Band>('discord.quietHours.bypassMinSeverity'), adminsRoleId(), hasSettingRow('discord.routes.defaults'),
      ])
      const sev = a.severity
      const band = bandOf(sev, bands)
      const purpose = tpl.routes[band]
      if (purpose !== PATH_B_PURPOSE) return // ntfy only
      const policy = seeded ? tpl.purposes[purpose] : undefined // route template not seeded yet: safest state, no pings (§10.1)
      const threshold = policy?.pingMinSeverity ? floorOf(policy.pingMinSeverity, bands) : null
      const mentionable = !!roleId && (policy?.pingRole === 'orion-admins' || policy?.pingRole === roleId)
      const base = (process.env.ORION_PUBLIC_URL || process.env.NEXTAUTH_URL || '').replace(/\/$/, '')
      const link = base ? `${base}${a.link ?? '/security'}` : undefined
      const dropped = a.quiet && !a.urgent && sev < floorOf(bypass, bands)

      const results = await Promise.allSettled(channels.map(async ch => {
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
          if (!warnedUnattested.has(ch.id)) { warnedUnattested.add(ch.id); console.warn(`[notifications] Channel ${ch.id} is not attested private; not posting`) }
          return
        }
        warnedUnattested.delete(ch.id)
        const dedupKey = a.dedupKey
        const severity = Math.round(sev)
        // Until D9 creates DiscordChannel rows, one placeholder row per webhook carries the dedup records. A bookkeeping
        // failure never costs the alert: it posts, with its ping, as if nothing had been recorded.
        let key: { dedupKey_channelId: { dedupKey: string; channelId: string } } | null = null
        let prior: { outcome: string; severity: number | null } | null = null
        let created = false
        let claimed = true // this send owns the ping (§4.6, once per incident)
        if (dedupKey) {
          try {
            const purposeKey = `${PATH_B_PURPOSE_PREFIX}${ch.id}`
            let dc = await prisma.discordChannel.findUnique({ where: { purposeKey } })
            if (!dc) {
              try { dc = await prisma.discordChannel.create({ data: { discordChannelId: `webhook:${ch.id}`, purposeKey, name: 'Alerts webhook (path B)', direction: 'egress' } }) } catch (e) {
                if (!isP2002(e)) throw e
                dc = await prisma.discordChannel.findUnique({ where: { purposeKey } })
              }
            }
            if (dc) {
              key = { dedupKey_channelId: { dedupKey, channelId: dc.id } }
              prior = await prisma.discordAlertMessage.findUnique({ where: key })
              if (dropped) {
                if (!prior) { try { await prisma.discordAlertMessage.create({ data: { dedupKey, channelId: dc.id, outcome: 'dropped_quiet_hours', severity } }) } catch (e) { if (!isP2002(e)) throw e } }
                return
              }
              // Claim the post before sending, so two concurrent sends of one incident do not both ping.
              const where = { dedupKey, channelId: dc.id }
              if (!prior) {
                try { await prisma.discordAlertMessage.create({ data: { ...where, outcome: 'sent', severity } }); created = true } catch (e) { if (!isP2002(e)) throw e; claimed = false }
              } else if (prior.outcome !== 'sent') {
                claimed = (await prisma.discordAlertMessage.updateMany({ where: { ...where, outcome: prior.outcome }, data: { outcome: 'sent', severity } })).count > 0
              } else if (threshold !== null && sev >= threshold && (prior.severity ?? 0) < threshold) {
                claimed = (await prisma.discordAlertMessage.updateMany({ where: { ...where, outcome: 'sent', severity: { lt: threshold } }, data: { severity } })).count > 0
              } else claimed = false
            }
          } catch {
            console.warn(`[notifications] Discord dedup lookup failed for channel ${ch.id}`)
            key = null; prior = null; created = false; claimed = true
            if (dropped) return
          }
        } else if (dropped) return
        const ping = mentionable && threshold !== null && sev >= threshold && claimed
        const payload = buildAlertPayload({ title: a.title, body: a.body, severity: sev, band, source: a.source, link }, new Date(), ping ? roleId! : undefined)
        const res = await postDiscordWebhook(url, payload, { wait: true })
        if (!res.ok) {
          console.warn(`[notifications] Discord delivery failed for channel ${ch.id}: ${res.error}`)
          if (key) { // release the claim so a retry can ping
            try {
              if (created) await prisma.discordAlertMessage.delete({ where: key })
              else if (prior && claimed) await prisma.discordAlertMessage.update({ where: key, data: { outcome: prior.outcome, severity: prior.severity } })
            } catch { console.warn(`[notifications] Discord dedup record not released for channel ${ch.id}`) }
          }
          return
        }
        if (key && dedupKey) {
          // A repeat posts a new message for now; D11 edits the stored message in place (§2.3).
          try { await prisma.discordAlertMessage.update({ where: key, data: { outcome: 'sent', severity, ...(res.id && { messageId: res.id }) } }) } catch { console.warn(`[notifications] Discord dedup record not updated for channel ${ch.id}`) }
        }
      }))
      results.forEach((r, i) => { if (r.status === 'rejected') console.warn(`[notifications] Discord delivery error for channel ${channels[i].id}`) })
    } catch (e) {
      console.error('[notifications] Discord dispatch error:', e)
    }
  },
}
