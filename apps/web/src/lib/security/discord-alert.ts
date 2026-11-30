/** Discord delivery for SOC/DCO alerts: embed formatting and a never-throwing webhook POST. */

const TITLE_MAX = 256
const DESC_MAX = 4096
const TIMEOUT_MS = 10_000

export interface DiscordAlert {
  title: string
  body: string
  severity: number // 0-100
  band?: string // configured band name (alerting.severityBands); colours and labels the embed
  source: string
  link?: string // absolute URL to the alert in Orion
  test?: boolean // a test post: green, no severity field
}

export function severityColor(sev: number): number {
  if (sev >= 90) return 0xed4245 // critical
  if (sev >= 70) return 0xe67e22 // high
  if (sev >= 40) return 0xfee75c // medium
  return 0x5865f2 // low / info
}

const BAND_COLOR: Record<string, number> = { Critical: 0xed4245, High: 0xe67e22, Medium: 0xfee75c, Low: 0x5865f2, Info: 0x5865f2 }

function severityLabel(sev: number, band?: string): string {
  if (band && band in BAND_COLOR) return band
  return sev >= 90 ? 'Critical' : sev >= 70 ? 'High' : sev >= 40 ? 'Medium' : 'Low'
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + '…'
}

/**
 * Embed payload within Discord limits (title 256, description 4096; with the capped fields the embed
 * stays under the 6000 total). Mentions are disabled, except exactly one role id (§4.6): the caller's, never derived
 * from alert text, and only if it is a bare snowflake.
 */
export function buildAlertPayload(a: DiscordAlert, now: Date = new Date(), pingRoleId?: string): object {
  const title = truncate(a.title, TITLE_MAX)
  const fields = [
    ...(a.test ? [] : [{ name: 'Severity', value: `${severityLabel(a.severity, a.band)} (${Math.round(a.severity)}/100)`, inline: true }]),
    { name: 'Source', value: truncate(a.source, 200) || 'orion', inline: true },
  ]
  const description = truncate(a.body, DESC_MAX)
  const ping = pingRoleId && /^\d{17,20}$/.test(pingRoleId) ? pingRoleId : null
  return {
    ...(ping && { content: `<@&${ping}>` }),
    allowed_mentions: { parse: [], ...(ping && { roles: [ping] }) },
    embeds: [{
      title,
      description,
      color: a.test ? 0x57f287 : (a.band && BAND_COLOR[a.band]) || severityColor(a.severity),
      fields,
      timestamp: now.toISOString(),
      ...(a.link && /^https?:\/\//i.test(a.link) ? { url: a.link } : {}),
    }],
  }
}

/**
 * POST to a Discord webhook; one retry after a 429 (retry_after). Never throws.
 * With `wait`, Discord answers with the created message and its id is returned.
 */
export async function postDiscordWebhook(url: string, payload: object, opts: { wait?: boolean } = {}): Promise<{ ok: boolean; id?: string; error?: string }> {
  const target = opts.wait ? `${url}${url.includes('?') ? '&' : '?'}wait=true` : url
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (res.ok) {
        if (!opts.wait) return { ok: true }
        const msg = await res.json().catch(() => null) as { id?: unknown } | null
        return { ok: true, ...(typeof msg?.id === 'string' && /^\d{1,25}$/.test(msg.id) && { id: msg.id }) }
      }
      if (res.status === 429 && attempt === 0) {
        const body = await res.json().catch(() => ({})) as { retry_after?: number }
        const wait = Number(body.retry_after ?? res.headers.get('retry-after') ?? 1)
        await new Promise(r => setTimeout(r, Math.min(Math.max(wait, 0), 10) * 1000))
        continue
      }
      return { ok: false, error: `Discord returned ${res.status}` }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { ok: false, error: msg.split(url).join('[webhook]').replace(/webhooks\/\d+\/[\w-]+/g, 'webhooks/[redacted]') }
    }
  }
  return { ok: false, error: 'Discord rate limited the request' }
}
