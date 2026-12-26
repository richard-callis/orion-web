import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ cursor: null as string | null, events: new Map<string, any>(), gaps: [] as any[] }))
vi.mock('@/worker/state', () => ({ isStopping: () => false }))
vi.mock('@/lib/db', () => ({ prisma: {
  dispatcherCursor: {
    findUnique: async () => h.cursor === null ? null : { cursor: h.cursor },
    upsert: async ({ update }: any) => { h.cursor = update.cursor },
  },
  dispatcherEvent: { createMany: async ({ data }: any) => { for (const r of data) { const k = `${r.stream}:${r.seq}`; if (!h.events.has(k)) h.events.set(k, r) } } },
  dispatcherGap: { createMany: async ({ data }: any) => { h.gaps.push(...data) } },
  $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
} }))

const TOKEN = 'observer-secret'
const fetchMock = vi.fn()
let run: () => Promise<void>

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
const replies = (...all: Response[]) => all.forEach(r => fetchMock.mockResolvedValueOnce(r))
const ev = (seq: number, extra: object = {}) => ({ seq, at: '2026-12-01T00:00:00Z', task_id: 't1', repo: 'o/r', branch: 'b', profile: 'p', kind: 'log', text: 'hi', ...extra })
const asked = () => fetchMock.mock.calls.map(c => new URL(c[0]).searchParams.get('cursor'))
const errors = () => vi.mocked(console.error).mock.calls.join('\n')

beforeEach(async () => {
  h.cursor = null; h.events.clear(); h.gaps = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://dispatcher.example.com/')
  vi.stubEnv('DISPATCHER_EVENTS_TOKEN', TOKEN)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.resetModules() // fresh backoff state
  run = (await import('./dispatcher-events')).runDispatcherEvents
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('dispatcher event ingester', () => {
  it('does nothing and says nothing when unconfigured', async () => {
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('backfills from the stream start on first run, then resumes from the stored cursor', async () => {
    replies(reply({ cursor: 's1:9', events: [], reset: true }), reply({ cursor: 's1:2', events: [ev(1), ev(2, { agent_text: 'x\0\ud800', kind: 'new_kind', extra: 1 })] }), reply({ cursor: 's1:2', events: [] }))
    await run()
    expect(asked()).toEqual(['', 's1:0', 's1:2'])
    expect(fetchMock.mock.calls[0][0]).toContain('https://dispatcher.example.com/api/v1/events?cursor=&wait=25')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(h.events.get('s1:2')).toMatchObject({ seq: BigInt(2), kind: 'new_kind', agentText: 'x\ufffd', at: new Date('2026-12-01T00:00:00Z') })
    expect(h.gaps).toEqual([])
  })

  it('keeps one copy of a repeated event', async () => {
    h.cursor = 's1:1'
    replies(reply({ cursor: 's1:2', events: [ev(2)] }), reply({ cursor: 's1:2', events: [ev(2, { text: 'again' })] }))
    await run()
    expect([...h.events.values()].map(e => e.text)).toEqual(['hi'])
  })

  it('records a stream change and missed events', async () => {
    h.cursor = 's1:5'
    replies(reply({ cursor: 's2:40', events: [], reset: true }), reply({ cursor: 's2:31', events: [ev(31)], missed_events: true }), reply({ cursor: 's2:31', events: [] }))
    await run()
    expect(h.gaps).toEqual([
      { reason: 'stream_change', after: 's1:5', before: 's2:0' },
      { reason: 'missed_events', after: 's2:0', before: 's2:31' },
    ])
    expect(h.cursor).toBe('s2:31')
  })

  it('stores a busy batch, then waits out Retry-After', async () => {
    h.cursor = 's1:0'
    replies(reply({ cursor: 's1:1', events: [ev(1)], busy: true }, 200, { 'Retry-After': '60' }), reply({ cursor: 's1:1', events: [] }))
    await run()
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(h.events.size).toBe(1)
  })

  it('backs off on an auth failure and never logs the token', async () => {
    fetchMock.mockImplementation(async () => reply({ error: TOKEN }, 401))
    await run()
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(5_000)
    await run()
    vi.advanceTimersByTime(5_000) // the second wait is 10s
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mockRejectedValue(new TypeError(`bad header Bearer ${TOKEN}`))
    vi.advanceTimersByTime(5_000)
    await run()
    expect(errors()).toContain('HTTP 401')
    expect(errors()).toContain('[REDACTED]')
    expect(errors()).not.toContain(TOKEN)
    expect(h.cursor).toBeNull()
  })

  it.each([
    ['not JSON', '<html>secret page', 'response is not JSON'],
    ['oversized', 'x'.repeat(16 * 1024 * 1024 + 1), 'response over'],
    ['no cursor', { events: [] }, 'malformed response'],
    ['events not a list', { cursor: 's1:1', events: {} }, 'malformed response'],
  ])('leaves the cursor alone on a %s response', async (_name, body, message) => {
    h.cursor = 's1:0'
    replies(reply(body))
    await run()
    expect(h.cursor).toBe('s1:0')
    expect(errors()).toContain(message)
    expect(errors()).not.toContain('secret page')
  })

  it('truncates long fields and records an event it cannot store', async () => {
    h.cursor = 's1:0'
    replies(reply({ cursor: 's1:2', events: [ev(1, { text: 'y'.repeat(70_000), at: 1_780_000_000 }), { seq: 'two' }] }), reply({ cursor: 's1:2', events: [] }))
    await run()
    expect(h.events.get('s1:1').text).toBe(`${'y'.repeat(64_000)}…[truncated]`)
    expect(h.events.get('s1:1').at).toEqual(new Date(1_780_000_000_000))
    expect(h.gaps).toEqual([{ reason: 'malformed_event', after: 's1:0', before: 's1:2' }])
  })
})
