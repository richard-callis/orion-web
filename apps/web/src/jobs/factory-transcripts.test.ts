import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as any[], task: {} as any, off: '', missing: [] as string[], stored: [] as Buffer[], crash: false }))
const match = (r: any, where: object): boolean => Object.entries(where).every(([k, v]: [string, any]) =>
  k === 'OR' ? v.some((w: object) => match(r, w)) : !v || typeof v !== 'object' ? r[k] === v
    : 'notIn' in v ? !v.notIn.includes(r[k]) : 'not' in v ? r[k] !== v.not : match(r[k], v))
vi.mock('@/lib/db', () => ({ prisma: {
  factoryTranscript: {
    findMany: async ({ where, take }: any) => h.rows.filter(r => match(r, where)).slice(0, take),
    updateMany: async ({ where, data }: any) => { if (h.crash) throw new Error('lost'); h.rows.filter(r => match(r, where)).forEach(r => Object.assign(r, data)) },
  },
  factoryTask: { findMany: async () => (h.task.completeness.transcripts === 'pending' ? [h.task] : []), updateMany: async ({ data }: any) => Object.assign(h.task, data) },
} }))
vi.mock('@/lib/factory-log-store', async original => ({
  ...(await original<object>()),
  logStoreMissing: () => h.missing,
  putLogObject: async (_: string, bytes: Buffer) => { h.stored.push(bytes); return { status: 'stored', objectKey: `k${h.stored.length}` } },
}))
vi.mock('@/lib/settings-registry', () => ({ getDef: () => ({ max: 1 }), getSetting: async (key: string) => (key.endsWith('enabled') ? key !== h.off : key.endsWith('MiB') ? 1 : 600) }))
vi.mock('@/worker/state', () => ({ isStopping: () => false }))
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }))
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
  Object.assign(h, { rows: [], task: { id: 't1', completeness: { brief: 'captured', transcripts: 'pending' } }, off: '', missing: [], stored: [], crash: false })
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
    add('x1', Buffer.concat([head, tail]), { truncated: true })
    serve(200, head, tail)
    await run()
    expect(gunzipSync(h.stored[0]).toString()).toBe('{"password":"[REDACTED]","input_tokens":5,"text":"use [REDACTED]"}\nnot json: password=[REDACTED]\n{"cut":')
    expect(h.rows[0]).toMatchObject({ status: 'truncated', objectKey: 'k1', redactionCount: 3 })
    await later() // the next run brings the task up to date
    expect(h.task.completeness).toEqual({ brief: 'captured', transcripts: 'truncated' })
    expect(fetchMock.mock.calls[0]).toMatchObject(['https://dispatcher.example.com/api/v1/transcripts/x1', { headers: { Authorization: 'Bearer archive-token' } }])
    expect(logged()).not.toMatch(/ghp_|hunter2x|horse|archive-token|example\.com/)
  })

  it('retries a wrong sha256 with a growing wait, ends as failed, and does not block the others', async () => {
    const body = gzipSync('{}')
    add('bad', body, { sourceSha256: '0'.repeat(64) })
    add('good', body)
    serve(200, body)
    await run()
    expect(statuses()).toEqual(['pending', 'captured'])
    await later(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 8; i++) await later()
    expect([...statuses(), h.stored.length, h.task.completeness.transcripts]).toEqual(['failed', 'captured', 1, 'failed'])
  })

  it('marks what unpacks over the limit as too large, and a 404 as not kept, storing neither', async () => {
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024))
    add('x1', bomb); serve(200, bomb); await run()
    add('x2', bomb); serve(404); await later()
    expect([...statuses(), h.stored.length]).toEqual(['too large', 'not kept', 0])
  })

  it('does not count a refused token as a failure', async () => {
    add('x1', gzipSync('{}')); serve(401)
    for (let i = 0; i < 10; i++) await later()
    expect([fetchMock.mock.calls.length, ...statuses()]).toEqual([10, 'pending'])
    expect(logged()).toContain('stopped: HTTP 401')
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
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['DISPATCHER_ARCHIVE_TOKEN must', () => vi.stubEnv('DISPATCHER_ARCHIVE_TOKEN', '')],
    ['must use https', () => vi.stubEnv('DISPATCHER_EVENTS_URL', 'http://10.0.0.1')],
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
