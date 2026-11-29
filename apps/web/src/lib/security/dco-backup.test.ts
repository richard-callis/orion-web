import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { estimate, msPerPercent, recordSample, runSummaries, stalled, syncBackups, type LonghornPart, type Sample } from './dco-backup'

const T0 = new Date('2026-11-22T00:00:00Z').getTime(), MIN = 60_000, TB = 1e12
const at = (min: number) => new Date(T0 + min * MIN)

describe('rate / ETA / stall maths', () => {
  it('derives pace, rolling rate and ETA from progress changes', () => {
    const s: Sample[] = [[T0, 10], [T0 + 60 * MIN, 12]] // 2 % per hour → 30 min per 1 %
    expect(msPerPercent(s)).toBe(30 * MIN)
    const e = estimate(s, 1_000_000_000)
    expect(e.rateBps).toBe(Math.round(1e9 / 100 / 1800)) // 1 % of the size per 30 min
    expect(e.etaAt).toEqual(new Date(T0 + 60 * MIN + 88 * 30 * MIN)) // 88 % left at the last change
  })
  it('has no rate or ETA before progress has moved', () => {
    expect(estimate([[T0, 0]], 5 * TB)).toEqual({ rateBps: null, etaAt: null })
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
    const fast: Sample[] = [[T0, 10], [T0 + 2 * MIN, 20]]
    expect(stalled(fast, T0 + 31 * MIN)).toBe(false) // 2 min + 30 min floor
    expect(stalled(fast, T0 + 33 * MIN)).toBe(true)
    expect(stalled([[T0, 0]], T0 + 119 * MIN)).toBe(false)
    expect(stalled([[T0, 0]], T0 + 121 * MIN)).toBe(true)
  })
})

const bk = (name: string, state: string, progress: number, extra: object = {}) => ({ name, state, progress, volume: 'vol-a', size: 5 * TB, createdAt: null, error: null, ...extra })
const lh = (backups: any[], extra: Partial<LonghornPart['items']> = {}): LonghornPart => ({
  ok: true,
  items: { backups, volumes: [{ name: 'vol-a', size: 6 * TB, actualSize: 5 * TB, recurringJobs: ['recurring-job.longhorn.io/weekly'] }, { name: 'vol-b', size: 1, actualSize: 1, recurringJobs: ['recurring-job-group.longhorn.io/media'] }], recurringJobs: [{ name: 'weekly', task: 'backup', groups: [] }, { name: 'bulk', task: 'backup', groups: ['media'] }], ...extra },
})
const events = () => h.db.t.securityEvent

beforeEach(() => {
  h.db = fakeDb()
  h.db.t.backupJob = h.db.t.backupJob ?? []
  h.db.prisma.environmentSourceHealth = { upsert: vi.fn(async () => ({})) }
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
    expect(failed.map((e: any) => e.dedupKey).sort()).toEqual(['dco.backup.failed:env:backup-1', 'dco.backup.failed:env:backup-old'])
    for (const e of failed) { expect(e).toMatchObject({ severity: 60, source: 'longhorn_backups', title: 'Backup failed', environmentId: 'env' }); expect(e.title).not.toMatch(/backup-|rpc|script/) }
    expect(failed.find((e: any) => e.dedupKey.endsWith('backup-1')).rawEvent.error).toBe('rpc: connection <script>')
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
    await syncBackups('env', lh([bk('b1', 'InProgress', 1)]), at(60)) // 1 % per hour: ETA ≈ 99 h, far past expected-off
    expect(h.db.t.backupJob[0].windowRunId).toBe(run.id)
    expect(run.detail.backups).toEqual([{ name: 'b1', progress: 1, etaAt: new Date(at(60).getTime() + 99 * 60 * MIN) }])
    await syncBackups('env', lh([bk('b1', 'InProgress', 1)]), at(61))
    const over = events().filter((e: any) => e.type === 'dco.backup.window_overrun')
    expect(over).toHaveLength(1)
    expect(over[0]).toMatchObject({ severity: 50, title: 'Backup will overrun its power window', dedupKey: `dco.backup.window_overrun:${run.id}` })
    expect(over[0].rawEvent).toMatchObject({ assetId: a.id, runId: run.id })
  })

  it('no overrun event when the ETA is inside the window, or the NAS is muted', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'nas', kind: 'nas', name: 'nas' } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 600, linkBackups: true } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), expectedOffAt: at(300), status: 'open' } })
    await syncBackups('env', lh([bk('b1', 'InProgress', 10)]), at(0))
    await syncBackups('env', lh([bk('b1', 'InProgress', 20)]), at(10)) // 1 min per % → done at ~90 min
    expect(events()).toEqual([])
    a.muteUntil = at(1000)
    await syncBackups('env', lh([bk('b1', 'InProgress', 21)]), at(300))
    expect(events()).toEqual([])
  })
})

describe('runSummaries', () => {
  const j = (volume: string, state: string, s: number, c: number | null) => ({ volume, state, startedAt: at(s), completedAt: c === null ? null : at(c) })
  it('counts the volumes of the run in progress as done / remaining, per recurring job and group', () => {
    const items = lh([]).items
    // vol-a finished last week (a previous run); vol-b is running now → this run has done 0 of the 1 group volume
    expect(runSummaries(items, [j('vol-a', 'Completed', 0, 100), j('vol-b', 'InProgress', 20_000, null)])).toEqual([{ job: 'bulk', done: 0, remaining: 1 }])
    // sequential chain: first finished, second started right after
    const it2 = { ...items, volumes: [...items.volumes!, { name: 'vol-c', size: 1, actualSize: 1, recurringJobs: ['recurring-job-group.longhorn.io/media'] }] }
    expect(runSummaries(it2, [j('vol-b', 'Completed', 20_000, 20_100), j('vol-c', 'InProgress', 20_110, null)])).toEqual([{ job: 'bulk', done: 1, remaining: 1 }])
  })
  it('nothing running → no run', () => expect(runSummaries(lh([]).items, [j('vol-a', 'Completed', 0, 10)])).toEqual([]))
})
