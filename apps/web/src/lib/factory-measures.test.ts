import { describe, it, expect, vi } from 'vitest'
import { factoryMeasures, median, type Rows, type Task } from './factory-measures'
import { readFactoryMeasures } from './factory-measures-read'

const h = vi.hoisted(() => ({ calls: [] as any[], found: [] as unknown[] }))
vi.mock('@/lib/db', () => ({ prisma: new Proxy({}, { get: (_, model) => ({ findMany: async (args: object) => { h.calls.push({ model, ...args }); return model === 'factoryTask' ? h.found : [] } }) }) }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: async (key: string) => (key.endsWith('compareDays') ? 7 : 3) }))

const at = (hour: number) => new Date(Date.UTC(2027, 0, 1, hour))
const task = (id: string, over: Partial<Task> = {}): Task => ({ id, repo: 'o/r', profile: 'p', role: 'work', originTask: null, state: 'done',
  gateState: 'merged', gateRound: 1, prUrl: `https://git.example.com/pr/${id}`, attemptCount: 1, completeness: {}, createdAt: at(0), finishedAt: at(1), ...over })
/** One attempt of cost 1 for every task, unless `over` says otherwise. */
const measure = (tasks: Task[], over: Partial<Rows> = {}, minTasks = 3) => factoryMeasures(
  { tasks, attempts: tasks.map(t => ({ taskId: t.id, costUsd: 1 })), rounds: [], stages: [], slices: [], bugs: [], ...over },
  { from: at(0), to: at(24), minTasks })
const verdict = (taskId: string, v: string | null, kind = 'review') => ({ taskId, round: 1, kind, verdict: v })

describe('factory measures', () => {
  it('takes the middle of an odd count and the mean of the middle two of an even one', () => {
    expect(median([9, 1, 2], 3)).toEqual({ median: 2, of: 3, noData: 0 })
    expect(median([9, 1, 4, 2, null], 3)).toEqual({ median: 3, of: 4, noData: 1 })
  })

  it('shows only counts one below minTasks, and figures at exactly minTasks', () => {
    const tasks = [task('a'), task('b'), task('c', { gateRound: 2 })]
    expect(measure(tasks.slice(1))[0]).toMatchObject({ firstPass: { passed: 1, of: 2, percent: null }, rounds: { median: null, of: 2 }, costPerMergedPr: { median: null }, hoursPerMergedPr: { median: null } })
    expect(measure(tasks)[0]).toMatchObject({ firstPass: { passed: 2, of: 3, percent: 66 }, rounds: { median: 1 }, costPerMergedPr: { median: 1 }, hoursPerMergedPr: { median: 1 } })
  })

  it('shows approved work as waiting for merge, not as merged or never merged', () => {
    expect(measure([task('a', { gateState: 'approved' })])[0]).toMatchObject({ tasks: { waiting: 1, merged: 0 }, pullRequests: { waiting: 1, merged: 0 }, neverMerged: { of: 0, usd: null } })
  })

  it('counts one pull request once, with the cost of all its tasks and of their reviews', () => {
    const prUrl = 'https://git.example.com/pr/1'
    const tasks = [task('a', { gateState: 'superseded', prUrl }), task('b', { prUrl, createdAt: at(1), finishedAt: at(5) }),
      task('review', { role: 'review', originTask: 'b', prUrl: null, gateState: null })]
    expect(measure([task('vet', { role: 'vet', prUrl: null, gateState: null })])).toEqual([])
    expect(measure(tasks, {}, 1)[0]).toMatchObject({ tasks: { merged: 1, superseded: 1, done: 0 }, pullRequests: { merged: 1 }, costPerMergedPr: { median: 3, of: 1 }, hoursPerMergedPr: { median: 5 }, neverMerged: { of: 0 } })
  })

  it('shows each end apart and the cost of work never merged, and a missing cost is no data, not zero', () => {
    const ends = ['stuck', 'failed', 'closed', 'superseded'].map(gateState => task(gateState, { gateState }))
    expect(measure(ends)[0]).toMatchObject({ tasks: { stuck: 1, failed: 1, closed: 1, superseded: 1 }, neverMerged: { usd: 4, of: 4, noData: 0 } })
    const attempts = [{ taskId: 'a', costUsd: null }, { taskId: 'b', costUsd: 2 }]
    expect(measure([task('a'), task('b', { attemptCount: 2 })], { attempts }, 1)[0].costPerMergedPr).toEqual({ median: null, of: 0, noData: 2 })
    expect(measure([task('a', { gateState: 'stuck', completeness: { reread: 'pending' } })])[0].neverMerged).toEqual({ usd: null, of: 0, noData: 1 })
  })

  it('never counts an unknown state or verdict as passed or merged', () => {
    const [cell] = measure([task('a', { gateState: 'odd' }), task('b'), task('c', { gateState: null })], { rounds: [verdict('b', 'odd')] })
    expect(cell).toMatchObject({ tasks: { unknown: 1, merged: 1, done: 1 }, firstPass: { passed: 0, unknown: 2 }, pullRequests: { merged: 1, unknown: 2 }, neverMerged: { of: 0 } })
  })

  it('reads the gate entries: requested changes or a later round is not a first pass, and no round is no data', () => {
    const tasks = [task('a'), task('b', { gateRound: 0 }), task('c'), task('d', { gateRound: 0, gateState: null }), task('e', { gateState: null })]
    const rounds = [verdict('a', 'changes'), { ...verdict('b', 'approve'), round: 2 }, verdict('c', 'approve'), verdict('c', 'odd', 'merge_check')]
    expect(measure(tasks, { rounds })[0]).toMatchObject({ firstPass: { passed: 1, of: 3, noData: 2 }, rounds: { of: 4, noData: 1 } })
  })

  it('splits by kind of work, found by task id, and leaves open or older work out', () => {
    const tasks = [...['s', 'old', 'n', 'f', 'x'].map(id => task(id)), task('open', { gateState: 'open' }), task('gate', { gateState: 'reviewing' }), task('early', { finishedAt: new Date(0) })]
    const cells = measure(tasks, { stages: [{ stage: 'plan', taskId: 's', usage: null }], slices: [{ taskId: 'n', usage: { old: {} } }], bugs: [{ fixTaskId: 'f', fixUsage: null }] })
    expect(cells.map(c => [c.kind, c.tasks.merged + c.tasks.unknown])).toEqual([['bug fix', 1], ['other', 1], ['plan', 1], ['slice', 2]])
  })

  it('covers missing costs and verdicts, no gate or pull request, the period, an approval merged later and the repo', () => {
    const one = (over: Partial<Task> = {}, rows: Partial<Rows> = {}) => measure([task('a', over)], rows, 1)[0]
    expect([one({ attemptCount: null }), one({ attemptCount: 0 }, { attempts: [] })].map(c => c.costPerMergedPr.noData)).toEqual([1, 1])
    expect(one({ gateState: 'stuck', attemptCount: 0 }, { attempts: [] }).neverMerged).toEqual({ usd: null, of: 0, noData: 1 })
    expect(one({ createdAt: null }).hoursPerMergedPr).toEqual({ median: null, of: 0, noData: 1 })
    expect(one({}, { rounds: [verdict('a', null)] }).firstPass).toMatchObject({ passed: 0, unknown: 1 })
    expect(one({ gateState: null, state: 'failed' }).tasks).toMatchObject({ failed: 1, done: 0 })
    expect(one({ gateState: null, prUrl: null })).toMatchObject({ tasks: { done: 1 }, pullRequests: { unknown: 0 }, neverMerged: { of: 0 } })
    const pair = (a: Partial<Task>, b: Partial<Task>) => measure([task('a', { prUrl: 'pr', ...a }), task('b', { prUrl: 'pr', ...b })])[0]
    expect(pair({}, { finishedAt: at(30) }).pullRequests.merged).toBe(0)
    expect(pair({ gateState: 'approved' }, {}).tasks).toMatchObject({ merged: 2, waiting: 0 })
    expect(pair({ gateState: 'closed' }, { originTask: 'a', role: 'review', gateState: 'cancelled' })).toMatchObject({ pullRequests: { unknown: 0 }, neverMerged: { of: 1 } })
    expect(measure([task('a'), task('b', { repo: 'o/s' }), task('c', { profile: 'q' })])).toHaveLength(3)
  })

  it('reads the period of the settings in nine queries, without any text column', async () => {
    h.found = [task('a', { originTask: 'z' })]
    expect(await readFactoryMeasures(at(24))).toMatchObject({ from: new Date(at(24).getTime() - 7 * 86_400_000), minTasks: 3 })
    expect(h.calls).toHaveLength(9)
    expect(h.calls.slice(0, 6).map(c => c.where)).toEqual([{ finishedAt: { gte: new Date(at(24).getTime() - 7 * 86_400_000), lt: at(24) } }, { id: { in: ['z'] } },
      { OR: [{ prUrl: { in: ['https://git.example.com/pr/a'] } }, { originTask: { in: ['a'] } }] }, { originTask: { in: ['a'] } }, { taskId: { in: ['a'] } }, { taskId: { in: ['a'] } }])
    const columns = h.calls.flatMap(c => Object.keys(c.select))
    for (const text of ['brief', 'summary', 'error', 'logTail', 'body', 'title', 'report', 'description']) expect(columns).not.toContain(text)
  })
})
