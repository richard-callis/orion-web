import { describe, it, expect, vi, beforeEach } from 'vitest'
import seed from '../../../prisma/seed/discord-settings.json'

const ROLE = '111111111111111111'
const URL1 = 'https://discord.com/api/webhooks/000/example'
type Row = { dedupKey: string; channelId: string; outcome: string; severity: number; messageId: null }
const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  rows: [] as Row[],
  config: null as unknown,
  attested: true,
  post: vi.fn(async (_u: string, _p: object) => ({ ok: true })),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    notificationChannel: { findMany: async () => [{ id: 'c1', type: 'discord', events: '["security_alert"]', minSeverity: null, webhookUrl: '****xmpl' }] },
    systemSetting: { findUnique: async () => (h.config ? { value: h.config } : null) },
    discordChannel: { upsert: async () => ({ id: 'dc1' }) },
    discordAlertMessage: {
      findUnique: async ({ where }: { where: { dedupKey_channelId: { dedupKey: string } } }) => h.rows.find(r => r.dedupKey === where.dedupKey_channelId.dedupKey) ?? null,
      create: async ({ data }: { data: Row }) => { h.rows.push(data) },
      upsert: async ({ where, update, create }: { where: { dedupKey_channelId: { dedupKey: string } }; update: object; create: Row }) => {
        const r = h.rows.find(x => x.dedupKey === where.dedupKey_channelId.dedupKey)
        if (r) Object.assign(r, update); else h.rows.push(create)
      },
    },
  },
}))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/security/dco-config', () => ({ setConfigJson: vi.fn() }))
vi.mock('@/lib/settings-registry', async orig => ({
  ...(await orig<typeof import('@/lib/settings-registry')>()),
  getSetting: async (key: string) => (key in h.settings ? h.settings[key] : (seed.settings.find(d => d.key === key)!.default)),
}))
vi.mock('@/lib/notification-secrets', () => ({ resolveWebhookUrl: async () => URL1, validateWebhookUrl: async () => null }))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: async () => false }))
vi.mock('./discord-attestation', () => ({ isAttestedPrivate: async () => h.attested }))
vi.mock('./discord-alert', async orig => ({ ...(await orig<typeof import('./discord-alert')>()), postDiscordWebhook: h.post }))

import { discordSink, type SinkAlert } from './discord-sink'
import { getDef, validSetting } from '@/lib/settings-registry'

const tpl = () => structuredClone(seed.settings.find(d => d.key === 'discord.routes.defaults')!.default) as any
/** Medium posts to the alerts webhook too, for the tests that need a lower severity to post. */
const mediumToAlerts = () => { const t = tpl(); t.routes.Medium = 'alerts'; h.settings['discord.routes.defaults'] = t; return t }
const send = (severity: number, over: Partial<SinkAlert> = {}) => discordSink.send({ title: 't', body: 'b', source: 'dco', severity, quiet: false, ...over })
const sent = () => h.post.mock.calls.map(c => c[1] as { content?: string; allowed_mentions: { parse: string[]; roles?: string[] } })
const mention = { content: `<@&${ROLE}>`, allowed_mentions: { parse: [], roles: [ROLE] } }

beforeEach(() => { vi.clearAllMocks(); h.settings = {}; h.rows = []; h.config = { adminsRoleId: ROLE }; h.attested = true })

describe('ping policy', () => {
  it('High and Critical post and mention exactly the admins role', async () => {
    await send(65); await send(95)
    expect(sent()).toHaveLength(2)
    for (const p of sent()) expect(p).toMatchObject(mention)
    expect(sent()[0].allowed_mentions.parse).toEqual([])
  })

  it('a Medium alert whose purpose is events goes to ntfy only', async () => {
    await send(50)
    expect(h.post).not.toHaveBeenCalled()
  })

  it('lowering the ping threshold to Medium makes the next Medium alert mention', async () => {
    const t = mediumToAlerts()
    await send(50)
    expect(sent()[0].content).toBeUndefined()
    t.purposes.alerts.pingMinSeverity = 'Medium'
    await send(50)
    expect(sent()[1]).toMatchObject(mention)
  })

  it('ping role none posts without a mention', async () => {
    const t = tpl(); t.purposes.alerts.pingRole = null; h.settings['discord.routes.defaults'] = t
    await send(95)
    expect(sent()).toHaveLength(1)
    expect(sent()[0].content).toBeUndefined()
    expect(sent()[0].allowed_mentions).toEqual({ parse: [] })
  })

  it('no admins role id configured (or a malformed one) posts without a mention', async () => {
    h.config = null; await send(95)
    h.config = { adminsRoleId: '@everyone' }; await send(95)
    expect(sent().map(p => p.content)).toEqual([undefined, undefined])
  })

  it('moving the High band from 60 to 70 makes a severity-65 event Medium: no mention', async () => {
    mediumToAlerts()
    await send(65)
    h.settings['alerting.severityBands'] = { Critical: 80, High: 70, Medium: 40, Low: 20 }
    await send(65)
    expect(sent()[0]).toMatchObject(mention)
    expect(sent()[1].content).toBeUndefined()
  })

  it('pings once per incident: a repeat does not, a rise across the threshold does', async () => {
    mediumToAlerts()
    await send(50, { dedupKey: 'k' }); await send(50, { dedupKey: 'k' }); await send(95, { dedupKey: 'k' }); await send(95, { dedupKey: 'k' })
    expect(sent().map(p => !!p.content)).toEqual([false, false, true, false])
    expect(h.rows).toEqual([expect.objectContaining({ outcome: 'sent', severity: 95 })])
  })
})

describe('quiet hours', () => {
  it('posts and pings High (default bypass); drops Medium and records it', async () => {
    mediumToAlerts()
    await send(65, { quiet: true }); await send(50, { quiet: true, dedupKey: 'm' })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject(mention)
    expect(h.rows).toEqual([expect.objectContaining({ dedupKey: 'm', outcome: 'dropped_quiet_hours' })])
  })

  it('raising the bypass to Critical drops a High alert', async () => {
    h.settings['discord.quietHours.bypassMinSeverity'] = 'Critical'
    await send(65, { quiet: true })
    expect(h.post).not.toHaveBeenCalled()
  })

  it('a Medium dropped in quiet hours posts and pings when the dedupKey repeats at Critical', async () => {
    mediumToAlerts()
    await send(50, { quiet: true, dedupKey: 'k' })
    expect(h.post).not.toHaveBeenCalled()
    await send(95, { quiet: true, dedupKey: 'k' })
    expect(sent()[0]).toMatchObject(mention)
    expect(h.rows).toEqual([expect.objectContaining({ outcome: 'sent', severity: 95 })])
  })

  it('urgent alerts are never dropped', async () => {
    mediumToAlerts()
    await send(50, { quiet: true, urgent: true })
    expect(h.post).toHaveBeenCalledTimes(1)
  })
})

describe('private-channel attestation', () => {
  it('does not post, drop-record or ping while the channel is not attested', async () => {
    h.attested = false
    await send(95, { dedupKey: 'k' })
    expect(h.post).not.toHaveBeenCalled()
    expect(h.rows).toEqual([])
  })
})

describe('registry validation of the new settings', () => {
  it('accepts the seeded defaults and rejects bad values', () => {
    for (const k of ['alerting.severityBands', 'discord.routes.defaults', 'discord.quietHours.bypassMinSeverity']) expect(validSetting(getDef(k)!, getDef(k)!.default)).toBe(true)
    const bands = getDef('alerting.severityBands')!
    expect(validSetting(bands, { Critical: 80, High: 80, Medium: 40, Low: 20 })).toBe(false)
    expect(validSetting(bands, { Critical: 80, High: 60, Medium: 40 })).toBe(false)
    const t = tpl(); t.purposes.alerts.pingRole = '@everyone'
    expect(validSetting(getDef('discord.routes.defaults')!, t)).toBe(false)
    expect(validSetting(getDef('discord.quietHours.bypassMinSeverity')!, 'Urgent')).toBe(false)
  })
})
