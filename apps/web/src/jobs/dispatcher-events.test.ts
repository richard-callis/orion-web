import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ cursor: null as string | null, events: new Map<string, any>(), gaps: [] as any[], stopping: false, failInsert: false, scrubAt: null as string | null, failScrub: false, reads: 0, stopOnUpdate: false }))
vi.mock('@/worker/state', () => ({ isStopping: () => h.stopping }))
// Writes are lazy, like Prisma's: nothing happens until $transaction runs them, and a throw rolls all of them back.
vi.mock('@/lib/db', () => ({ prisma: {
  dispatcherCursor: {
    findUnique: async ({ where }: any) => {
      const cursor = where.id === 'events' ? h.cursor : h.scrubAt
      return cursor === null ? null : { cursor }
    },
    upsert: ({ where, update }: any) => () => { if (where.id === 'events') h.cursor = update.cursor; else h.scrubAt = update.cursor },
  },
  dispatcherEvent: {
    // Sorted only when asked, like Postgres, which promises no order otherwise.
    findMany: async ({ where, orderBy, take }: any) => {
      h.reads++
      const rows = [...h.events.values()].filter(r => r.id > where.id.gt)
      if (orderBy) rows.sort((a, b) => a.id.localeCompare(b.id))
      return rows.slice(0, take)
    },
    update: ({ where, data }: any) => () => {
      if (h.failScrub) throw new Error(`update failed: password=hunter2x`)
      for (const [k, r] of h.events) if (r.id === where.id) h.events.set(k, { ...r, ...data })
      if (h.stopOnUpdate) h.stopping = true
    },
    createMany: ({ data, skipDuplicates }: any) => () => {
    if (h.failInsert) { h.failInsert = false; throw new Error('insert failed') }
    for (const r of data) {
      const k = `${r.stream}:${r.seq}`
      if (!h.events.has(k)) h.events.set(k, r)
      else if (!skipDuplicates) throw new Error('unique constraint (stream, seq)')
    }
  } },
  dispatcherGap: { createMany: ({ data }: any) => () => { h.gaps.push(...data) } },
  $transaction: async (ops: (() => void)[]) => {
    const before = { cursor: h.cursor, scrubAt: h.scrubAt, events: new Map(h.events), gaps: [...h.gaps] }
    try { for (const op of ops) op() } catch (e) { Object.assign(h, before); throw e }
  },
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
  h.cursor = null; h.events.clear(); h.gaps = []; h.stopping = false; h.failInsert = false; h.scrubAt = 'done'; h.failScrub = false; h.reads = 0; h.stopOnUpdate = false
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://dispatcher.example.com/')
  vi.stubEnv('DISPATCHER_EVENTS_TOKEN', TOKEN)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.resetModules() // fresh backoff state
  run = (await import('./dispatcher-events')).runDispatcherEvents
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('dispatcher event ingester', () => {
  it('does nothing and says nothing when unconfigured', async () => {
    vi.stubEnv('DISPATCHER_EVENTS_URL', '')
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each(['DISPATCHER_EVENTS_URL', 'DISPATCHER_EVENTS_TOKEN'])('stays off and warns once when only %s is missing', async name => {
    vi.stubEnv(name, '')
    await run()
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('must both be set'))
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each(['https://user:pw-value@dispatcher.example.com', 'https://pw-value@dispatcher.example.com', 'ftp://pw-value.example.com', 'pw-value'])('refuses the URL %s without logging it', async url => {
    vi.stubEnv('DISPATCHER_EVENTS_URL', url)
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(errors()).toContain('must be an http(s) URL without credentials')
    expect(errors()).not.toContain('pw-value')
  })

  it('backfills from the stream start on first run, then resumes from the stored cursor', async () => {
    replies(reply({ cursor: 's1:9', events: [], reset: true }), reply({ cursor: 's1:2', events: [ev(1), ev(2, { agent_text: 'x\0\ud800', kind: 'new_kind', extra: 1 })] }), reply({ cursor: 's1:2', events: [] }))
    await run()
    expect(asked()).toEqual(['', 's1:0', 's1:2'])
    expect(fetchMock.mock.calls[0][0]).toContain('https://dispatcher.example.com/api/v1/events?cursor=&wait=25')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error')
    expect(h.events.get('s1:2')).toMatchObject({ seq: BigInt(2), kind: 'new_kind', agentText: 'x\ufffd', at: new Date('2026-12-01T00:00:00Z') })
    expect(h.gaps).toEqual([])
  })

  it('keeps one copy of a repeated event', async () => {
    h.cursor = 's1:1'
    replies(reply({ cursor: 's1:2', events: [ev(2)] }), reply({ cursor: 's1:2', events: [ev(2, { text: 'again' })] }))
    await run()
    expect([...h.events.values()].map(e => e.text)).toEqual(['hi'])
    expect(console.error).not.toHaveBeenCalled()
  })

  it('keeps the cursor when the event insert fails, then stores the same batch', async () => {
    h.cursor = 's1:0'
    h.failInsert = true
    const batch = () => reply({ cursor: 's1:1', events: [ev(1)] })
    replies(batch(), batch(), reply({ cursor: 's1:1', events: [] }))
    await run()
    expect(h.cursor).toBe('s1:0')
    expect(h.events.size).toBe(0)
    expect(errors()).toContain('insert failed')
    vi.advanceTimersByTime(5_000)
    await run()
    expect(asked()).toEqual(['s1:0', 's1:0', 's1:1'])
    expect(h.events.has('s1:1')).toBe(true)
    expect(h.cursor).toBe('s1:1')
  })

  it('records a stream change and missed events', async () => {
    h.cursor = 's1:5'
    replies(reply({ cursor: 's2:40', events: [], reset: true }), reply({ cursor: 's2:31', events: [ev(31)], missed_events: true }), reply({ cursor: 's2:31', events: [] }))
    await run()
    expect(h.gaps).toEqual([
      { reason: 'stream_change', after: 's1:5', before: 's2:0' },
      { reason: 'missed_events', after: 's2:0', before: 's2:31' },
    ])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('between s1:5 and s2:0 (stream_change)'))
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('between s2:0 and s2:31 (missed_events)'))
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

  it('waits 10 s when busy comes without Retry-After', async () => {
    h.cursor = 's1:0'
    replies(reply({ cursor: 's1:0', events: [], busy: true }), reply({ cursor: 's1:0', events: [] }))
    await run()
    vi.advanceTimersByTime(9_999)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('honours Retry-After on an error status', async () => {
    replies(reply({}, 503, { 'Retry-After': '60' }), reply({}, 503))
    await run()
    vi.advanceTimersByTime(59_999)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never waits over 5 min, and starts again at 5 s after a success', async () => {
    h.cursor = 's1:0'
    fetchMock.mockImplementation(async () => reply({}, 500))
    for (let i = 1; i <= 12; i++) {
      await run()
      expect(fetchMock).toHaveBeenCalledTimes(i)
      vi.advanceTimersByTime(5 * 60_000)
    }
    replies(reply({ cursor: 's1:0', events: [] }))
    await run()
    await run() // fails again
    vi.advanceTimersByTime(5_000)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(15)
  })

  it('does not fetch while the worker is stopping', async () => {
    h.stopping = true
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('logs the network error code when its message is empty', async () => {
    const cause = Object.assign(new Error(''), { code: 'ECONNREFUSED' })
    fetchMock.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause }))
    await run()
    expect(errors()).toContain('ECONNREFUSED')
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
    replies(reply({ cursor: 's1:2', events: [ev(1, { text: 'y'.repeat(70_000), agent_text: 'a'.repeat(300_000), task_id: 't'.repeat(600), at: 1_780_000_000 }), { seq: 'two' }] }), reply({ cursor: 's1:2', events: [] }))
    await run()
    expect(h.events.get('s1:1').agentText).toBe(`${'a'.repeat(256_000)}…[truncated]`)
    expect(h.events.get('s1:1').taskId).toBe(`${'t'.repeat(500)}…[truncated]`)
    expect(h.events.get('s1:1').text).toBe(`${'y'.repeat(64_000)}…[truncated]`)
    expect(h.events.get('s1:1').at).toEqual(new Date(1_780_000_000_000))
    expect(h.gaps).toEqual([{ reason: 'malformed_event', after: 's1:0', before: 's1:2' }])
  })
})

describe('secrets in events', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`
  const warnings = () => vi.mocked(console.warn).mock.calls.join('\n')
  const stored = (n: number) => Array.from({ length: n }, (_, i) => {
    const id = `c${String(n - 1 - i).padStart(4, '0')}`
    h.events.set(id, { id, taskId: 't1', repo: 'o/r', branch: 'b', profile: 'p', kind: 'log', text: `push ${token}`, agentText: i % 2 ? null : 'all good' })
  })

  it('scrubs every text field before storing, ahead of the length cap', async () => {
    h.cursor = 's1:0'
    const dirty = `x ${token}`
    replies(reply({ cursor: 's1:1', events: [ev(1, {
      task_id: dirty, repo: `https://u:pw-value@example.com/o/r`, branch: dirty, profile: dirty, kind: dirty,
      text: `${'y'.repeat(63_990)} ${token}`, agent_text: `ghp_\0${token.slice(4)} and ${TOKEN}`,
    })] }), reply({ cursor: 's1:1', events: [] }))
    await run()
    const row = JSON.stringify(h.events.get('s1:1'), (_k, v) => typeof v === 'bigint' ? String(v) : v)
    for (const secret of ['ghp_', 'pw-value', TOKEN]) expect(row).not.toContain(secret)
    expect(h.events.get('s1:1').agentText).toBe('[REDACTED] and [REDACTED]')
    expect(warnings()).toContain('scrubbed 8 secret(s) from events between s1:0 and s1:1')
    expect(warnings()).not.toContain(token)
  })

  it('rewrites stored events in batches, once, even with ingest off', async () => {
    vi.stubEnv('DISPATCHER_EVENTS_URL', '')
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    h.scrubAt = null
    stored(120)
    await run()
    expect([...h.events.values()].every(r => r.text === 'push [REDACTED]')).toBe(true)
    expect(h.events.get('c0001').agentText).toBe('all good')
    expect(h.events.get('c0000').agentText).toBeNull()
    expect(h.scrubAt).toBe('done')
    expect(console.log).toHaveBeenCalledExactlyOnceWith('[dispatcher-events] rewrite of stored events finished')
    const reads = h.reads
    await run()
    expect(h.reads).toBe(reads)
    expect(warnings().match(/scrubbed 50 secret/g)).toHaveLength(2)
    expect(warnings()).not.toContain(token)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rewrites every stored text field', async () => {
    const fields = ['taskId', 'repo', 'branch', 'profile', 'kind', 'text', 'agentText']
    h.scrubAt = null
    h.events.set('c0000', { id: 'c0000', ...Object.fromEntries(fields.map(f => [f, `${f} ${token}`])) })
    await run()
    for (const f of fields) expect(h.events.get('c0000')[f]).toBe(`${f} [REDACTED]`)
  })

  it('keeps its position when the worker stops, and finishes in a later run', async () => {
    h.scrubAt = null
    h.stopOnUpdate = true
    stored(120)
    await run()
    expect(h.scrubAt).toBe('c0049')
    expect(h.events.get('c0050').text).toBe(`push ${token}`)
    h.stopping = false
    h.stopOnUpdate = false
    replies(reply({ cursor: 's1:0', events: [] }))
    await run()
    expect([...h.events.values()].every(r => r.text === 'push [REDACTED]')).toBe(true)
    expect(h.scrubAt).toBe('done')
  })

  it('resumes after a failed batch without logging a secret or blocking ingest', async () => {
    h.cursor = 's1:0'
    h.scrubAt = 'c0000'
    h.failScrub = true
    stored(3)
    replies(reply({ cursor: 's1:0', events: [] }))
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(h.scrubAt).toBe('c0000')
    expect(errors()).toContain('rewrite of stored events failed')
    expect(errors()).not.toContain('hunter2x')
    h.failScrub = false
    vi.advanceTimersByTime(5 * 60_000 - 1)
    replies(reply({ cursor: 's1:0', events: [] }))
    await run()
    expect(h.reads).toBe(1)
    expect(h.scrubAt).toBe('c0000')
    vi.advanceTimersByTime(1)
    replies(reply({ cursor: 's1:0', events: [] }))
    await run()
    expect(['c0000', 'c0001', 'c0002'].map(id => h.events.get(id).text)).toEqual([`push ${token}`, 'push [REDACTED]', 'push [REDACTED]'])
    expect(h.scrubAt).toBe('done')
  })
})
