import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const match = (r: Row, where: Row): boolean => Object.entries(where).every(([k, v]) =>
    k === 'OR' ? v.some((w: Row) => match(r, w)) : v?.notIn ? !v.notIn.includes(r[k]) : v?.path ? r[k]?.[v.path[0]] === v.equals : v?.gt !== undefined ? r[k] > v.gt : v?.in ? v.in.includes(r[k]) : v?.not !== undefined ? r[k] != null && r[k] !== v.not : (r[k] ?? null) === v)
  const table = (...key: string[]) => {
    const rows = new Map<string, Row>()
    return {
      rows,
      createMany: async ({ data, skipDuplicates }: Row) => { for (const r of data) { const k = key.map(c => r[c]).join(' '); if (!rows.has(k)) rows.set(k, { ...r }); else if (!skipDuplicates) throw new Error('unique constraint') } },
      updateMany: async ({ where, data }: Row) => {
        if (data.repo === 'poison' || h.down) throw new Error('invalid value')
        const hit = [...rows.values()].filter(r => match(r, where))
        hit.forEach(r => Object.assign(r, data))
        return { count: hit.length }
      },
      // As Prisma orders by the given columns; nulls last.
      findMany: async ({ where, take, orderBy = [] }: Row) => [...rows.values()].filter(r => match(r, where)).sort((a, b) => {
        for (const [col, o] of [orderBy].flat().flatMap((x: Row) => Object.entries<any>(x))) {
          const [x, y] = [a[col], b[col]]
          if (x === y) continue
          if (x == null || y == null) return x == null ? 1 : -1
          return (x < y ? -1 : 1) * ((o.sort ?? o) === 'desc' ? -1 : 1)
        }
        return 0
      }).slice(0, take),
      findUnique: async ({ where }: Row) => [...rows.values()].find(r => match(r, where)) ?? null,
      findFirst: async ({ where }: Row) => [...rows.values()].find(r => match(r, where)) ?? null,
      upsert: async ({ where, create }: Row) => { rows.set(where.id, create) },
    }
  }
  const db = { factoryTask: table('id'), factoryAttempt: table('taskId', 'n'), factoryTranscript: table('id'), dispatcherCursor: table('id'), dispatcherGap: table('after', 'before', 'reason'), factoryGateRound: table('taskId', 'entry'), factoryFinding: table('taskId', 'entry', 'findingId') }
  return { on: true, transcripts: true, stop: false, down: false, db, waits: [] as number[] }
})
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/worker/state', () => ({ isStopping: () => h.stop }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: async (key: string) =>
  key === 'factory.logs.enabled' ? h.on : key === 'factory.logs.transcripts.enabled' ? h.transcripts : key.endsWith('perMinute') ? 30 : 60 }))
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { h.waits.push(ms); vi.setSystemTime(Date.now() + ms) } }))

const fetchMock = vi.fn()
const pages = new Map<string, unknown>() // cursor -> list answer
const answers = new Map<string, [number, unknown, Record<string, string>?]>() // task id ('' for the list) -> answer
let onAttempts = (_id: string) => {}
let onGate = (_id: string) => {}
const gates = new Map<string, [number, unknown]>() // task id -> gate answer
const task = (id: string, extra: object = {}) => ({ id, repo: 'o/r', state: 'done', role: 'work', created_at: '2027-01-01T00:00:00Z', ...extra })
const attempt = { n: 1, kind: 'build', model: 'm', ended_at: null, usage: { input_tokens: 5, cost_usd: 0.5 }, transcripts: [{ id: 'x1', gz_bytes: 9, complete: false }] }
const { factoryTask: tasks, factoryAttempt: attempts, factoryTranscript: transcripts, dispatcherCursor: cursors } = h.db
const cursor = () => cursors.rows.get('tasks')?.cursor
const { dispatcherGap: gaps, factoryGateRound: rounds, factoryFinding: findings } = h.db
const gateAsked = () => fetchMock.mock.calls.flatMap(c => String(c[0]).match(/tasks\/(\w+)\/gate$/)?.[1] ?? [])
const row = (id: string) => tasks.rows.get(id)!
const asked = (id: string) => fetchMock.mock.calls.filter(c => String(c[0]).endsWith(`/tasks/${id}/attempts`)).length
const list = (next: string, ...ids: string[]) => ({ next, more: false, tasks: ids.map(id => task(id)) })
const captured = { record: 'captured', brief: 'captured', attempts: 'captured', transcripts: 'pending' }
/** Tasks already stored and marked to be read again. */
const marked = (...ids: string[]) => tasks.createMany({ data: ids.map(id => ({ id, repo: 'o/r', completeness: { reread: 'pending' } })) })
const logged = () => [console.warn, console.error].flatMap(f => vi.mocked(f).mock.calls).join('\n')
let run: () => Promise<void>
const after = (ms: number) => { vi.setSystemTime(Date.now() + ms); return run() }
/** The next run, past the sync interval and any backoff but a daily one. */
const later = () => after(10 * 60_000)
const HOUR = 60 * 60_000

beforeEach(async () => {
  Object.values(h.db).forEach(t => t.rows.clear()); pages.clear(); answers.clear(); gates.clear(); onAttempts = () => {}; onGate = () => {}
  Object.assign(h, { on: true, transcripts: true, stop: false, down: false, waits: [] })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset().mockImplementation(async (input: string) => {
    const url = new URL(input)
    const [, , , , id, item] = url.pathname.split('/')
    if (item === 'gate') {
      onGate(id)
      const [status, body] = gates.get(id) ?? [200, { state: null, rounds: [] }]
      return new Response(JSON.stringify(body), { status })
    }
    if (id) onAttempts(id)
    const [status, body, headers] = answers.get(id ?? '') ?? (id
      ? [200, { brief: 'use password=hunter2x', attempts: [{ ...attempt, transcripts: [{ ...attempt.transcripts[0], id: `x${id.slice(1)}` }] }] }]
      : [200, pages.get(url.searchParams.get('cursor')!) ?? { next: url.searchParams.get('cursor'), more: false, tasks: [] }])
    return new Response(JSON.stringify(body), { status, headers })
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
    expect(String(fetchMock.mock.calls[0][0])).toContain('limit=20')
    for (const [, init] of fetchMock.mock.calls) expect(init).toMatchObject({ headers: { Authorization: 'Bearer observer-token' }, redirect: 'error' })
    expect(tasks.rows.get('t2')).toMatchObject({ role: 'fix', originTask: 't1', brief: 'use password=[REDACTED]', attemptCount: 1, completeness: { brief: 'captured', attempts: 'captured', transcripts: 'pending' } })
    expect(attempts.rows.get('t1 1')).toMatchObject({ inputTokens: 5, outputTokens: null, costUsd: 0.5, endedAt: null })
    expect(logged()).toContain('scrubbed 1 secret(s) from task t1')
    expect(logged()).not.toContain('hunter2x')

    expect(gaps.rows.size).toBe(0)

    pages.set('c2', { next: 'c3', more: false, reset: true, tasks: [task('t1', { state: 'failed', gate_state: 'open', summary: 'password=hunter3x', error: 'password=hunter4x' })] })
    await later()
    expect([tasks.rows.size, attempts.rows.size, transcripts.rows.size, cursor()]).toEqual([2, 2, 2, 'c3'])
    expect(tasks.rows.get('t1')).toMatchObject({ state: 'failed', completeness: { gate: 'captured' } })
    expect(logged()).toContain('started again')
    expect([...gaps.rows.values()]).toEqual([{ reason: 'task_list_reset', after: 'c2', before: 'c3' }])
    expect(row('t1')).toMatchObject({ summary: 'password=[REDACTED]', error: 'password=[REDACTED]' })
  })

  it('keeps the truncated flags and the models, scrubbed and capped, and marks an over-long brief', async () => {
    const usage = { truncated: true, models: { 'password=hunter5x': ['password=hunter6x', 3] } }
    const cut = { n: 2, kind: 'fix', usage: { models: 'm'.repeat(20_000) }, transcripts: [{ id: 'x2', truncated: false }] }
    answers.set('t1', [200, { brief: 'b'.repeat(256_001), attempts: [{ ...attempt, usage, transcripts: [{ id: 'x1', truncated: true }] }, cut] }])
    pages.set('', list('c1', 't1'))
    await run()
    expect(attempts.rows.get('t1 1')).toMatchObject({ usageTruncated: true, usageModels: { 'password=[REDACTED]': ['password=[REDACTED]', 3] } })
    expect(attempts.rows.get('t1 2')).toMatchObject({ usageTruncated: null, usageModels: '[too large]' })
    expect([transcripts.rows.get('x1')!.truncated, transcripts.rows.get('x2')!.truncated]).toEqual([true, false])
    expect(row('t1').completeness.brief).toBe('too large')
  })

  it('never writes a purged task, attempt or transcript again', async () => {
    await tasks.createMany({ data: [{ id: 't1', repo: 'kept', purgedAt: new Date() }] })
    await attempts.createMany({ data: [{ taskId: 't2', n: 1, purgedAt: new Date() }] })
    await transcripts.createMany({ data: [{ id: 'x1', status: 'purged' }] })
    answers.set('t2', [200, { attempts: [{ ...attempt, transcripts: [{ id: 'x2' }] }] }])
    pages.set('', list('c1', 't1', 't2', 't3'))
    await run()
    expect(transcripts.rows.has('x2')).toBe(false)
    expect(row('t2').completeness).toEqual({ record: 'captured', brief: 'not available', attempts: 'purged', transcripts: 'purged' })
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
    expect(row('bad').completeness).toMatchObject({ brief: 'pending', attempts: 'pending', transcripts: 'pending' })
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

  it('keeps a skipped task whose record was not stored marked as lost until the list sends it again', async () => {
    pages.set('', { next: 'c1', more: false, tasks: [task('t1', { repo: 'poison' })] })
    await run(); await later(); await later()
    expect([cursor(), row('t1').completeness.record]).toEqual(['c1', 'lost'])
    await after(HOUR)
    expect(row('t1').completeness).toEqual({ ...captured, record: 'lost' })
    pages.set('c1', list('c2', 't1'))
    await later()
    expect(row('t1').completeness).toEqual(captured)
  })

  it('does not let several failing tasks of one page add up their backoff', async () => {
    const ids = ['t1', 't2', 't3', 't4', 't5']
    ids.forEach(id => answers.set(id, [500, {}]))
    pages.set('', list('c1', ...ids))
    for (let i = 0; i < 30; i++) await after(10_000)
    expect(cursor()).toBe('c1')
  })

  it('goes on to the next marked task after one the dispatcher is too busy for', async () => {
    await marked('a1', 'a2')
    answers.set('a1', [503, {}])
    await run()
    expect([asked('a1'), asked('a2')]).toEqual([1, 0])
    await later()
    expect([asked('a1'), asked('a2')]).toEqual([1, 1])
    expect(row('a2').completeness).toMatchObject({ attempts: 'captured' })
  })

  it('does not read a marked task again once it is purged', async () => {
    await marked('t1')
    answers.set('t1', [500, {}])
    await run()
    row('t1').purgedAt = new Date()
    await after(HOUR)
    expect(asked('t1')).toBe(1)
  })

  it.each(['stop', 'on'] as const)('stops between two marked tasks (%s)', async flag => {
    await marked('a1', 'a2')
    onAttempts = () => { h[flag] = flag === 'stop' }
    await run()
    expect([asked('a1'), asked('a2')]).toEqual([1, 0])
  })

  it('reads no marked task in the run that finds the list unavailable', async () => {
    await marked('t1')
    answers.set('', [404, {}])
    await run()
    expect([fetchMock.mock.calls.length, asked('t1')]).toEqual([1, 0])
  })

  it('writes nothing for a task purged while its attempts are requested', async () => {
    pages.set('', list('c1', 't1'))
    onAttempts = id => { row(id).purgedAt = new Date() }
    await run()
    expect([asked('t1'), attempts.rows.size, transcripts.rows.size, cursor()]).toEqual([1, 0, 0, 'c1'])
  })

  it('logs the scrubbed secrets of a task whose store fails', async () => {
    pages.set('', { next: 'c1', more: false, tasks: [task('t1', { summary: 'password=hunter7x' })] })
    answers.set('t1', [500, {}])
    await run()
    expect(logged()).toContain('scrubbed 1 secret(s) from task t1')
    expect(logged()).not.toContain('hunter7x')
  })

  it('reads a skipped task again without the list sending it, at most hourly', async () => {
    pages.set('', list('c1', 't1'))
    answers.set('t1', [500, {}])
    await run(); await later(); await later()
    expect([cursor(), asked('t1')]).toEqual(['c1', 3])
    expect(logged()).toContain('HTTP 500 from /api/v1/tasks/t1/attempts')
    await later()
    expect(asked('t1')).toBe(3) // just skipped
    await after(HOUR)
    expect(asked('t1')).toBe(4) // still failing: left as it is
    await later()
    expect(asked('t1')).toBe(4)
    answers.delete('t1')
    await after(HOUR)
    expect(row('t1').completeness).toEqual(captured)
  })

  it('tries a task again daily while attempts are not served', async () => {
    pages.set('', list('c1', 't1'))
    answers.set('t1', [404, {}])
    await run(); await after(HOUR)
    expect([cursor(), asked('t1'), row('t1').completeness.attempts]).toEqual(['c1', 1, 'not available'])
    answers.delete('t1')
    await after(24 * HOUR)
    expect(row('t1').completeness).toEqual(captured)
  })

  it.each([['failures', [500, {}], 3], ['a lost task', [404, { error: 'unknown_id' }], 1]] as const)('keeps what was captured after %s', async (_, answer, runs) => {
    pages.set('', list('c1', 't1'))
    await run()
    pages.set('c1', { next: 'c2', more: false, tasks: [task('t1', { gate_state: 'open' })] })
    answers.set('t1', [...answer])
    for (let i = 0; i < runs; i++) await later()
    expect([cursor(), row('t1').brief]).toEqual(['c2', 'use password=[REDACTED]'])
    expect(row('t1').completeness).toMatchObject({ brief: 'captured', attempts: 'captured' })
  })

  it('keeps the brief when a later answer has none', async () => {
    pages.set('', list('c1', 't1'))
    await run()
    pages.set('c1', list('c2', 't1'))
    answers.set('t1', [200, { attempts: [] }])
    await later()
    expect([cursor(), row('t1').brief, row('t1').completeness.brief]).toEqual(['c2', 'use password=[REDACTED]', 'captured'])
  })

  it('marks the gate pending and the transcripts off when it skips a task while transcripts are switched off', async () => {
    h.transcripts = false
    pages.set('', list('c1', 't1'))
    await run()
    pages.set('c1', { next: 'c2', more: false, tasks: [task('t1', { gate_state: 'open' })] })
    answers.set('t1', [500, {}]); gates.set('t1', [500, {}])
    await later(); await later(); await later()
    expect([cursor(), transcripts.rows.get('x1')!.status]).toEqual(['c2', 'off'])
    expect(row('t1').completeness).toEqual({ ...captured, transcripts: 'off', gate: 'pending', reread: 'pending' })
  })

  it('records no gap when the first run is answered with a reset', async () => {
    pages.set('', { ...list('c1', 't1'), reset: true })
    await run()
    expect([cursor(), gaps.rows.size]).toEqual(['c1', 0])
  })

  it('gives a skipped task that comes again three tries', async () => {
    pages.set('', list('c1', 't1'))
    answers.set('t1', [500, {}])
    await run(); await later(); await later()
    pages.set('c1', list('c2', 't1'))
    await later(); await later()
    expect(cursor()).toBe('c1')
    await later()
    expect(cursor()).toBe('c2')
  })

  it('derives the transcripts item from the stored rows, and reopens those listed while switched off', async () => {
    h.transcripts = false
    pages.set('', list('c1', 't1'))
    await run()
    expect([transcripts.rows.get('x1')!.status, row('t1').completeness.transcripts]).toEqual(['off', 'off'])
    h.transcripts = true
    await later()
    expect([transcripts.rows.get('x1')!.status, row('t1').completeness.transcripts]).toEqual(['pending', 'pending'])
    transcripts.rows.get('x1')!.status = 'captured'
    pages.set('c1', list('c2', 't1'))
    await later()
    expect(row('t1').completeness.transcripts).toBe('captured')
  })

  it('does not request a stored task again while its page is retried, unless it changed', async () => {
    pages.set('', list('c1', 't1', 't2'))
    answers.set('t2', [503, {}])
    await run(); await later()
    expect([asked('t1'), asked('t2')]).toEqual([1, 2])
    pages.set('', { next: 'c1', more: false, tasks: [task('t1', { state: 'failed' }), task('t2')] })
    await later()
    expect(asked('t1')).toBe(2)
  })

  it.each(['stop', 'on'] as const)('stops inside a page (%s) and finishes it later without doubles', async flag => {
    pages.set('', list('c1', 't1', 't2'))
    onAttempts = () => { h[flag] = flag === 'stop' }
    await run()
    expect([tasks.rows.size, cursor()]).toEqual([1, undefined])
    onAttempts = () => {}
    h[flag] = flag !== 'stop'
    await later()
    expect([tasks.rows.size, attempts.rows.size, asked('t1'), cursor()]).toEqual([2, 2, 1, 'c1'])
  })

  it('waits for the sync interval, the backoff and Retry-After', async () => {
    await run(); await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    answers.set('', [500, {}])
    await later(); await after(4000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    answers.set('', [503, {}, { 'retry-after': '200' }])
    await after(2000); await after(190_000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await after(15_000)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each([401, 429])('never skips a task for a rejected token or a rate limit (%i)', async status => {
    pages.set('', list('c1', 't1'))
    answers.set('t1', [status, {}])
    for (let i = 0; i < 5; i++) await later()
    expect([cursor(), row('t1').completeness]).toEqual([undefined, undefined])
  })

  it('sends nothing to a URL with a password, and does not log it', async () => {
    vi.stubEnv('DISPATCHER_EVENTS_URL', 'https://user:hunter8x@dispatcher.example.com')
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(logged()).toContain('without credentials')
    expect(logged()).not.toContain('hunter8x')
  })

  it('does not log the token of a failing request', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause: new Error('bad header observer-token') }))
    await run()
    expect(logged()).toContain('fetch failed')
    expect(logged()).not.toContain('observer-token')
  })

  it("never puts the id '..' into a request's path", async () => {
    pages.set('', list('c1', '..'))
    await run()
    expect([fetchMock.mock.calls.length, tasks.rows.size, cursor()]).toEqual([1, 0, 'c1'])
  })

  it.each([['without "next"', 200, { tasks: [task('t1')] }], ['with a 404', 404, {}]])('waits a day for an older dispatcher %s', async (_, status, body) => {
    answers.set('', [status, body])
    await run(); await later()
    expect([fetchMock.mock.calls.length, tasks.rows.size, cursor()]).toEqual([1, 0, undefined])
    await after(24 * HOUR)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('is off without the variables or with capture switched off, and says so once', async () => {
    h.on = false
    await run(); await later()
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    await later(); await later()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledTimes(2)
  })

  it('stores whether the variables are set, never what they hold, also while capture is off', async () => {
    h.on = false
    const link = () => cursors.rows.get('tasks-connection')?.cursor
    const upsert = vi.spyOn(cursors, 'upsert')
    await run(); await later()
    expect([link(), upsert.mock.calls.length]).toEqual(['set', 1])
    vi.stubEnv('DISPATCHER_EVENTS_TOKEN', '')
    await later()
    expect(link()).toBe('unset')
  })

  it('goes on syncing when the connection state cannot be stored, and tries again', async () => {
    vi.spyOn(cursors, 'upsert').mockRejectedValueOnce(new Error('database down'))
    pages.set('', list('c1', 't1'))
    await expect(run()).resolves.toBeUndefined()
    expect([cursor(), cursors.rows.has('tasks-connection')]).toEqual(['c1', false])
    expect(logged()).toContain('connection state not stored')
    await later()
    expect(cursors.rows.get('tasks-connection')?.cursor).toBe('set')
  })

  it("writes the 'tasks' row also for a page with an unchanged cursor: its time is the last sync", async () => {
    await cursors.upsert({ where: { id: 'tasks' }, create: { id: 'tasks', cursor: 'c1' } })
    const upsert = vi.spyOn(cursors, 'upsert')
    await run()
    expect(upsert).toHaveBeenCalledWith({ where: { id: 'tasks' }, create: { id: 'tasks', cursor: 'c1' }, update: { cursor: 'c1' } })
  })
})

describe('factory transcript rows', () => {
  it('fetches a settled transcript again only when its announced sha256 changes, and never a purged one', async () => {
    const announce = async (cursorFrom: string, sha256: string) => {
      answers.set('t1', [200, { attempts: [{ ...attempt, transcripts: [{ id: 'x1', sha256 }, { id: 'x2', sha256 }] }] }])
      pages.set(cursorFrom, list(`${cursorFrom}n`, 't1'))
      await later()
    }
    await announce('', 'aa')
    Object.assign(transcripts.rows.get('x1')!, { status: 'captured' })
    Object.assign(transcripts.rows.get('x2')!, { status: 'purged' })
    await announce('n', 'aa')
    expect(transcripts.rows.get('x1')!.status).toBe('captured')
    await announce('nn', 'bb')
    expect([...transcripts.rows.values()].map(r => [r.status, r.sourceSha256])).toEqual([['pending', 'bb'], ['purged', 'aa']])
  })
})

describe('factory gate sync', () => {
  const finding = { id: 1, severity: 'high', file: 'a/b.ts', line: 3, title: 't', body: 'password=hunter9x' }
  const entry = (extra: object = {}) => ({ round: 1, kind: 'review', at: '2027-01-01T00:00:00Z', verdict: 'changes', task_id: 'r1', model: 'm', high: 1, medium: 0, low: 0, findings: [finding], ...extra })
  const serve = (id: string, ...entries: object[]) => gates.set(id, [200, { state: 'open', rounds: entries }])
  const open = (next: string, id = 't1') => ({ next, more: false, tasks: [task(id, { gate_state: 'open' })] })
  /** Tasks as stored before gates were read; a later name is a newer task. */
  const old = (...ids: string[]) => tasks.createMany({ data: ids.map((id, i) => ({ id, repo: 'o/r', createdAt: new Date(i * 1000), completeness: { gate: 'pending' } })) })
  const gateOf = (...ids: string[]) => ids.map(id => row(id).completeness.gate)

  it('stores the entries of a round and their findings, scrubbed, and an entry added later without doubles', async () => {
    const secret = { ...finding, file: 'a/password=hunterAx', title: 'password=hunterBx', body: `password=hunter9x ${'b'.repeat(64_000)}` }
    const two = [entry({ findings: [secret] }), entry({ kind: 'precheck', task_id: 'r2' })]
    serve('t1', ...two)
    pages.set('', open('c1'))
    await run()
    expect([rounds.rows.size, findings.rows.size, ...gateOf('t1')]).toEqual([2, 2, 'captured'])
    const stored = [...findings.rows.values()][0]
    expect(stored).toMatchObject({ round: 1, findingId: '1', file: 'a/password=[REDACTED]', line: 3, title: 'password=[REDACTED]' })
    expect(stored.body).toBe(`password=[REDACTED] ${'b'.repeat(64_000)}`.slice(0, 64_000) + '…[truncated]')
    expect([...rounds.rows.values()][1]).toMatchObject({ entry: '1:precheck:2027-01-01T00:00:00Z:r2', reviewTaskId: 'r2', verdict: 'changes', high: 1 })
    expect(logged()).not.toContain('hunter9x')

    serve('t1', ...two, two[1]) // an exact repeat is an entry of its own
    pages.set('c1', open('c2'))
    await later()
    expect([rounds.rows.size, findings.rows.size]).toEqual([3, 3])
    expect([...rounds.rows.values()][2].entry).toBe('1:precheck:2027-01-01T00:00:00Z:r2:2')
  })

  it('catches up newest first, over a restart, asking only for gates, and then stops', async () => {
    const ids = Array.from({ length: 22 }, (_, i) => `a${i + 1}`)
    await old(...ids)
    await run()
    expect(gateAsked()).toEqual(ids.slice(2).reverse())
    vi.resetModules()
    run = (await import('./factory-tasks')).runFactoryTasks
    await later(); await later()
    expect(gateAsked().slice(20)).toEqual(['a2', 'a1'])
    expect(gateOf('a1', 'a22')).toEqual(['captured', 'captured'])
    expect(fetchMock.mock.calls.filter(c => String(c[0]).endsWith('/attempts'))).toEqual([])
  })

  it('stores no gate entry for a task without one', async () => {
    pages.set('', list('c1', 't1'))
    await run()
    expect([gateAsked(), rounds.rows.size, row('t1').completeness.gate]).toEqual([[], 0, undefined])
    await old('a1')
    await later()
    expect([rounds.rows.size, ...gateOf('a1')]).toEqual([0, 'captured'])
  })

  it('never writes a purged task, entry or finding again', async () => {
    await old('t1')
    row('t1').purgedAt = new Date()
    await old('t2')
    await rounds.createMany({ data: [{ taskId: 't2', entry: '1:review:2027-01-01T00:00:00Z:r1', purgedAt: new Date() }] })
    serve('t2', entry(), entry({ round: null }))
    await run()
    expect([gateAsked(), rounds.rows.size, findings.rows.size, ...gateOf('t2')]).toEqual([['t2'], 1, 0, 'purged'])
    expect([...rounds.rows.values()][0]).not.toHaveProperty('verdict')

    pages.set('', open('c1', 't2')) // an entry added later is still read
    serve('t2', entry(), entry({ round: 2 }))
    await later()
    expect([rounds.rows.size, findings.rows.size, ...gateOf('t2')]).toEqual([2, 1, 'captured'])
  })

  it('leaves a purged finding under a live entry as it is', async () => {
    const key = { taskId: 't1', entry: '1:review:2027-01-01T00:00:00Z:r1' }
    await old('t1')
    await rounds.createMany({ data: [key] })
    await findings.createMany({ data: [{ ...key, findingId: '1', purgedAt: 'then' }] })
    serve('t1', entry())
    await run()
    expect([...findings.rows.values()]).toEqual([{ ...key, findingId: '1', purgedAt: 'then' }])
    expect(gateOf('t1')).toEqual(['captured'])
  })

  it('leaves out what has no usable number, and stores the rest', async () => {
    const huge = 99_999_999_999
    const bad = [{ ...finding, line: huge }, { ...finding, id: undefined }]
    serve('t1', entry({ high: huge, findings: bad }), entry({ round: huge }), entry({ round: 2 }))
    pages.set('', open('c1'))
    await run()
    expect([...rounds.rows.values()].map(r => [r.round, r.high])).toEqual([[1, null], [2, 1]])
    expect([...findings.rows.values()].map(f => f.line)).toEqual([null, 3])
    expect(gateOf('t1')).toEqual(['captured'])
    expect(logged()).toContain('left out a finding without a usable id in task t1')
  })

  it('writes nothing for a task purged while its gate is requested', async () => {
    await old('t1')
    serve('t1', entry())
    onGate = id => { row(id).purgedAt = new Date() }
    await run()
    expect([gateAsked(), rounds.rows.size, findings.rows.size, ...gateOf('t1')]).toEqual([['t1'], 0, 0, 'pending'])
  })

  it('stops at a busy dispatcher, marking nothing, and asks that task again after a few minutes', async () => {
    await old('a1', 'a2')
    gates.set('a2', [503, {}])
    await run()
    expect([gateAsked(), ...gateOf('a1', 'a2')]).toEqual([['a2'], 'pending', 'pending'])
    gates.clear()
    await after(60_000)
    expect([gateAsked(), ...gateOf('a1', 'a2')]).toEqual([['a2', 'a1'], 'captured', 'pending'])
    await later()
    expect(gateOf('a2')).toEqual(['captured'])
  })

  it.each(['stop', 'on'] as const)('stops between two gates (%s)', async flag => {
    await old('a1', 'a2'); onGate = () => { h[flag] = flag === 'stop' }
    await run(); expect([gateAsked(), ...gateOf('a1')]).toEqual([['a2'], 'pending'])
  })

  it('asks for a captured gate once, however often its attempts are read again', async () => {
    pages.set('', open('c1')); answers.set('t1', [404, {}]); serve('t1', entry())
    await run(); await after(25 * HOUR); await after(25 * HOUR)
    expect([asked('t1'), gateAsked().length, ...gateOf('t1')]).toEqual([3, 1, 'captured'])
  })

  it('asks again for a gate when the list sends the task again: at once, or with the re-read of a skipped task', async () => {
    pages.set('', open('c1')); gates.set('t1', [500, {}])
    await run(); gates.clear(); pages.set('c1', open('c2'))
    await later()
    expect([gateAsked().length, ...gateOf('t1')]).toEqual([2, 'captured'])
    pages.set('c2', { ...open('c3'), tasks: [task('t1', { gate_state: 'open', repo: 'poison' })] })
    await later(); await later(); await later(); await after(2 * HOUR)
    expect([cursor(), gateAsked().length]).toEqual(['c3', 3])
  })

  it.each([['nothing', undefined, 'lost'], ['a live entry', null, 'captured'], ['only purged entries', 'then', 'purged']])(
    'marks a task the dispatcher no longer knows, with %s stored', async (_, purgedAt, status) => {
      await old('t1')
      if (purgedAt !== undefined) await rounds.createMany({ data: [{ taskId: 't1', entry: 'e', purgedAt }] })
      gates.set('t1', [404, { error: 'unknown_id' }])
      await run()
      expect(gateOf('t1')).toEqual([status])
    })

  it('asks an older dispatcher once a day, and catches up once it serves gates', async () => {
    await old('a1', 'a2')
    gates.set('a1', [404, {}]); gates.set('a2', [404, {}])
    await run(); await later()
    expect([gateAsked(), ...gateOf('a1', 'a2')]).toEqual([['a2'], 'not available', 'not available'])
    gates.clear()
    await after(24 * HOUR)
    expect(gateOf('a1', 'a2')).toEqual(['captured', 'captured'])
  })

  it.each([[500, {}], [200, { state: 'open' }]])('tries a failing gate (%i) again hourly, without holding up the others or losing the re-read mark', async (code, body) => {
    await old('a1', 'a2')
    row('a2').completeness.reread = 'not available'
    answers.set('a2', [404, {}])
    gates.set('a2', [code, body])
    await run(); await later()
    expect([gateAsked(), ...gateOf('a1', 'a2')]).toEqual([['a2', 'a1'], 'captured', 'pending'])
    gates.clear()
    await after(HOUR)
    expect(row('a2').completeness).toMatchObject({ gate: 'captured', reread: 'not available' })
  })
})
