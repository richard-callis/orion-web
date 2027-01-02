import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const match = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => (v?.in ? v.in.includes(r[k]) : (r[k] ?? null) === v))
  const table = (...key: string[]) => {
    const rows = new Map<string, Row>()
    return {
      rows,
      createMany: async ({ data }: Row) => { for (const r of data) { const k = key.map(c => r[c]).join(' '); if (!rows.has(k)) rows.set(k, { ...r }) } },
      updateMany: async ({ where, data }: Row) => {
        if (data.repo === 'poison' || h.down) throw new Error('invalid value')
        const hit = [...rows.values()].filter(r => match(r, where))
        hit.forEach(r => Object.assign(r, data))
        return { count: hit.length }
      },
      findUnique: async ({ where }: Row) => [...rows.values()].find(r => match(r, where)) ?? null,
      upsert: async ({ where, create }: Row) => { rows.set(where.id, create) },
    }
  }
  return { on: true, down: false, db: { factoryTask: table('id'), factoryAttempt: table('taskId', 'n'), factoryTranscript: table('id'), dispatcherCursor: table('id') }, waits: [] as number[] }
})
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/worker/state', () => ({ isStopping: () => false }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: async (key: string) => (key.endsWith('enabled') ? h.on : key.endsWith('perMinute') ? 30 : 60) }))
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { h.waits.push(ms); vi.setSystemTime(Date.now() + ms) } }))

const fetchMock = vi.fn()
const pages = new Map<string, unknown>() // cursor -> list answer
const answers = new Map<string, [number, unknown]>() // task id -> attempts answer
const task = (id: string, extra: object = {}) => ({ id, repo: 'o/r', state: 'done', role: 'work', created_at: '2027-01-01T00:00:00Z', ...extra })
const attempt = { n: 1, kind: 'build', model: 'm', ended_at: null, usage: { input_tokens: 5, cost_usd: 0.5 }, transcripts: [{ id: 'x1', gz_bytes: 9, complete: false }] }
const { factoryTask: tasks, factoryAttempt: attempts, factoryTranscript: transcripts, dispatcherCursor: cursors } = h.db
const cursor = () => cursors.rows.get('tasks')?.cursor
const logged = () => [console.warn, console.error].flatMap(f => vi.mocked(f).mock.calls).join('\n')
let run: () => Promise<void>
/** The next run, past the sync interval and any backoff but a daily one. */
const later = () => { vi.setSystemTime(Date.now() + 10 * 60_000); return run() }

beforeEach(async () => {
  Object.values(h.db).forEach(t => t.rows.clear()); pages.clear(); answers.clear(); h.on = true; h.down = false; h.waits = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset().mockImplementation(async (input: string) => {
    const url = new URL(input)
    const id = url.pathname.split('/')[4]
    const [status, body] = id
      ? answers.get(id) ?? [200, { brief: 'use password=hunter2x', attempts: [attempt] }]
      : [200, pages.get(url.searchParams.get('cursor')!) ?? { next: url.searchParams.get('cursor'), more: false, tasks: [] }]
    return new Response(JSON.stringify(body), { status })
  }))
  vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://dispatcher.example.com')
  vi.stubEnv('DISPATCHER_EVENTS_TOKEN', 'observer-token')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.resetModules() // fresh backoff state
  run = (await import('./factory-tasks')).runFactoryTasks
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('factory task sync', () => {
  it('backfills over pages at the set rate, scrubbed, and repeats a changed or reset task without doubles', async () => {
    pages.set('', { next: 'c1', more: true, tasks: [task('t1')] })
    pages.set('c1', { next: 'c2', more: false, tasks: [task('t2', { role: 'fix', origin_task: 't1' })] })
    await run()
    expect(cursor()).toBe('c2')
    expect(h.waits).toEqual([0, 2000, 2000, 2000])
    expect(tasks.rows.get('t2')).toMatchObject({ role: 'fix', originTask: 't1', brief: 'use password=[REDACTED]', attemptCount: 1, completeness: { brief: 'captured', attempts: 'captured', transcripts: 'pending' } })
    expect(attempts.rows.get('t1 1')).toMatchObject({ inputTokens: 5, outputTokens: null, costUsd: 0.5, endedAt: null })
    expect(logged()).toContain('scrubbed 1 secret(s) from task t1')
    expect(logged()).not.toContain('hunter2x')

    pages.set('c2', { next: 'c3', more: false, reset: true, tasks: [task('t1', { state: 'failed', gate_state: 'open' })] })
    await later()
    expect([tasks.rows.size, attempts.rows.size, transcripts.rows.size, cursor()]).toEqual([2, 2, 1, 'c3'])
    expect(tasks.rows.get('t1')).toMatchObject({ state: 'failed', completeness: { gate: 'pending' } })
    expect(logged()).toContain('started again')
  })

  it('never writes a purged task, attempt or transcript again', async () => {
    await tasks.createMany({ data: [{ id: 't1', repo: 'kept', purgedAt: new Date() }] })
    await attempts.createMany({ data: [{ taskId: 't2', n: 1, purgedAt: new Date() }] })
    await transcripts.createMany({ data: [{ id: 'x1', status: 'purged' }] })
    pages.set('', { next: 'c1', more: false, tasks: [task('t1'), task('t2'), task('t3')] })
    await run()
    expect(tasks.rows.get('t1')).not.toHaveProperty('state')
    expect(attempts.rows.get('t2 1')).not.toHaveProperty('model')
    expect(transcripts.rows.get('x1')).toEqual({ id: 'x1', status: 'purged' })
  })

  it('marks and skips a task that keeps failing, but not while the dispatcher is busy or the task is unknown', async () => {
    pages.set('', { next: 'c1', more: false, tasks: [task('bad', { repo: 'poison' }), task('gone'), task('bad2', { repo: 'poison' })] })
    answers.set('gone', [404, { error: 'unknown_id' }])
    await run(); await later()
    for (let i = 0; i < 2; i++) await later() // 'bad' is skipped, 'bad2' still has tries left
    expect(cursor()).toBeUndefined()
    await later()
    expect(cursor()).toBe('c1') // two failing tasks don't keep resetting each other
    expect(tasks.rows.get('gone')).toMatchObject({ completeness: { attempts: 'lost' } })
    expect(logged()).toContain('task bad skipped after 3 tries')

    pages.set('c1', { next: 'c2', more: false, tasks: [task('t3')] })
    answers.set('t3', [503, {}])
    for (let i = 0; i < 4; i++) await later()
    expect(cursor()).toBe('c1')
    answers.delete('t3'); h.down = true // the mark can't be written either: the database, not the task
    for (let i = 0; i < 4; i++) await later()
    expect(cursor()).toBe('c1')
  })

  it('waits a day for an older dispatcher', async () => {
    pages.set('', { tasks: [task('t1')] })
    await run(); await later()
    expect([fetchMock.mock.calls.length, tasks.rows.size, cursor()]).toEqual([1, 0, undefined])
  })

  it('is off without the variables or with capture switched off, and says so once', async () => {
    h.on = false
    await run(); await later()
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    await later(); await later()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledTimes(2)
  })
})
