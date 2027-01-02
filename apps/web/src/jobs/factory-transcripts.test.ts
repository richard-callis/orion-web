import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as any[], task: {} as any, off: '', missing: [] as string[], stored: [] as Buffer[], crash: false,
  maxMiB: 1, query: {} as any, sleeps: [] as number[], between: () => {}, onPut: () => {}, onPace: () => {} }))
const match = (r: any, where: object): boolean => Object.entries(where).every(([k, v]: [string, any]) =>
  k === 'OR' ? v.some((w: object) => match(r, w)) : k === 'NOT' ? !v.some((w: object) => match(r, w)) : !v || typeof v !== 'object' ? r[k] === v
    : 'not' in v ? r[k] !== v.not : match(r[k], v))
vi.mock('@/lib/db', () => ({ prisma: {
  factoryTranscript: {
    findMany: async (query: any) => { if (query.where.taskId) h.between(); else h.query = query; return h.rows.filter(r => match(r, query.where)).slice(0, query.take).map(r => ({ ...r })) },
    updateMany: async ({ where, data }: any) => { if (h.crash) throw new Error('lost'); h.rows.filter(r => match(r, where)).forEach(r => Object.assign(r, data)) },
  },
  factoryTask: {
    findMany: async () => (h.task.completeness.transcripts === 'pending' ? [{ ...h.task }] : []),
    updateMany: async ({ where, data }: any) => { if (JSON.stringify(where.completeness.equals) === JSON.stringify(h.task.completeness)) Object.assign(h.task, data) },
  },
} }))
vi.mock('@/lib/factory-log-store', async original => ({
  ...(await original<object>()),
  logStoreMissing: () => h.missing,
  putLogObject: async (_: string, bytes: Buffer) => { h.stored.push(bytes); h.onPut(); return { status: 'stored', objectKey: `k${h.stored.length}` } },
}))
vi.mock('@/lib/settings-registry', () => ({ getDef: () => ({ max: 1 }), getSetting: async (key: string) => {
  if (key.endsWith('perMinute')) h.onPace()
  return key.endsWith('enabled') ? key !== h.off : key.endsWith('MiB') ? h.maxMiB : 600
} }))
vi.mock('@/worker/state', () => ({ isStopping: () => false }))
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { h.sleeps.push(ms) } }))
const fetchMock = vi.fn()
let run: () => Promise<void>
const later = (ms = 24 * 60 * 60_000) => { vi.setSystemTime(Date.now() + ms); return run() }
function add(id: string, body: Buffer, extra: object = {}) {
  h.rows.push({ id, taskId: 't1', status: 'pending', complete: true, truncated: false, gzBytes: BigInt(body.length),
    sourceSha256: createHash('sha256').update(body).digest('hex'), attempt: { purgedAt: null, endedAt: null, task: { purgedAt: null } }, ...extra })
}
const serve = (status: number, ...chunks: Buffer[]) => fetchMock.mockImplementation(async () =>
  new Response(status === 200 ? new ReadableStream({ start(c) { chunks.forEach(x => c.enqueue(x)); c.close() } }) : null, { status }))
const statuses = () => h.rows.map(r => r.status)
const logged = () => [console.warn, console.error].flatMap(f => vi.mocked(f).mock.calls).join('\n')

beforeEach(async () => {
  Object.assign(h, { rows: [], task: { id: 't1', completeness: { brief: 'captured', transcripts: 'pending' } }, off: '', missing: [], stored: [], crash: false, maxMiB: 1, sleeps: [], between: () => {}, onPut: () => {}, onPace: () => {} })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://dispatcher.example.com')
  vi.stubEnv('DISPATCHER_ARCHIVE_TOKEN', 'archive-token')
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  vi.resetModules()
  run = (await import('./factory-transcripts')).runFactoryTranscripts
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('factory transcript archive', () => {
  it('scrubs a secret split over two chunks, keeps JSON lines JSON and other lines as text, then marks the row', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`
    const head = gzipSync(`{"password":"correct horse","input_tokens":5,"text":"use ${token.slice(0, 20)}`)
    const tail = gzipSync(`${token.slice(20)}"}\nnot json: password=hunter2x\n{"cut":`)
    const deep = `${'['.repeat(6000)}"password=hunter3x"${']'.repeat(6000)}`
    const same = '{"a":"[REDACTED]","n":12345678901234567890,"v":1.0}'
    const more = gzipSync(`\n\uFEFF {"token": 1234567890123}\r\n${same}\n{"k":"${token}","k":1}\n${deep}`)
    add('x1', Buffer.concat([head, tail, more]), { truncated: true })
    serve(200, head, tail, more)
    await run()
    expect(gunzipSync(h.stored[0]).toString()).toBe('{"password":"[REDACTED]","input_tokens":5,"text":"use [REDACTED]"}\nnot json: password=[REDACTED]\n{"cut":'
      + `\n\uFEFF {"token":"[REDACTED]"}\n${same}\n{"k":1}\n${deep.replace('hunter3x', '[REDACTED]')}`)
    expect(h.rows[0]).toMatchObject({ status: 'truncated', objectKey: 'k1', redactionCount: 5 })
    await later() // the next run brings the task up to date
    expect(h.task.completeness).toEqual({ brief: 'captured', transcripts: 'truncated' })
    expect(fetchMock.mock.calls[0]).toMatchObject(['https://dispatcher.example.com/api/v1/transcripts/x1', { headers: { Authorization: 'Bearer archive-token', 'Accept-Encoding': 'identity' } }])
    expect(logged()).not.toMatch(/ghp_|hunter2x|horse|archive-token|example\.com/)
  })

  it('retries a wrong sha256 with a growing wait, ends as failed, and does not block the others', async () => {
    const body = gzipSync('{}')
    add('bad', body, { sourceSha256: '0'.repeat(64) })
    add('good', body)
    serve(200, body)
    await run()
    expect(statuses()).toEqual(['pending', 'captured'])
    for (const [i, minutes] of [5, 10, 20].entries()) {
      await later(minutes * 60_000 - 1000)
      expect(fetchMock).toHaveBeenCalledTimes(2 + i)
      await later(2000)
      expect(fetchMock).toHaveBeenCalledTimes(3 + i)
    }
    for (let i = 0; i < 8; i++) await later()
    expect([...statuses(), h.stored.length, h.task.completeness.transcripts]).toEqual(['failed', 'captured', 1, 'failed'])
  })

  it('marks what unpacks over the limit or has an over-long line as too large, and unknown_id or 410 as not kept', async () => {
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024))
    add('x1', bomb); serve(200, bomb); await run()
    const long = gzipSync(Buffer.alloc(17 * 1024 * 1024, 'x'))
    h.maxMiB = 32; add('x2', long); serve(200, long); await later()
    add('x3', bomb); fetchMock.mockImplementation(async () => new Response('{"error":"unknown_id"}', { status: 404 })); await later()
    add('x4', bomb); serve(410); await later()
    expect([...statuses(), h.stored.length]).toEqual(['too large', 'too large', 'not kept', 'not kept', 0])
  })

  it('leaves the row pending on any other 404 and asks again in a day', async () => {
    add('x1', gzipSync('{}'))
    serve(404)
    await run(); await later(23 * 60 * 60_000)
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([1, 'pending'])
    await later(2 * 60 * 60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining('404 without unknown_id')]])
  })

  it('lets rows that keep getting another 404 block no other', async () => {
    const body = gzipSync('{}')
    for (const id of ['x1', 'x2', 'x3']) add(id, body)
    fetchMock.mockImplementation(async url => (String(url).endsWith('x3') ? new Response(body) : new Response('{"error":"no_transcript"}', { status: 404 })))
    await run(); await later(60_000); await later(60_000)
    expect(statuses()).toEqual(['pending', 'pending', 'captured'])
  })

  it('loses no transcript to hours of 404 after one was served', async () => {
    const body = gzipSync('{}')
    add('x0', body); serve(200, body); await run()
    for (let i = 1; i <= 12; i++) add(`x${i}`, body)
    serve(404)
    for (let i = 0; i < 12 * 60; i++) await later(60_000)
    expect(statuses()).toEqual(['captured', ...Array(12).fill('pending')])
    serve(200, body)
    for (let i = 0; i < 24 * 60; i++) await later(60_000)
    expect(statuses()).toEqual(Array(13).fill('captured'))
  })

  it('lets rows that always get an error from the dispatcher block no other', async () => {
    const body = gzipSync('{}')
    for (const id of ['x1', 'x2', 'x3', 'x4', 'x5', 'good']) add(id, body)
    fetchMock.mockImplementation(async url => (String(url).endsWith('good') ? new Response(body) : new Response(null, { status: 500 })))
    for (let i = 0; i < 60; i++) await later(60_000)
    expect(statuses()).toEqual([...Array(5).fill('pending'), 'captured'])
  })

  it.each([['a good', '{}', 'captured'], ['a bad', '{"n":1}', 'pending']])('counts anew for %s file with a new sha256, without the old wait', async (_, sent, status) => {
    const body = gzipSync('{}')
    add('x1', body, { sourceSha256: '0'.repeat(64) })
    serve(200, gzipSync(sent))
    for (let i = 0; i < 7; i++) await later()
    h.rows[0].sourceSha256 = createHash('sha256').update(body).digest('hex')
    await run()
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([8, status])
  })

  it.each([500, 408])('does not count HTTP %i or a request without an answer, and logs no address', async code => {
    add('x1', gzipSync('{}')); serve(code)
    for (let i = 0; i < 10; i++) await later()
    const cause = Object.assign(new Error('https://dispatcher.example.com refused'), { code: 'ECONNREFUSED' })
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }))
    await later()
    expect(statuses()).toEqual(['pending'])
    expect(logged()).toContain('dispatcher: TypeError ECONNREFUSED; trying again in')
    expect(logged()).not.toContain('example.com')
  })

  it('does not count an answer with a Content-Encoding', async () => {
    const body = gzipSync('{}')
    add('x1', body)
    fetchMock.mockImplementation(async () => new Response(body, { headers: { 'Content-Encoding': 'gzip' } }))
    for (let i = 0; i < 10; i++) await later()
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([10, 'pending'])
    expect(logged()).toContain('Content-Encoding')
  })

  it('counts a download that breaks off, up to failed', async () => {
    add('x1', gzipSync('{}'))
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({ start(c) { c.error(new Error('reset')) } })))
    for (let i = 0; i < 9; i++) await later()
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([8, 'failed'])
    expect(logged()).toContain('the download broke off')
  })

  it.each([['purged during the fetch', { status: 'purged' }], ['announced with a new sha256 during the fetch', { sourceSha256: 'f'.repeat(64) }]])('does not mark a row %s', async (_, change) => {
    const body = gzipSync('{}')
    add('x1', body)
    fetchMock.mockImplementation(async () => { Object.assign(h.rows[0], change); return new Response(body) })
    await run()
    expect(h.rows[0]).toMatchObject({ status: 'pending', ...change })
    expect(h.rows[0].objectKey).toBeUndefined()
  })

  it('keeps what the task sync writes between relist reading and writing', async () => {
    add('x1', gzipSync('{}'), { status: 'captured' })
    h.between = () => { h.task.completeness = { transcripts: 'pending', gate: 'pending' } }
    await run()
    expect(h.task.completeness).toEqual({ transcripts: 'pending', gate: 'pending' })
  })

  it('asks newest first, for ended attempts too, sharing the request rate with the sync', async () => {
    const body = gzipSync('{}')
    add('x1', body, { complete: false, attempt: { purgedAt: null, endedAt: new Date(), task: { purgedAt: null } } })
    add('x2', body)
    serve(200, body)
    await (await import('./factory-tasks')).pace() // a request of the sync
    await run()
    expect([...statuses(), ...h.sleeps]).toEqual(['captured', 'captured', 0, 100, 200])
    expect(h.query.orderBy).toEqual([{ attempt: { startedAt: { sort: 'desc', nulls: 'last' } } }, { firstSeenAt: 'desc' }])
  })

  it.each(['onPace', 'fetch', 'onPut'] as const)('stops when switched off at %s, and goes on once it is on again', async at => {
    const body = gzipSync('{}')
    add('x1', body); add('x2', body, { gzBytes: BigInt(2 * 1024 * 1024) }) // too large: marked without a request
    serve(200, body)
    const off = () => { h.off = 'factory.logs.enabled' }
    if (at === 'fetch') fetchMock.mockImplementation(async () => { off(); return new Response(body) })
    else h[at] = off
    await run()
    expect([fetchMock.mock.calls.length, h.stored.length, ...statuses()]).toEqual({
      onPace: [0, 0, 'pending', 'pending'], fetch: [1, 0, 'pending', 'pending'], onPut: [1, 1, 'captured', 'pending'] }[at])
    Object.assign(h, { off: '', onPace: () => {}, onPut: () => {} }); serve(200, body); await later()
    expect(statuses()).toEqual(['captured', 'too large'])
  })

  it('scrubs a key block that lies across two blocks of text', async () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${`${'QUJD'.repeat(16)}\n`.repeat(20)}-----END PRIVATE KEY-----\n`
    const body = gzipSync(`${'plain\n'.repeat(174_700)}${key}after\n`)
    h.maxMiB = 2; add('x1', body); serve(200, body)
    await run()
    expect(gunzipSync(h.stored[0]).toString().slice(-23)).toBe('plain\n[REDACTED]\nafter\n')
  })

  it('does not count a refused token as a failure', async () => {
    add('x1', gzipSync('{}')); serve(401)
    for (let i = 0; i < 10; i++) await later()
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([10, 'pending'])
    expect(logged()).toContain('refused DISPATCHER_ARCHIVE_TOKEN (HTTP 401); trying again in')
  })

  it('leaves the row pending when it can\'t be marked after storing, and stores again later', async () => {
    const body = gzipSync('{}')
    add('x1', body); serve(200, body); h.crash = true
    await run()
    expect([h.stored.length, ...statuses()]).toEqual([1, 'pending'])
    h.crash = false
    await later()
    expect(h.rows[0]).toMatchObject({ status: 'captured', objectKey: 'k2' })
  })

  it('never fetches purged, unfinished or already stored ones', async () => {
    const body = gzipSync('{}')
    add('x1', body, { status: 'purged' })
    add('x2', body, { attempt: { purgedAt: new Date(), endedAt: new Date(), task: { purgedAt: null } } })
    add('x3', body, { complete: false })
    add('x4', body, { status: 'captured' })
    add('x5', body, { gzBytes: null })
    add('x6', body, { sourceSha256: null })
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['DISPATCHER_ARCHIVE_TOKEN must', () => vi.stubEnv('DISPATCHER_ARCHIVE_TOKEN', '')],
    ['must use https', () => vi.stubEnv('DISPATCHER_EVENTS_URL', 'http://10.0.0.1')],
    ['without credentials', () => vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://u:p@10.0.0.1')],
    ['without credentials', () => vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://')],
    ['not configured (FACTORY_LOGS_S3_ENDPOINT)', () => { h.missing = ['FACTORY_LOGS_S3_ENDPOINT'] }],
    ['factory.logs.enabled is switched off', () => { h.off = 'factory.logs.enabled' }],
    ['factory.logs.transcripts.enabled is switched off', () => { h.off = 'factory.logs.transcripts.enabled' }],
  ])('is off, saying so once: %s', async (said, arrange) => {
    add('x1', gzipSync('{}')); arrange()
    await run(); await later()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining(said)]])
  })
})
