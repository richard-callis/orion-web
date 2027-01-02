import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Prisma } from '@prisma/client'

const h = vi.hoisted(() => ({ cursor: null as string | null, events: new Map<string, any>(), gaps: [] as any[], stopping: false, failInsert: false, scrubAt: null as string | null, failScrub: false, reads: 0, stopOnUpdate: false, builds: new Map<string, any>(), failUpsert: false as boolean | Error, failFind: false, logs: true, failSetting: false }))
vi.mock('@/worker/state', () => ({ isStopping: () => h.stopping }))
// Writes are lazy, like Prisma's: nothing happens until $transaction runs them, and a throw rolls all of them back.
vi.mock('@/lib/db', () => ({ prisma: {
  systemSetting: { findUnique: async () => {
    if (h.failSetting) throw new Error('settings read failed')
    return { value: h.logs }
  } },
  dispatcherCursor: {
    findUnique: async ({ where }: any) => {
      const cursor = where.id === 'events' ? h.cursor : h.scrubAt
      return cursor === null ? null : { cursor }
    },
    upsert: ({ where, update }: any) => () => { if (where.id === 'events') h.cursor = update.cursor; else h.scrubAt = update.cursor },
  },
  dispatcherEvent: {
    findMany: async ({ where, orderBy, take }: any) => {
      // The catch-up's query: kind and age filtered, oldest first, one per taskId.
      if (where.kind) {
        if (h.failFind) throw new Error('find failed')
        const found = [...h.events.values()]
          .filter(e => where.kind.in.includes(e.kind) && e.createdAt >= where.createdAt.gte)
          .sort((a, b) => a.createdAt - b.createdAt || Number(a.seq - b.seq))
        return [...new Set(found.map(e => e.taskId))].map(taskId => ({ taskId }))
      }
      // The rewrite's query. Sorted only when asked, like Postgres, which promises no order otherwise.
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
      if (!h.events.has(k)) h.events.set(k, { createdAt: new Date(), ...r })
      else if (!skipDuplicates) throw new Error('unique constraint (stream, seq)')
    }
  } },
  factoryBuild: {
    findMany: async ({ where }: any) => {
      // The rewrite's query, then the catch-up's.
      if (where.error) return [...h.builds.values()].filter(b => b.error != null).map(({ id, error }) => ({ id, error }))
      return where.buildId.in.filter((id: string) => h.builds.has(id)).map((buildId: string) => ({ buildId }))
    },
    update: ({ where, data }: any) => () => {
      if (h.failScrub) throw new Error('update failed')
      for (const [k, b] of h.builds) if (b.id === where.id) h.builds.set(k, { ...b, ...data, rewritten: true })
    },
    upsert: async ({ where, create, update }: any) => {
      if (h.failUpsert) {
        const e = h.failUpsert === true ? new Error('upsert failed') : h.failUpsert
        h.failUpsert = false
        throw e
      }
      const old = h.builds.get(where.buildId)
      h.builds.set(where.buildId, old ? { ...old, ...update } : { seq: h.builds.size + 1, ...create })
    },
  },
  dispatcherGap: { createMany: ({ data }: any) => () => { h.gaps.push(...data) } },
  $transaction: async (ops: (() => void)[]) => {
    const before = { cursor: h.cursor, scrubAt: h.scrubAt, events: new Map(h.events), builds: new Map(h.builds), gaps: [...h.gaps] }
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
  h.cursor = null; h.events.clear(); h.gaps = []; h.stopping = false; h.failInsert = false; h.scrubAt = 'done'; h.failScrub = false; h.reads = 0; h.stopOnUpdate = false; h.builds.clear(); h.failUpsert = false; h.failFind = false; h.logs = true; h.failSetting = false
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

describe('the factory.logs.enabled switch', () => {
  const off = '[dispatcher-events] off: the setting factory.logs.enabled is switched off'

  it('reads nothing while off, says so once, and carries on from the cursor when on again', async () => {
    h.cursor = 's1:4'
    h.logs = false
    await run()
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.cursor).toBe('s1:4')
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(off)
    h.logs = true
    replies(reply({ cursor: 's1:5', events: [ev(5)] }), reply({ cursor: 's1:5', events: [] }))
    await run()
    expect(asked()).toEqual(['s1:4', 's1:5'])
    expect(h.events.has('s1:5')).toBe(true)
    h.logs = false
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenCalledTimes(2)
  })

  it('stops before the next request when switched off during a run', async () => {
    h.cursor = 's1:0'
    fetchMock.mockImplementationOnce(async () => { h.logs = false; return reply({ cursor: 's1:1', events: [ev(1)] }) })
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(h.cursor).toBe('s1:1')
  })

  it('keeps capturing when the setting cannot be read', async () => {
    h.cursor = 's1:0'
    h.logs = false
    h.failSetting = true
    replies(reply({ cursor: 's1:1', events: [ev(1)] }), reply({ cursor: 's1:1', events: [] }))
    await run()
    expect(h.events.has('s1:1')).toBe(true)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('still rewrites stored events while off', async () => {
    h.logs = false
    h.scrubAt = null
    h.events.set('c0000', { id: 'c0000', text: `push ghp_${'a1B2'.repeat(9)}` })
    await run()
    expect(h.events.get('c0000').text).toBe('push [REDACTED]')
    expect(h.scrubAt).toBe('done')
    expect(fetchMock).not.toHaveBeenCalled()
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
    expect(console.log).toHaveBeenCalledExactlyOnceWith('[dispatcher-events] rewrite of stored events and build errors finished')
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

  it('rewrites stored build errors together with the final position', async () => {
    vi.stubEnv('DISPATCHER_EVENTS_URL', '')
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    h.scrubAt = null
    const before = [
      { id: 'f1', buildId: 'b1', error: `clone failed: ${token}` },
      { id: 'f2', buildId: 'b2', error: 'compile error' },
      { id: 'f3', buildId: 'b3', error: null },
    ]
    before.forEach(b => h.builds.set(b.buildId, b))
    h.failScrub = true
    await run()
    expect(h.scrubAt).toBeNull()
    expect([...h.builds.values()]).toEqual(before)
    h.failScrub = false
    vi.advanceTimersByTime(5 * 60_000)
    await run()
    expect(h.scrubAt).toBe('done')
    expect([...h.builds.values()]).toEqual([{ ...before[0], error: 'clone failed: [REDACTED]', rewritten: true }, before[1], before[2]])
    expect(warnings()).toBe('[dispatcher-events] scrubbed 1 secret(s) from stored build errors')
    expect(errors()).not.toContain(token)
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
    expect(errors()).toContain('rewrite of stored events and build errors failed')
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

describe('factory build records', () => {
  const sha = 'a'.repeat(40)
  const images = { web: `registry.example.com/factory/o/r@sha256:${'b'.repeat(64)}` }
  const build = (id: string, extra: object = {}) =>
    ({ build_id: id, repo: 'o/r', sha, state: 'succeeded', error: null, created: '2026-11-30T23:00:00Z', images, ...extra })
  const published = (seq: number, id: string, kind = 'images_published') => ev(seq, { kind, task_id: id })
  const batch = (...events: ReturnType<typeof ev>[]) => reply({ cursor: `s1:${events.at(-1)!.seq}`, events })
  const idle = (seq: number) => reply({ cursor: `s1:${seq}`, events: [] })

  const buildsAsked = () => fetchMock.mock.calls.map(c => new URL(c[0]).pathname).filter(p => p.startsWith('/api/v1/builds/')).map(p => p.slice('/api/v1/builds/'.length))
  // An image event already in the database, as slice E1a or an interrupted run leaves it.
  const stored = (seq: number, id: string, ageMs = 0, kind = 'images_published') =>
    h.events.set(`s1:${seq}`, { stream: 's1', seq: BigInt(seq), taskId: id, kind, createdAt: new Date(Date.now() - ageMs) })
  // Events endpoint: nothing new. Builds endpoint: `answer`.
  const serve = (answer: (id: string) => Response) => fetchMock.mockImplementation(async (url: string) =>
    url.includes('/api/v1/builds/') ? answer(url.split('/').at(-1)!) : idle(0))
  const DAY = 24 * 60 * 60_000

  beforeEach(() => { h.cursor = 's1:0' })

  it('records a published build from the builds endpoint', async () => {
    replies(batch(ev(1), published(2, 'b1')), reply(build('b1')), idle(2))
    await run()
    expect(fetchMock.mock.calls[1][0]).toBe('https://dispatcher.example.com/api/v1/builds/b1')
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(fetchMock.mock.calls[1][1].redirect).toBe('error')
    expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal)
    expect([...h.builds.values()]).toEqual([{ seq: 1, buildId: 'b1', repo: 'o/r', sha, builtAt: new Date('2026-11-30T23:00:00Z'), state: 'succeeded', images, error: null }])
  })

  it('records a failed build with its error', async () => {
    replies(batch(published(1, 'b1', 'images_failed')), reply(build('b1', { state: 'failed', error: 'compile\0 error', images: null })), idle(1))
    await run()
    expect(h.builds.get('b1')).toMatchObject({ state: 'failed', error: 'compile error', images: Prisma.DbNull })
  })

  it.each([
    ['a 404', () => reply({}, 404), 'HTTP 404'],
    ['a network error', () => Promise.reject(new TypeError(`fetch failed ${TOKEN}`)), '[REDACTED]'],
    ['a running build', () => reply(build('b1', { state: 'running', images: null })), 'build is running'],
    ['a queued build', () => reply(build('b1', { state: 'queued', images: null })), 'build is queued'],
    ['an unknown state', () => reply(build('b1', { state: 'cancelled' })), 'unfinished or malformed'],
    ['an HTML page', () => reply('<html>secret page'), 'response is not JSON'],
    ['an oversized body', () => reply(build('b1', { error: 'x'.repeat(1024 * 1024) })), 'response over 1048576 bytes'],
    ['a body cut off', () => new Response(new ReadableStream({ start: c => c.error(new Error('connection cut')) })), 'connection cut'],
    ['no images', () => reply(build('b1', { images: {} })), 'unfinished or malformed'],
    ['null images on success', () => reply(build('b1', { images: null })), 'unfinished or malformed'],
    ['images as a list', () => reply(build('b1', { images: [images.web] })), 'unfinished or malformed'],
    ['an invalid created', () => reply(build('b1', { created: 'nope' })), 'unfinished or malformed'],
    ['a created without a zone', () => reply(build('b1', { created: '2026-11-30T23:00:00' })), 'unfinished or malformed'],
    ['a created that is not RFC3339', () => reply(build('b1', { created: '12/01/2026' })), 'unfinished or malformed'],
    ['a six-digit year', () => reply(build('b1', { created: '+200000-01-01T00:00:00Z' })), 'unfinished or malformed'],
    ['a bad repo', () => reply(build('b1', { repo: 'nope' })), 'unfinished or malformed'],
    ['another build', () => reply(build('b9')), 'unfinished or malformed'],
    ['a short sha', () => reply(build('b1', { sha: 'abc' })), 'unfinished or malformed'],
    ['a tag for a digest', () => reply(build('b1', { images: { web: 'registry.example.com/x:latest' } })), 'unfinished or malformed'],
  ])('carries on after %s', async (_name, answer, message) => {
    fetchMock.mockResolvedValueOnce(batch(published(1, 'b1'), published(2, 'b2'))).mockImplementationOnce(async () => answer())
    replies(reply(build('b2')), idle(2))
    await run()
    expect([...h.builds.keys()]).toEqual(['b2'])
    expect(h.events.size).toBe(2)
    expect(h.cursor).toBe('s1:2')
    expect(errors()).toContain(message)
    expect(errors()).toContain('could not read build "b1", not recorded:')
    expect(errors()).not.toContain('secret page')
    expect(errors()).not.toContain(TOKEN)
  })

  it('accepts a created with fractions and an offset', async () => {
    replies(batch(published(1, 'b1')), reply(build('b1', { created: '2026-12-01T01:00:00.123456+02:00' })), idle(1))
    await run()
    expect(h.builds.get('b1').builtAt).toEqual(new Date('2026-11-30T23:00:00.123Z'))
  })

  it('keeps both ends of a long build error', async () => {
    const long = `${'a'.repeat(1000)}${'b'.repeat(5000)}${'c'.repeat(3000)}`
    replies(batch(published(1, 'b1', 'images_failed')), reply(build('b1', { state: 'failed', error: long, images: null })), idle(1))
    await run()
    expect(h.builds.get('b1').error).toBe(`${'a'.repeat(1000)}\n…[truncated]…\n${'c'.repeat(3000)}`)
  })

  it('scrubs a build error before cutting it', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`
    const error = `ghp_\0${token.slice(4)} ${'a'.repeat(4000)} ${token} ${'c'.repeat(2980)}`
    replies(batch(published(1, 'b1', 'images_failed')), reply(build('b1', { state: 'failed', error, images: null })), idle(1))
    await run()
    const stored = h.builds.get('b1').error
    expect(stored).toMatch(/^\[REDACTED\] a+\n…\[truncated\]…\n/)
    expect(stored).toContain('[REDACTED] ccc')
    expect(stored).not.toContain('a1B2')
  })

  it.each([
    ['its code', Object.assign(new Error('\nInvalid `prisma.factoryBuild.upsert()` invocation in\n  excerpt\n'), { code: 'ECONNREFUSED' }), 'not recorded: ECONNREFUSED'],
    ['the end of its message', new Error(`Invalid invocation\n${'excerpt\n'.repeat(200)}the reason`), 'the reason'],
  ])('logs a database error with %s', async (_name, error, message) => {
    h.failUpsert = error
    replies(batch(published(1, 'b1')), reply(build('b1')), idle(1))
    await run()
    expect(errors()).toContain(message)
  })

  it('reads no build when the batch does not commit', async () => {
    h.failInsert = true
    replies(batch(published(1, 'b1')))
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(h.builds.size).toBe(0)
  })

  it('reads a build once when its id repeats in a batch', async () => {
    replies(batch(published(1, 'b1'), published(2, 'b1')), reply(build('b1')), idle(2))
    await run()
    expect(buildsAsked()).toEqual(['b1'])
  })

  it.each([
    ['the worker is stopping', () => { h.stopping = true }],
    ['the time budget is spent', () => { vi.advanceTimersByTime(30_001) }],
  ])('leaves the remaining builds when %s', async (_name, happens) => {
    fetchMock.mockResolvedValueOnce(batch(published(1, 'b1'), published(2, 'b2'), published(3, 'b3')))
      .mockImplementationOnce(async () => { happens(); return reply(build('b1')) })
    replies(idle(3))
    await run()
    expect(buildsAsked()).toEqual(['b1'])
    expect(h.cursor).toBe('s1:3')
    expect(console.warn).toHaveBeenCalledWith('[dispatcher-events] 2 builds left unrecorded')
  })

  it('reads no build from a busy batch', async () => {
    replies(reply({ cursor: 's1:1', events: [published(1, 'b1')], busy: true }))
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(h.cursor).toBe('s1:1')
    expect(console.warn).toHaveBeenCalledWith('[dispatcher-events] 1 builds left unrecorded')
  })

  it('asks for no builds while capture is off', async () => {
    stored(1, 'b1', 0, 'images_failed')
    h.logs = false
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks for no events when capture is switched off during the catch-up', async () => {
    stored(1, 'b1', 0, 'images_failed')
    serve(id => { h.logs = false; return reply(build(id)) })
    await run()
    expect(fetchMock.mock.calls.map(c => new URL(c[0]).pathname)).toEqual(['/api/v1/builds/b1'])
  })

  it('catches up on stored image events that have no build record', async () => {
    stored(1, 'b1', 2 * DAY)
    stored(2, 'b2', DAY, 'images_failed')
    stored(3, 'b3')
    stored(4, 'old', 31 * DAY)
    stored(5, 'other', 0, 'log')
    h.builds.set('b3', { buildId: 'b3' })
    serve(id => reply(build(id)))
    await run()
    expect(buildsAsked()).toEqual(['b1', 'b2'])
    expect([...h.builds.keys()]).toEqual(['b3', 'b1', 'b2'])
    expect(h.cursor).toBe('s1:0')
  })

  it('catches up at most hourly', async () => {
    stored(1, 'b1')
    serve(() => reply({}, 404))
    await run()
    vi.advanceTimersByTime(60 * 60_000 - 1)
    await run()
    expect(buildsAsked()).toEqual(['b1'])
    vi.advanceTimersByTime(1)
    await run()
    expect(buildsAsked()).toEqual(['b1', 'b1'])
  })

  it('caps a pass, and unreadable builds do not keep the others out', async () => {
    const ids = Array.from({ length: 45 }, (_, i) => `b${i}`)
    ids.forEach((id, i) => stored(i + 1, id, (100 - i) * 1000))
    serve(() => reply({}, 404))
    for (let pass = 0; pass < 4; pass++) {
      await run()
      vi.advanceTimersByTime(60 * 60_000)
    }
    const asked = buildsAsked()
    expect(asked.slice(0, 20)).toEqual(ids.slice(0, 20))
    expect(asked.slice(20, 40)).toEqual(ids.slice(20, 40))
    expect(asked.slice(40, 60)).toEqual([...ids.slice(40), ...ids.slice(0, 15)])
    expect(asked.slice(60)).toEqual([...ids.slice(15, 35)])
  })

  it('still reads events when the catch-up fails', async () => {
    h.failFind = true
    replies(reply({ cursor: 's1:1', events: [ev(1)] }), idle(1))
    await run()
    expect(h.cursor).toBe('s1:1')
    expect(errors()).toContain('build catch-up failed:  find failed')
  })

  it('carries on after a database error', async () => {
    h.failUpsert = true
    replies(batch(published(1, 'b1'), published(2, 'b2')), reply(build('b1')), reply(build('b2')), idle(2))
    await run()
    expect([...h.builds.keys()]).toEqual(['b2'])
    expect(h.cursor).toBe('s1:2')
    expect(errors()).toContain('upsert failed')
  })

  it('never puts a task id with path characters in the URL', async () => {
    replies(batch(published(1, '..')), idle(1))
    await run()
    expect(fetchMock.mock.calls.map(c => new URL(c[0]).pathname)).toEqual(['/api/v1/events', '/api/v1/events'])
    expect(errors()).toContain('not a build id')
  })

  it('keeps one row, with its first seq, when the event repeats', async () => {
    replies(batch(published(1, 'b1'), published(2, 'b2')), reply(build('b1')), reply(build('b2')), batch(published(1, 'b1')), reply(build('b1')), idle(1))
    await run()
    expect(h.builds.size).toBe(2)
    expect(h.builds.get('b1').seq).toBe(1)
  })
})
