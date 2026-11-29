import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { setConfigJson } from './dco-config'
import { estimate, msPerPercent, recordSample, runSummaries, stalled, syncBackups, type LonghornPart, type Sample } from './dco-backup'

const T0 = new Date('2026-11-22T00:00:00Z').getTime(), MIN = 60_000, TB = 1e12
const at = (min: number) => new Date(T0 + min * MIN)

describe('rate / ETA / stall maths', () => {
  it('derives pace, rolling rate and ETA from progress changes', () => {
    // samples[0] is only when the backup was first seen: the pace runs from the first change (10 → 11 at +10 min, 13 at +70 min)
    const s: Sample[] = [[T0, 10], [T0 + 10 * MIN, 11], [T0 + 70 * MIN, 13]] // 2 % per hour → 30 min per 1 %
    expect(msPerPercent(s)).toBe(30 * MIN)
    const e = estimate(s, 1_000_000_000)
    expect(e.rateBps).toBe(Math.round(1e9 / 100 / 1800)) // 1 % of the size per 30 min
    expect(e.etaAt).toEqual(new Date(T0 + 70 * MIN + 87 * 30 * MIN)) // 87 % left at the last change
  })
  it('has no rate or ETA before progress has moved', () => {
    expect(estimate([[T0, 0]], 5 * TB)).toEqual({ rateBps: null, etaAt: null })
    expect(estimate([[T0, 10], [T0 + MIN, 11]], 5 * TB)).toEqual({ rateBps: null, etaAt: null }) // first-seen time is not a progress time
    expect(estimate([], null)).toEqual({ rateBps: null, etaAt: null })
  })
  it('records only changes, resets on a restart and keeps a rolling window', () => {
    let s = recordSample([], T0, 3)
    expect(recordSample(s, T0 + MIN, 3)).toBe(s)
    s = recordSample(s, T0 + MIN, 4)
    expect(recordSample(s, T0 + 2 * MIN, 1)).toEqual([[T0 + 2 * MIN, 1]])
    for (let i = 5; i < 60; i++) s = recordSample(s, T0 + i * MIN, i)
    expect(s).toHaveLength(20)
    expect(s[s.length - 1]).toEqual([T0 + 59 * MIN, 59])
  })
  it('a 5 TB backup at 24 MB/s does not count as stalled between 1 % steps, but does when it really stops', () => {
    const pct = (5 * TB / 100) / 24e6 * 1000 // ≈ 34.7 min per 1 %
    const s: Sample[] = [0, 1, 2, 3].map(i => [T0 + i * pct, i] as Sample)
    const last = s[3][0]
    expect(stalled(s, last + pct + MIN)).toBe(false) // a full step with nothing: normal here, though over the 30 min floor
    expect(pct).toBeGreaterThan(30 * MIN)
    expect(stalled(s, last + 3 * pct - MIN)).toBe(false)
    expect(stalled(s, last + 3 * pct + MIN)).toBe(true)
    expect(estimate(s, 5 * TB).rateBps).toBeGreaterThan(23.9e6)
    expect(estimate(s, 5 * TB).rateBps).toBeLessThan(24.1e6)
  })
  it('a fast backup stalls after the 30 min floor; one with no observed pace after 2 h', () => {
    const fast: Sample[] = [[T0, 10], [T0 + 2 * MIN, 20], [T0 + 4 * MIN, 30]]
    expect(stalled(fast, T0 + 33 * MIN)).toBe(false) // 4 min + 30 min floor
    expect(stalled(fast, T0 + 35 * MIN)).toBe(true)
    expect(stalled([[T0, 0]], T0 + 119 * MIN)).toBe(false)
    expect(stalled([[T0, 0]], T0 + 121 * MIN)).toBe(true)
    expect(stalled([[T0, 10], [T0 + MIN, 11]], T0 + 119 * MIN)).toBe(false) // first seen mid-percent: still no pace after one change
  })
  it('a fast stretch lowers the threshold to the floor; a slow stretch after it is flagged at the floor', () => {
    const s: Sample[] = [[T0, 10], [T0 + MIN, 11], [T0 + 2 * MIN, 12], [T0 + 3 * MIN, 13]]
    expect(stalled(s, T0 + 3 * MIN + 29 * MIN)).toBe(false)
    expect(stalled(s, T0 + 3 * MIN + 31 * MIN)).toBe(true)
  })
})

const bk = (name: string, state: string, progress: number, extra: object = {}) => ({ name, state, progress, volume: 'vol-a', size: 5 * TB, createdAt: null, error: null, ...extra })
const lh = (backups: any[], extra: Partial<LonghornPart['items']> = {}): LonghornPart => ({
  ok: true,
  items: { backups, volumes: [{ name: 'vol-a', size: 6 * TB, actualSize: 5 * TB, recurringJobs: ['recurring-job.longhorn.io/weekly'] }, { name: 'vol-b', size: 1, actualSize: 1, recurringJobs: ['recurring-job-group.longhorn.io/media'] }], recurringJobs: [{ name: 'weekly', task: 'backup', groups: [] }, { name: 'bulk', task: 'backup', groups: ['media'] }], ...extra },
})
const events = () => h.db.t.securityEvent

beforeEach(async () => {
  h.db = fakeDb()
  h.db.prisma.environmentSourceHealth = { upsert: vi.fn(async () => ({})), count: vi.fn(async () => 1) }
  await setConfigJson('dco.k8s', { environmentIds: ['env', 'env2'] })
})

describe('syncBackups', () => {
  it('first sync mirrors rows without failed events; a later Error raises exactly one failed event with a static title', async () => {
    await syncBackups('env', lh([bk('backup-old', 'Error', 0, { error: 'secret-ish text' }), bk('backup-1', 'InProgress', 5)]), at(0))
    expect(events()).toEqual([])
    expect(h.db.t.backupJob).toHaveLength(2)
    expect(h.db.prisma.environmentSourceHealth.upsert).toHaveBeenCalledTimes(1)
    await syncBackups('env', lh([bk('backup-old', 'Error', 0), bk('backup-1', 'Error', 5, { error: 'rpc: connection <script>' })]), at(1))
    await syncBackups('env', lh([bk('backup-old', 'Error', 0), bk('backup-1', 'Error', 5, { error: 'rpc: connection <script>' })]), at(2))
    const failed = events().filter((e: any) => e.type === 'dco.backup.failed')
    // backup-old was already Error when Orion first looked: history, not an alert
    expect(failed.map((e: any) => e.dedupKey)).toEqual(['dco.backup.failed:env:backup-1'])
    for (const e of failed) { expect(e).toMatchObject({ severity: 60, source: 'longhorn_backups', title: 'Backup failed', environmentId: 'env' }); expect(e.title).not.toMatch(/backup-|rpc|script/) }
    expect(failed[0].rawEvent.error).toBe('rpc: connection <script>')
  })

  it('tracks progress, rate and ETA, then stalls only after the pace-scaled threshold, and recovers', async () => {
    const pct = Math.round((5 * TB / 100) / 24e6 / 60) // minutes per 1 % at 24 MB/s
    let t = 0
    await syncBackups('env', lh([bk('b1', 'InProgress', 0)]), at(t))
    for (let p = 1; p <= 3; p++) { t += pct; await syncBackups('env', lh([bk('b1', 'InProgress', p)]), at(t)) }
    const row = h.db.t.backupJob[0]
    expect(Number(row.rateBps)).toBeGreaterThan(23e6)
    expect(Number(row.rateBps)).toBeLessThan(25e6)
    expect(row.etaAt.getTime()).toBeCloseTo(T0 + (3 + 97) * pct * MIN, -4)
    // 35 min with no change is normal at this pace…
    for (const m of [10, 30, 34, 2 * pct]) await syncBackups('env', lh([bk('b1', 'InProgress', 3)]), at(t + m))
    expect(events()).toEqual([])
    // …but not forever.
    await syncBackups('env', lh([bk('b1', 'InProgress', 3)]), at(t + 3 * pct + 1))
    expect(events().map((e: any) => [e.type, e.severity, e.title])).toEqual([['dco.backup.stalled', 50, 'Backup stalled: no progress']])
    await syncBackups('env', lh([bk('b1', 'InProgress', 3)]), at(t + 3 * pct + 3)) // still stalled: one event, not a new one
    expect(events()).toHaveLength(1)
    await syncBackups('env', lh([bk('b1', 'InProgress', 4)]), at(t + 3 * pct + 5))
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Backup stalled (progress resumed)')
  })

  it('a failed or missing Longhorn listing changes nothing; a running backup that disappears is Gone', async () => {
    await syncBackups('env', lh([bk('b1', 'InProgress', 5)]), at(0))
    await syncBackups('env', { ok: false, items: { backups: null, volumes: null, recurringJobs: null } }, at(1))
    expect(h.db.t.backupJob[0].state).toBe('InProgress')
    expect(h.db.prisma.environmentSourceHealth.upsert).toHaveBeenCalledTimes(1)
    await syncBackups('env', lh([]), at(2))
    expect(h.db.t.backupJob[0]).toMatchObject({ state: 'Gone', etaAt: null })
  })

  it('links a running backup to the open linkBackups window and flags an overrun once', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'nas', kind: 'nas', name: 'nas', primaryIp: '10.0.0.7' } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 600, graceMin: 30, heartbeatEveryMin: 5, linkBackups: true } })
    await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'other', ownerRef: 'o', maxDurationMin: 1, linkBackups: false } })
    const run = await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), expectedOffAt: at(300), status: 'open' } })
    await syncBackups('env', lh([bk('b1', 'InProgress', 0)]), at(0))
    await syncBackups('env', lh([bk('b1', 'InProgress', 1)]), at(60))
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(120)) // 1 % per hour: ETA ≈ 98 h past that, far past expected-off
    expect(h.db.t.backupJob[0].windowRunId).toBe(run.id)
    const eta = new Date(at(120).getTime() + 98 * 60 * MIN)
    expect(run.detail.backups).toEqual({ env: [{ name: 'b1', progress: 2, etaAt: eta }] })
    expect(run.detail.backupsEtaAt).toEqual(eta)
    expect(run.detail.runs.env).toMatchObject([{ job: 'weekly', done: 0, remaining: 1 }])
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(121))
    const over = events().filter((e: any) => e.type === 'dco.backup.window_overrun')
    expect(over).toHaveLength(1)
    expect(over[0]).toMatchObject({ severity: 50, title: 'Backup will overrun its power window', dedupKey: `dco.backup.window_overrun:${run.id}` })
    expect(over[0].rawEvent).toMatchObject({ assetId: a.id, runId: run.id })
    expect(over[0].rawEvent.runs).toMatchObject([{ job: 'weekly', remaining: 1 }])
  })

  it('no overrun event when the ETA is inside the window, or the NAS is muted', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'nas', kind: 'nas', name: 'nas' } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 600, linkBackups: true } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), expectedOffAt: at(300), status: 'open' } })
    await syncBackups('env', lh([bk('b1', 'InProgress', 10)]), at(0))
    await syncBackups('env', lh([bk('b1', 'InProgress', 20)]), at(10))
    await syncBackups('env', lh([bk('b1', 'InProgress', 30)]), at(20)) // 1 min per % → done at ~90 min
    expect(events()).toEqual([])
    a.muteUntil = at(1000)
    await syncBackups('env', lh([bk('b1', 'InProgress', 31)]), at(300))
    expect(events()).toEqual([])
  })
})

describe('syncBackups: edge cases', () => {
  const nas = async (expectedOffMin = 300) => {
    const a = await h.db.prisma.asset.create({ data: { key: 'nas', kind: 'nas', name: 'nas', primaryIp: '10.0.0.7' } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 200_000, linkBackups: true } })
    const run = await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), expectedOffAt: at(expectedOffMin), status: 'open' } })
    return { a, w, run }
  }
  const cfg = (key: string) => JSON.parse(h.db.t.securityConfig.find((r: any) => r.key === key).value)

  it('a backup first seen mid-percent at 24 MB/s per 5 TB does not stall while it moves one percent per ~35 min', async () => {
    await syncBackups('env', lh([bk('b1', 'InProgress', 10)]), at(0))
    await syncBackups('env', lh([bk('b1', 'InProgress', 11)]), at(1)) // first-seen time is not a progress time: no pace yet
    await syncBackups('env', lh([bk('b1', 'InProgress', 11)]), at(32))
    await syncBackups('env', lh([bk('b1', 'InProgress', 12)]), at(36))
    await syncBackups('env', lh([bk('b1', 'InProgress', 12)]), at(71))
    expect(events()).toEqual([])
  })

  it('a backup stuck in Pending is flagged after the unknown-pace allowance', async () => {
    await syncBackups('env', lh([bk('p', 'Pending', 0)]), at(0))
    await syncBackups('env', lh([bk('p', 'Pending', 0)]), at(119))
    expect(events()).toEqual([])
    await syncBackups('env', lh([bk('p', 'Pending', 0)]), at(121))
    expect(events().map((e: any) => e.title)).toEqual(['Backup stalled: no progress'])
  })

  it('completion clears rate, ETA and the window link, recovers the stall and empties the run detail', async () => {
    const { run } = await nas(100_000)
    for (const [m, p] of [[0, 0], [10, 1], [20, 2]]) await syncBackups('env', lh([bk('b1', 'InProgress', p)]), at(m))
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(51))
    expect(events().map((e: any) => e.title)).toEqual(['Backup stalled: no progress'])
    expect(run.detail.backups.env).toHaveLength(1)
    await syncBackups('env', lh([bk('b1', 'Completed', 100)]), at(60))
    expect(h.db.t.backupJob[0]).toMatchObject({ state: 'Completed', rateBps: null, etaAt: null, windowRunId: null, completedAt: at(60) })
    expect(events().map((e: any) => e.title)).toEqual(['Backup stalled (progress resumed)'])
    expect(run.detail).toMatchObject({ backups: {}, runs: {}, backupsEtaAt: null })
  })

  it('a stall that ends in Error stays titled as a stall, and a second stall is a new event', async () => {
    for (const [m, p] of [[0, 0], [10, 1], [20, 2]]) await syncBackups('env', lh([bk('b1', 'InProgress', p)]), at(m))
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(51))
    await syncBackups('env', lh([bk('b1', 'Error', 2)]), at(60))
    expect(events().map((e: any) => e.title).sort()).toEqual(['Backup failed', 'Backup stalled: no progress'])

    h.db = fakeDb(); h.db.prisma.environmentSourceHealth = { upsert: vi.fn(async () => ({})), count: vi.fn(async () => 1) }; await setConfigJson('dco.k8s', { environmentIds: ['env'] })
    for (const [m, p] of [[0, 0], [10, 1], [20, 2]]) await syncBackups('env', lh([bk('b1', 'InProgress', p)]), at(m))
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(51))
    await syncBackups('env', lh([bk('b1', 'InProgress', 3)]), at(60))
    expect(events().map((e: any) => e.title)).toEqual(['Backup stalled (progress resumed)'])
    await syncBackups('env', lh([bk('b1', 'InProgress', 4)]), at(61)) // later progress does not touch the old event again
    await syncBackups('env', lh([bk('b1', 'InProgress', 4)]), at(140))
    expect(events().map((e: any) => e.title)).toEqual(['Backup stalled (progress resumed)', 'Backup stalled: no progress'])
    expect(new Set(events().map((e: any) => e.dedupKey)).size).toBe(2)
  })

  it('the overrun counts known ETAs only, so a Pending backup does not hide it, and it recovers once', async () => {
    const { run } = await nas()
    const two = (p: number, pending = true) => lh([bk('b1', 'InProgress', p), ...(pending ? [bk('p', 'Pending', 0, { volume: 'vol-b' })] : [])])
    for (const [m, p] of [[0, 0], [60, 1], [120, 2]]) await syncBackups('env', two(p), at(m))
    const over = () => events().filter((e: any) => e.type === 'dco.backup.window_overrun').map((e: any) => e.title)
    expect(over()).toEqual(['Backup will overrun its power window'])
    run.expectedOffAt = at(100_000)
    await syncBackups('env', two(2), at(121))
    await syncBackups('env', two(2), at(122))
    expect(over()).toEqual(['Backup will overrun its power window (back on schedule)'])
  })

  it('an overrun that did not happen is retitled when the backups finish inside the window', async () => {
    await nas()
    const over = () => events().filter((e: any) => e.type === 'dco.backup.window_overrun').map((e: any) => e.title)
    for (const [m, p] of [[0, 0], [60, 1], [120, 2]]) await syncBackups('env', lh([bk('b1', 'InProgress', p)]), at(m))
    expect(over()).toEqual(['Backup will overrun its power window'])
    await syncBackups('env', lh([bk('b1', 'Completed', 100)]), at(200))
    expect(over()).toEqual(['Backup will overrun its power window (back on schedule)'])
  })

  it('a disabled environment gets no rows back and its ETA no longer counts toward the overrun', async () => {
    const { run } = await nas()
    for (const [m, p] of [[0, 0], [60, 1], [120, 2]]) await syncBackups('env2', lh([bk('slow', 'InProgress', p)]), at(m))
    expect(run.detail.backupsEtaAt).not.toBeNull()
    await setConfigJson('dco.k8s', { environmentIds: ['env'] }) // env2 disabled
    for (const [m, p] of [[121, 10], [122, 20], [123, 30]]) await syncBackups('env', lh([bk('fast', 'InProgress', p)]), at(m))
    expect(Object.keys(run.detail.backups)).toEqual(['env'])
    expect(run.detail.backupsEtaAt.getTime()).toBeLessThan(at(300).getTime())
    h.db.prisma.environmentSourceHealth.count.mockResolvedValue(0)
    const before = h.db.t.backupJob.length
    await syncBackups('env2', lh([bk('slow', 'InProgress', 3)]), at(124))
    expect(h.db.t.backupJob).toHaveLength(before)
  })

  it('a disabled environment\'s entries leave the run when the remaining environment has no active backup', async () => {
    const { run } = await nas()
    for (const [m, p] of [[0, 0], [60, 1], [120, 2]]) await syncBackups('env2', lh([bk('slow', 'InProgress', p)]), at(m))
    expect(run.detail.backupsEtaAt).not.toBeNull()
    await setConfigJson('dco.k8s', { environmentIds: ['env'] }) // env2 disabled
    await syncBackups('env', lh([bk('b1', 'Completed', 100)]), at(121))
    expect(run.detail.backups).toEqual({})
    expect(run.detail.backupsEtaAt).toBeNull()
  })

  it('an Error present at the baseline stays history after the rows are deleted and the baseline reset', async () => {
    await syncBackups('env', lh([bk('old', 'Error', 0)]), at(0))
    await syncBackups('env', lh([bk('old', 'Error', 0)]), at(1))
    h.db.t.backupJob.length = 0 // the Sources PUT deleted the rows and reset the baseline
    await setConfigJson('dco.backup.baselined.env', false)
    await syncBackups('env', lh([bk('old', 'Error', 0)]), at(2))
    expect(events()).toEqual([])
  })

  it('counts the volumes still to start, at the current rate, toward the overrun', async () => {
    await nas()
    const items = (p: number) => lh([bk('b2', 'InProgress', p, { volume: 'vol-b', size: 1e12 })], { volumes: [
      { name: 'vol-b', size: 1e12, actualSize: 1e12, recurringJobs: ['recurring-job-group.longhorn.io/media'] },
      { name: 'vol-c', size: 5e12, actualSize: 5e12, recurringJobs: ['recurring-job-group.longhorn.io/media'] }] })
    for (const [m, p] of [[0, 0], [10, 10], [20, 20]]) await syncBackups('env', items(p), at(m)) // vol-b alone ends at ~100 min, inside the window
    const over = events().filter((e: any) => e.type === 'dco.backup.window_overrun')
    expect(over).toHaveLength(1) // vol-c: 5 TB at ~170 MB/s → ~8 h more, past the 300 min expected-off
    expect(over[0].rawEvent.runs[0]).toMatchObject({ job: 'bulk', done: 0, remaining: 2 })
  })

  it('keeps each environment\'s backups on the run, and does not write to a run that was closed meanwhile', async () => {
    const { run } = await nas()
    await syncBackups('env', lh([bk('b1', 'InProgress', 1)]), at(1))
    await syncBackups('env2', lh([bk('b2', 'InProgress', 1)]), at(2))
    expect(Object.keys(run.detail.backups).sort()).toEqual(['env', 'env2'])
    run.closedAt = at(3); run.detail = { closeReason: 'owner' }
    await syncBackups('env', lh([bk('b1', 'InProgress', 2)]), at(4))
    expect(run.detail).toEqual({ closeReason: 'owner' })
  })

  it('does not rewrite unchanged rows, prunes finished ones that left the listing, and keeps Longhorn\'s own time for history', async () => {
    const spy = vi.spyOn(h.db.prisma.backupJob, 'update')
    const hist = bk('hist', 'Completed', 100, { createdAt: '2026-11-01T00:00:00Z' })
    await syncBackups('env', lh([hist, bk('old', 'Completed', 100)]), at(0))
    await syncBackups('env', lh([hist, bk('old', 'Completed', 100)]), at(1))
    expect(spy).not.toHaveBeenCalled()
    expect(h.db.t.backupJob.find((r: any) => r.name === 'hist')).toMatchObject({ startedAt: null, completedAt: new Date('2026-11-01T00:00:00Z') })
    await syncBackups('env', lh([hist]), at(2))
    expect(h.db.t.backupJob.map((r: any) => r.name)).toEqual(['hist'])
  })

  it('an in-progress backup wins the run summary over a historical one of the same volume seen in the same poll', async () => {
    await syncBackups('env', lh([bk('hist', 'Completed', 100), bk('b1', 'InProgress', 3)]), at(0))
    expect(cfg('dco.backup.runs.env')).toMatchObject([{ job: 'weekly', done: 0, remaining: 1 }])
  })

  it('records why a failed listing failed, clears it on success, and does not recreate a disabled environment\'s health row', async () => {
    await syncBackups('env', { ok: false, error: 'forbidden', items: { backups: null, volumes: null, recurringJobs: null } }, at(0))
    expect(cfg('dco.backup.status.env')).toMatchObject({ lastError: 'forbidden' })
    await syncBackups('env', lh([]), at(1))
    expect(cfg('dco.backup.status.env')).toMatchObject({ lastError: null })
    h.db.prisma.environmentSourceHealth.upsert.mockClear()
    h.db.prisma.environmentSourceHealth.count.mockResolvedValue(0) // the Sources PUT deleted the environment's rows mid-run
    await syncBackups('env', lh([]), at(2))
    expect(h.db.prisma.environmentSourceHealth.upsert).not.toHaveBeenCalled()
  })
})

describe('runSummaries', () => {
  const j = (volume: string, state: string, s: number, c: number | null) => ({ volume, state, startedAt: at(s), completedAt: c === null ? null : at(c) })
  it('counts the volumes of the run in progress as done / remaining, per recurring job and group', () => {
    const items = lh([]).items
    // vol-a finished last week (a previous run); vol-b is running now → this run has done 0 of the 1 group volume
    expect(runSummaries(items, [j('vol-a', 'Completed', 0, 100), j('vol-b', 'InProgress', 20_000, null)])).toEqual([{ job: 'bulk', done: 0, remaining: 1, endsAt: null }])
    // sequential chain: first finished, second started right after
    const it2 = { ...items, volumes: [...items.volumes!, { name: 'vol-c', size: 1, actualSize: 1, recurringJobs: ['recurring-job-group.longhorn.io/media'] }] }
    expect(runSummaries(it2, [j('vol-b', 'Completed', 20_000, 20_100), j('vol-c', 'InProgress', 20_110, null)])).toEqual([{ job: 'bulk', done: 1, remaining: 1, endsAt: null }])
  })
  it('adds the time for volumes that have not started yet to the running one ETA', () => {
    const items = lh([]).items
    const it2 = { ...items, volumes: [...items.volumes!, { name: 'vol-c', size: 2e9, actualSize: 1e9, recurringJobs: ['recurring-job-group.longhorn.io/media'] }] }
    const eta = at(500)
    const running = { ...j('vol-b', 'InProgress', 20_000, null), etaAt: eta, rateBps: 1e6 }
    expect(runSummaries(it2, [running])).toEqual([{ job: 'bulk', done: 0, remaining: 2, endsAt: new Date(eta.getTime() + 1000 * 1000) }])
    expect(runSummaries(it2, [{ ...running, rateBps: null }])[0].endsAt).toBeNull()
  })
  it('does not queue a volume whose own backup is already running (concurrency > 1)', () => {
    const items = lh([]).items
    const it2 = { ...items, volumes: [{ name: 'vol-b', size: 1e12, actualSize: 1e12, recurringJobs: ['recurring-job-group.longhorn.io/media'] }, { name: 'vol-c', size: 5e12, actualSize: 5e12, recurringJobs: ['recurring-job-group.longhorn.io/media'] }] }
    const eta = at(500), run = (volume: string) => ({ ...j(volume, 'InProgress', 20_000, null), etaAt: eta, rateBps: 1e6 })
    expect(runSummaries(it2, [run('vol-b'), run('vol-c')])[0]).toMatchObject({ job: 'bulk', done: 0, remaining: 2, endsAt: eta })
  })
  it('on a start-time tie, the unfinished backup is the volume\'s latest', () => {
    expect(runSummaries(lh([]).items, [j('vol-a', 'InProgress', 5, null), j('vol-a', 'Completed', 5, 6)])).toEqual([{ job: 'weekly', done: 0, remaining: 1, endsAt: null }])
  })
  it('nothing running → no run', () => expect(runSummaries(lh([]).items, [j('vol-a', 'Completed', 0, 10)])).toEqual([]))
})
