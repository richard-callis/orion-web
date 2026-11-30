import { describe, it, expect, vi, afterEach } from 'vitest'
import { buildAlertPayload, postDiscordWebhook, severityColor } from './discord-alert'

type Embed = { title: string; description: string; color: number; url?: string; fields: { name: string; value: string }[]; timestamp: string }
const embedOf = (p: object) => (p as { embeds: Embed[] }).embeds[0]

afterEach(() => vi.unstubAllGlobals())

describe('buildAlertPayload', () => {
  const now = new Date('2026-01-01T00:00:00Z')
  const alert = { title: 'Vault sealed', body: 'Vault is sealed', severity: 95, source: 'dco', link: 'https://orion.example.com/security' }

  it('builds an embed with severity, source, time and link', () => {
    const p = buildAlertPayload(alert, now)
    const e = embedOf(p)
    expect(e.title).toBe('Vault sealed')
    expect(e.color).toBe(0xed4245)
    expect(e.url).toBe(alert.link)
    expect(e.timestamp).toBe('2026-01-01T00:00:00.000Z')
    expect(e.fields).toEqual([
      expect.objectContaining({ name: 'Severity', value: 'Critical (95/100)' }),
      expect.objectContaining({ name: 'Source', value: 'dco' }),
    ])
  })

  it('never allows mentions and omits url without a link', () => {
    const p = buildAlertPayload({ ...alert, link: undefined, body: '@everyone <@&123>' }, now)
    expect((p as { allowed_mentions: unknown }).allowed_mentions).toEqual({ parse: [] })
    expect(embedOf(p).url).toBeUndefined()
  })

  it('truncates to Discord limits (title 256, description 4096, total 6000 incl. a long title and source)', () => {
    const e = embedOf(buildAlertPayload({ ...alert, title: 'T'.repeat(500), body: 'B'.repeat(9000), source: 'S'.repeat(500) }, now))
    expect(e.title).toHaveLength(256)
    expect(e.description.length).toBeLessThanOrEqual(4096)
    const total = e.title.length + e.description.length + e.fields.reduce((n, f) => n + f.name.length + f.value.length, 0)
    expect(total).toBeLessThanOrEqual(6000)
    expect(e.description.endsWith('…')).toBe(true)
  })

  it('mentions exactly one role id when given, and never one that is not a bare snowflake', () => {
    const role = '111111111111111111'
    const p = buildAlertPayload(alert, now, role) as { content: string; allowed_mentions: unknown }
    expect(p.allowed_mentions).toEqual({ parse: [], roles: [role] })
    expect(p.content).toBe(`<@&${role}>`)
    for (const bad of ['@everyone', '<@&111111111111111111>', '1']) {
      const q = buildAlertPayload({ ...alert, body: '@here' }, now, bad) as { content?: string; allowed_mentions: unknown }
      expect(q.allowed_mentions).toEqual({ parse: [] })
      expect(q.content).toBeUndefined()
    }
  })

  it('colours and labels by the configured band name', () => {
    const e = embedOf(buildAlertPayload({ ...alert, severity: 65, band: 'Medium' }, now))
    expect(e.color).toBe(0xfee75c)
    expect(e.fields[0].value).toBe('Medium (65/100)')
  })

  it('omits url when the link is not an http(s) URL', () => {
    expect(embedOf(buildAlertPayload({ ...alert, link: 'orion.example.com/security' }, now)).url).toBeUndefined()
  })

  it('builds a green test embed without a severity field', () => {
    const e = embedOf(buildAlertPayload({ ...alert, test: true }, now))
    expect(e.color).toBe(0x57f287)
    expect(e.fields.map(f => f.name)).toEqual(['Source'])
  })

  it('colors by severity band', () => {
    expect([95, 75, 50, 10].map(severityColor)).toEqual([0xed4245, 0xe67e22, 0xfee75c, 0x5865f2])
  })
})

describe('postDiscordWebhook', () => {
  it('never puts the webhook URL or token in an error', async () => {
    const url = 'https://discord.com/api/webhooks/000/example'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`connect failed for ${url}/ and webhooks/000/example`)))
    const r = await postDiscordWebhook(url, {})
    expect(r.ok).toBe(false)
    expect(r.error).not.toContain('example')
  })

  const res = (status: number, body: object = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status })

  it('retries once after a 429 and then succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(res(429, { retry_after: 0 })).mockResolvedValueOnce(res(204))
    vi.stubGlobal('fetch', fetchMock)
    expect(await postDiscordWebhook('https://discord.com/api/webhooks/1/x', {})).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('with wait, asks Discord for the message and returns its id; the URL stays out of errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(200, { id: '123456789' }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await postDiscordWebhook('https://discord.com/api/webhooks/1/x', {}, { wait: true })).toEqual({ ok: true, id: '123456789' })
    expect(fetchMock.mock.calls[0][0]).toBe('https://discord.com/api/webhooks/1/x?wait=true')
    const url = 'https://discord.com/api/webhooks/000/example'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`failed ${url}?wait=true`)))
    expect((await postDiscordWebhook(url, {}, { wait: true })).error).not.toContain('example')
  })

  it('gives up after a second 429 without throwing', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => res(429, { retry_after: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await postDiscordWebhook('https://discord.com/api/webhooks/1/x', {})).ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('uses a 10 s timeout, no redirects, and swallows network errors', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.fn().mockRejectedValue(new Error('boom'))
    vi.stubGlobal('fetch', fetchMock)
    expect(await postDiscordWebhook('https://discord.com/api/webhooks/1/x', {})).toEqual({ ok: false, error: 'boom' })
    expect(timeout).toHaveBeenCalledWith(10_000)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    timeout.mockRestore()
  })
})
