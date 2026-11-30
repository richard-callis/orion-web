import { describe, it, expect, vi, beforeEach } from 'vitest'
import seed from '../../../prisma/seed/discord-settings.json'

const ROLE = '111111111111111111'
const URL1 = 'https://discord.com/api/webhooks/000/example'
type Row = { dedupKey: string; channelId: string; outcome: string; severity: number | null; messageId?: string | null }
type Where = { dedupKey_channelId: { dedupKey: string; channelId: string } }
const h = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  rows: [] as Row[],
  dcs: new Map<string, { id: string; purposeKey: string }>(),
  channels: [] as { id: string; type: string; events: string; minSeverity: number | null; webhookUrl: string }[],
  attested: new Set<string>(),
  realCache: false,
  fail: { dcFind: 0, dcCreateP2002: 0 },
  post: vi.fn(async (_u: string, _p: object, _o?: object): Promise<{ ok: boolean; id?: string; error?: string }> => ({ ok: true, id: '555' })),
}))
const p2002 = () => Object.assign(new Error('unique'), { code: 'P2002' })
const same = (r: Row, k: { dedupKey: string; channelId: string }) => r.dedupKey === k.dedupKey && r.channelId === k.channelId
vi.mock('@/lib/db', () => ({
  prisma: {
    notificationChannel: { findMany: async () => h.channels },
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (h.store.has(where.key) ? { value: h.store.get(where.key) } : null),
      upsert: async ({ where, update, create }: { where: { key: string }; update: { value: unknown }; create: { value: unknown } }) => { h.store.set(where.key, h.store.has(where.key) ? update.value : create.value) },
    },
    discordChannel: {
      findUnique: async ({ where }: { where: { purposeKey: string } }) => {
        if (h.fail.dcFind > 0) { h.fail.dcFind--; throw new Error('db down') }
        return h.dcs.get(where.purposeKey) ?? null
      },
      create: async ({ data }: { data: { purposeKey: string } }) => {
        if (h.fail.dcCreateP2002 > 0) { h.fail.dcCreateP2002--; h.dcs.set(data.purposeKey, { id: `dc-${data.purposeKey}`, purposeKey: data.purposeKey }); throw p2002() }
        if (h.dcs.has(data.purposeKey)) throw p2002()
        const dc = { id: `dc-${data.purposeKey}`, purposeKey: data.purposeKey }
        h.dcs.set(data.purposeKey, dc)
        return dc
      },
    },
    discordAlertMessage: {
      findUnique: async ({ where }: { where: Where }) => h.rows.find(r => same(r, where.dedupKey_channelId)) ?? null,
      create: async ({ data }: { data: Row }) => {
        if (h.rows.some(r => same(r, data))) throw p2002()
        h.rows.push({ messageId: null, ...data })
      },
      update: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const r = h.rows.find(x => same(x, where.dedupKey_channelId))
        if (!r) throw new Error('not found')
        Object.assign(r, data)
      },
      updateMany: async ({ where, data }: { where: { dedupKey: string; channelId: string; outcome: string; severity?: { lt: number } }; data: Partial<Row> }) => {
        const rs = h.rows.filter(r => same(r, where) && r.outcome === where.outcome && (!where.severity || (r.severity ?? 0) < where.severity.lt))
        rs.forEach(r => Object.assign(r, data))
        return { count: rs.length }
      },
      delete: async ({ where }: { where: Where }) => { h.rows = h.rows.filter(r => !same(r, where.dedupKey_channelId)) },
    },
  },
}))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/security/dco-config', () => ({ setConfigJson: vi.fn() }))
// Reads go through the real registry (validation on read); `cached: false` unless a test wants the cache and revision logic.
vi.mock('@/lib/settings-registry', async orig => {
  const real = await orig<typeof import('@/lib/settings-registry')>()
  return { ...real, getSetting: (key: string) => real.getSetting(key, { cached: h.realCache }) }
})
vi.mock('@/lib/notification-secrets', () => ({ resolveWebhookUrl: async () => URL1, validateWebhookUrl: async () => null }))
vi.mock('@/lib/ssrf-guard', () => ({ isPrivateUrl: async () => false }))
vi.mock('./discord-attestation', async orig => ({ ...(await orig<typeof import('./discord-attestation')>()), isAttestedPrivate: async (id: string) => h.attested.has(id) }))
vi.mock('./discord-alert', async orig => ({ ...(await orig<typeof import('./discord-alert')>()), postDiscordWebhook: h.post }))

import { discordSink, type SinkAlert } from './discord-sink'
import { sendNotification, notifyIncidentLinked } from './notification-service'
import { changeSetting, getDef, validSetting } from '@/lib/settings-registry'

const def = (key: string) => structuredClone(seed.settings.find(d => d.key === key)!.default) as any
const tpl = () => def('discord.routes.defaults')
const set = (key: string, value: unknown) => h.store.set(key, value)
/** Medium posts to the alerts webhook too, for the tests that need a lower severity to post. */
const mediumToAlerts = () => { const t = tpl(); t.routes.Medium = 'alerts'; set('discord.routes.defaults', t); return t }
const channel = (id: string) => ({ id, type: 'discord', events: '["security_alert"]', minSeverity: null, webhookUrl: '****xmpl' })
const send = (severity: number, over: Partial<SinkAlert> = {}) => discordSink.send({ title: 't', body: 'b', source: 'dco', severity, quiet: false, ...over })
const sent = () => h.post.mock.calls.map(c => c[1] as { content?: string; allowed_mentions: { parse: string[]; roles?: string[] } })
const mention = { content: `<@&${ROLE}>`, allowed_mentions: { parse: [], roles: [ROLE] } }

beforeEach(() => {
  vi.clearAllMocks()
  h.store.clear(); h.rows = []; h.dcs.clear(); h.realCache = false; h.fail = { dcFind: 0, dcCreateP2002: 0 }
  for (const k of ['alerting.severityBands', 'discord.routes.defaults', 'discord.quietHours.bypassMinSeverity']) set(k, def(k))
  set('discord.config', { adminsRoleId: ROLE })
  h.channels = [channel('c1')]; h.attested = new Set(['c1'])
  h.post.mockImplementation(async () => ({ ok: true, id: '555' }))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('ping policy', () => {
  it('High and Critical post and mention exactly the admins role', async () => {
    await send(65); await send(95)
    expect(sent()).toHaveLength(2)
    for (const p of sent()) expect(p).toMatchObject(mention)
    expect(sent()[0].allowed_mentions.parse).toEqual([])
  })

  it('an incident-linked notification repeats the incident alert key, so it does not mention the admins again', async () => {
    await sendNotification({ title: 't', body: 'b', severity: 95, dedupKey: 'incident:i1' })
    await notifyIncidentLinked('i1', 'inv1', 'r', 95)
    expect(sent()).toHaveLength(2)
    expect(sent().filter(p => p.content === mention.content)).toHaveLength(1)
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
    set('discord.routes.defaults', t)
    await send(50)
    expect(sent()[1]).toMatchObject(mention)
  })

  it('ping role none posts without a mention', async () => {
    const t = tpl(); t.purposes.alerts.pingRole = null; set('discord.routes.defaults', t)
    await send(95)
    expect(sent()).toHaveLength(1)
    expect(sent()[0].content).toBeUndefined()
    expect(sent()[0].allowed_mentions).toEqual({ parse: [] })
  })

  it('no admins role id configured (or a malformed one) posts without a mention', async () => {
    h.store.delete('discord.config'); await send(95)
    set('discord.config', { adminsRoleId: '@everyone' }); await send(95)
    expect(sent().map(p => p.content)).toEqual([undefined, undefined])
  })

  it('until the route template is seeded nothing pings (safest state), though High still posts', async () => {
    h.store.delete('discord.routes.defaults')
    await send(95)
    expect(sent()).toHaveLength(1)
    expect(sent()[0].content).toBeUndefined()
    expect(sent()[0].allowed_mentions).toEqual({ parse: [] })
  })

  it('moving the High band from 60 to 70 makes a severity-65 event Medium: no mention', async () => {
    mediumToAlerts()
    await send(65)
    set('alerting.severityBands', { Critical: 80, High: 70, Medium: 40, Low: 20 })
    await send(65)
    expect(sent()[0]).toMatchObject(mention)
    expect(sent()[1].content).toBeUndefined()
  })

  it('a band change made through changeSetting applies on the next send, through the cache', async () => {
    mediumToAlerts()
    h.realCache = true
    await send(65)
    expect(sent()[0]).toMatchObject(mention)
    const r = await changeSetting('alerting.severityBands', { Critical: 80, High: 70, Medium: 40, Low: 20 }, { id: 'u1', role: 'admin' })
    expect(r.ok).toBe(true)
    await send(65)
    expect(sent()[1].content).toBeUndefined()
    const bad = await changeSetting('alerting.severityBands', { Critical: 80, High: 80, Medium: 40, Low: 20 }, { id: 'u1', role: 'admin' })
    expect(bad.ok).toBe(false)
  })

  it('an invalid stored value falls back to the seeded default', async () => {
    set('alerting.severityBands', { Critical: 10, High: 20, Medium: 30, Low: 40 })
    await send(65)
    expect(sent()[0]).toMatchObject(mention)
  })

  it('pings once per incident: a repeat does not, a rise across the threshold does', async () => {
    mediumToAlerts()
    await send(50, { dedupKey: 'k' }); await send(50, { dedupKey: 'k' }); await send(95, { dedupKey: 'k' }); await send(95, { dedupKey: 'k' })
    expect(sent().map(p => !!p.content)).toEqual([false, false, true, false])
    expect(h.rows).toEqual([expect.objectContaining({ outcome: 'sent', severity: 95 })])
  })

  it('two concurrent sends of one incident ping once', async () => {
    await Promise.all([send(95, { dedupKey: 'k' }), send(95, { dedupKey: 'k' })])
    expect(sent()).toHaveLength(2)
    expect(sent().filter(p => p.content)).toHaveLength(1)
  })

  it('stores the id of the posted message and asks Discord for it', async () => {
    await send(95, { dedupKey: 'k' })
    expect(h.rows).toEqual([expect.objectContaining({ outcome: 'sent', messageId: '555' })])
    expect(h.post.mock.calls[0][2]).toEqual({ wait: true })
  })

  it('a failed post releases the claim, so the retry still pings', async () => {
    h.post.mockResolvedValueOnce({ ok: false, error: 'Discord returned 500' })
    await send(95, { dedupKey: 'k' })
    expect(h.rows).toEqual([])
    await send(95, { dedupKey: 'k' })
    expect(sent()[1]).toMatchObject(mention)
  })
})

describe('quiet hours', () => {
  it('posts and pings High (default bypass); drops Medium and records it', async () => {
    mediumToAlerts()
    await send(65, { quiet: true }); await send(50, { quiet: true, dedupKey: 'm' })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject(mention)
    expect(h.rows).toEqual([expect.objectContaining({ dedupKey: 'm', outcome: 'dropped_quiet_hours', messageId: null })])
  })

  it('raising the bypass to Critical drops a High alert', async () => {
    set('discord.quietHours.bypassMinSeverity', 'Critical')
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

  it('urgent alerts are never dropped, and an urgent High alert pings', async () => {
    mediumToAlerts()
    await send(50, { quiet: true, urgent: true })
    expect(h.post).toHaveBeenCalledTimes(1)
    set('discord.quietHours.bypassMinSeverity', 'Critical')
    await send(65, { quiet: true, urgent: true })
    expect(sent()[1]).toMatchObject(mention)
  })

  it('a concurrent duplicate of the dropped record is ignored', async () => {
    mediumToAlerts()
    await Promise.all([send(50, { quiet: true, dedupKey: 'k' }), send(50, { quiet: true, dedupKey: 'k' })])
    expect(h.post).not.toHaveBeenCalled()
    expect(h.rows).toHaveLength(1)
  })
})

describe('bookkeeping errors', () => {
  it('a failing dedup lookup still posts the alert, with its ping', async () => {
    h.fail.dcFind = 1
    await send(95, { dedupKey: 'k' })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject(mention)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Discord dedup lookup failed for channel c1'))
  })

  it('a placeholder channel created concurrently (P2002) is re-read and used', async () => {
    h.fail.dcCreateP2002 = 1
    await send(95, { dedupKey: 'k' })
    expect(sent()).toHaveLength(1)
    expect(h.rows).toEqual([expect.objectContaining({ channelId: 'dc-path-b:c1', outcome: 'sent' })])
  })

  it('a rejected channel task is logged with the channel id', async () => {
    h.channels = [{ ...channel('c1'), events: '["security_alert"]' }]
    h.post.mockRejectedValueOnce(new Error('boom'))
    await send(95)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('delivery error for channel c1'))
  })
})

describe('private-channel attestation', () => {
  it('does not post, drop-record or ping while the channel is not attested, and warns once per channel', async () => {
    h.attested = new Set()
    await send(95, { dedupKey: 'k' }); await send(95, { dedupKey: 'k' })
    expect(h.post).not.toHaveBeenCalled()
    expect(h.rows).toEqual([])
    expect(h.dcs.size).toBe(0)
    expect(vi.mocked(console.warn).mock.calls.filter(c => String(c[0]).includes('not attested private'))).toHaveLength(1)
  })

  it('with two channels, only the attested one gets the post, and dedup is kept per channel', async () => {
    h.channels = [channel('c1'), channel('c2')]
    await send(95, { dedupKey: 'k' })
    expect(h.post).toHaveBeenCalledTimes(1)
    h.attested = new Set(['c1', 'c2'])
    await send(95, { dedupKey: 'k' })
    // c1 repeats (no ping); c2 is new for this dedupKey (pings)
    expect(sent().map(p => !!p.content)).toEqual([true, false, true])
    expect(h.rows.map(r => r.channelId).sort()).toEqual(['dc-path-b:c1', 'dc-path-b:c2'])
  })
})

describe('registry validation of the new settings', () => {
  it('accepts the seeded defaults and rejects bad values', () => {
    for (const k of ['alerting.severityBands', 'discord.routes.defaults', 'discord.quietHours.bypassMinSeverity']) expect(validSetting(getDef(k)!, getDef(k)!.default)).toBe(true)
    const bands = getDef('alerting.severityBands')!
    expect(validSetting(bands, { Critical: 80, High: 80, Medium: 40, Low: 20 })).toBe(false)
    expect(validSetting(bands, { Critical: 80, High: 60, Medium: 40 })).toBe(false)
    const rt = getDef('discord.routes.defaults')!
    const bad = (f: (t: any) => void) => { const t = tpl(); f(t); return validSetting(rt, t) }
    expect(bad(t => { t.purposes.alerts.pingRole = '@everyone' })).toBe(false)
    expect(bad(t => { t.purposes.alerts.pingRole = ROLE })).toBe(false)
    expect(bad(t => { t.purposes.alerts.pingRole = null })).toBe(true)
    expect(bad(t => { t.routes.Medium = 'ops' })).toBe(false) // no such purpose
    expect(bad(t => { t.extra = {} })).toBe(false)
    expect(validSetting(getDef('discord.quietHours.bypassMinSeverity')!, 'Urgent')).toBe(false)
  })
})
