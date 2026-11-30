/**
 * Notification service for SOC events.
 *
 * Channels (configurable in SecurityConfig):
 *  - ntfy topic push (primary — homelab native)
 *  - Slack webhook (optional)
 *  - Discord (discord-sink.ts): enabled NotificationChannel rows (type discord) subscribed to `security_alert`
 *    whose minSeverity <= the alert's severity, attested private; pings follow the route template's ping policy (default: High and Critical mention the admins role when discord.config.adminsRoleId is set)
 *
 * Respects quiet hours if configured in SystemSetting.
 */

import { getSetting } from '@/lib/settings-registry'
import { discordSink, type AlertSink } from './discord-sink'

// ── Types ────────────────────────────────────────────────────────────────────────

export interface NotificationPayload {
  title: string
  body: string
  priority?: number // 1-5, ntfy priority
  tags?: string[]
  actions?: string[]
  severity?: number // 0-100; derived from priority when omitted
  source?: string // e.g. 'correlator', 'dco' (shown in Discord)
  link?: string // path inside Orion, e.g. /security/incidents/<id>
  summary?: string // policy-safe text for Discord (alert-level data only, §7.3); `body` is never sent there
  dedupKey?: string // the alert's identity: repeats do not ping again unless severity rises across the ping threshold
}

const PRIORITY_SEVERITY: Record<number, number> = { 1: 10, 2: 25, 3: 50, 4: 75, 5: 95 }

// ── Quiet hours ──────────────────────────────────────────────────────────────────

/**
 * Check if the current time falls within quiet hours.
 * Quiet hours are the registry setting 'socQuietHours' (read validated, with the seeded default as fallback):
 * { start: '23:00', end: '07:00', enabled: true }
 */
async function isQuietHours(): Promise<boolean> {
  try {
    const config = await getSetting<{ start: string; end: string; enabled: boolean }>('socQuietHours')
    if (!config.enabled) return false

    const now = new Date()
    const currentMinutes = now.getHours() * 60 + now.getMinutes()

    const [startH, startM] = config.start.split(':').map(Number)
    const [endH, endM] = config.end.split(':').map(Number)
    const startMinutes = startH * 60 + startM
    const endMinutes = endH * 60 + endM

    if (startMinutes > endMinutes) {
      // Wraps midnight (e.g. 23:00 → 07:00)
      return currentMinutes >= startMinutes || currentMinutes <= endMinutes
    }
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes
  } catch {
    return false
  }
}

// ── ntfy ─────────────────────────────────────────────────────────────────────────

async function sendNtfy(payload: NotificationPayload): Promise<boolean> {
  const url = process.env.NTFY_URL
  const topic = process.env.NTFY_TOPIC ?? 'orion-soc'

  if (!url) return false

  try {
    const res = await fetch(`${url}/${topic}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        Title: payload.title,
        Priority: String(payload.priority ?? 3),
        ...(payload.tags ? { Tags: payload.tags.join(',') } : {}),
        ...(payload.actions ? { 'Actions': payload.actions.join(',') } : {}),
      },
      body: payload.body,
    })
    return res.ok
  } catch {
    return false
  }
}

// ── Slack ──────────────────────────────────────────────────────────────────────

async function sendSlack(payload: NotificationPayload): Promise<boolean> {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL
  if (!webhookUrl) return false

  try {
    const emojiMap: Record<number, string> = {
      1: ':red_circle:', 2: ':orange_circle:', 3: ':yellow_circle:',
      4: ':blue_circle:', 5: ':large_blue_circle:',
    }

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `${emojiMap[payload.priority ?? 3] || ':large_blue_circle:'} ${payload.title}`,
        attachments: [{ color: '#36a64f', text: payload.body }],
      }),
    })
    return res.ok
  } catch {
    return false
  }
}

// ── Send notification ──────────────────────────────────────────────────────────

/**
 * Send a notification via all configured channels.
 * Respects quiet hours (ntfy and Slack silent unless priority >= 4; Discord per `discord.quietHours.bypassMinSeverity`).
 * Resolves once every channel has finished (Discord can take ~30 s with a 429 retry), so callers on
 * a hot path (the correlator loop) must not await it: use `void sendNotification(...)`. Never rejects.
 */
export async function sendNotification(
  payload: NotificationPayload,
  options: { urgent?: boolean } = {},
  sink: AlertSink = discordSink,
): Promise<void> {
  const quiet = await isQuietHours()
  const suppressed = quiet && !options.urgent && (payload.priority ?? 3) < 4
  const severity = payload.severity ?? PRIORITY_SEVERITY[payload.priority ?? 3] ?? 50

  await Promise.allSettled([
    suppressed ? undefined : sendNtfy(payload),
    suppressed ? undefined : sendSlack(payload),
    sink.send({ title: payload.title, body: payload.summary ?? 'Open in Orion for details.', severity, source: payload.source ?? 'orion-soc', link: payload.link, dedupKey: payload.dedupKey, quiet, urgent: options.urgent }),
  ])
}

// ── Trigger events (§1.8) ──────────────────────────────────────────────────────

/**
 * New incident auto-linked to open investigation (Warden)
 */
export async function notifyIncidentLinked(
  incidentId: string,
  investigationId: string,
  reason: string,
  severity?: number,
): Promise<void> {
  await sendNotification({
    title: `Incident auto-linked to investigation`,
    severity,
    body: `Incident ${incidentId.slice(0, 8)} linked to investigation ${investigationId.slice(0, 8)}\nReason: ${reason}`,
    priority: 3,
    tags: ['link'],
    source: 'correlator',
    link: `/security/incidents/${incidentId}`,
    dedupKey: `incident:${incidentId}`, // the incident was already alerted under this key (correlator): a repeat, so no second ping
  })
}

/**
 * Investigation status transition (any)
 */
export async function notifyStatusChanged(
  investigationId: string,
  from: string,
  to: string,
  actor: string,
): Promise<void> {
  await sendNotification({
    title: `Investigation: ${from} → ${to}`,
    body: `Investigation ${investigationId.slice(0, 8)} status changed from ${from} to ${to} by ${actor}`,
    priority: to === 'active' ? 4 : 3,
    severity: 30, // Low under the default bands: not posted to Discord, so no ping (ntfy/Slack use priority)
    tags: ['status'],
    link: `/security/investigations/${investigationId}`,
  })
}

/**
 * High-confidence observable added with verdict: malicious
 */
export async function notifyMaliciousObservable(
  investigationId: string,
  observable: string,
  category: string,
  confidence: number,
): Promise<void> {
  await sendNotification({
    title: `🚨 Malicious observable detected`,
    body: `${category}: ${observable} (confidence: ${confidence}%)\nInvestigation: ${investigationId.slice(0, 8)}`,
    priority: 5,
    tags: ['warning', 'malware'],
    link: `/security/investigations/${investigationId}`,
    dedupKey: `observable:${investigationId}:${observable}`,
  }, { urgent: true })
}

/**
 * New note added by Warden to an investigation
 */
export async function notifyWardenNote(
  investigationId: string,
  content: string,
): Promise<void> {
  await sendNotification({
    title: `Warden note on investigation`,
    body: `Investigation ${investigationId.slice(0, 8)}: ${content.slice(0, 200)}`,
    priority: 3,
    tags: ['memo'],
    link: `/security/investigations/${investigationId}`,
  })
}
