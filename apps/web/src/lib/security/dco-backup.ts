/**
 * DCO Longhorn backup jobs (docs/design/dco-visibility.md §5.8, §9). The k8s inventory poll already fetches
 * `dco_k8s_snapshot`; its `longhorn` part is mirrored into BackupJob here: rolling rate and ETA from progress
 * samples, stalled / failed events, and the link from a running backup to the open power window that keeps its
 * NAS on. Read-only. Titles are static: backup, volume and error text only reach rawEvent.
 */
import { prisma } from '@/lib/db'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'
import { DCO_ENV_SOURCES } from './dco-sources'

export interface LonghornPart {
  ok: boolean
  items: {
    backups: Array<{ name: string; state: string | null; progress: number | null; volume: string | null; size: number | null; createdAt: string | null; error: string | null }> | null
    volumes: Array<{ name: string; size: number | null; actualSize: number | null; recurringJobs: string[] }> | null
    recurringJobs: Array<{ name: string; task: string | null; groups: string[] }> | null
  }
}
/** [epochMs, progress %] recorded when the progress changed. */
export type Sample = [number, number]

const MIN = 60_000
export const MAX_SAMPLES = 20
/** A backup is stalled when its progress is unchanged for longer than max(30 min, 3 × the observed time per 1 %). */
export const STALL_FLOOR_MS = 30 * MIN, STALL_FACTOR = 3
/** Before a second progress value has been seen there is no pace to scale by: allow this long at the first value. */
export const STALL_UNKNOWN_PACE_MS = 2 * 60 * MIN
/** Backups of one recurring-job run start within this gap after the previous one finished (sequential volumes). */
const RUN_GAP_MS = 6 * 60 * MIN
const TERMINAL = new Set(['Completed', 'Error'])

/** Record a progress observation: a new sample only when it changed; progress going backwards means the backup restarted. */
export function recordSample(samples: Sample[], now: number, progress: number): Sample[] {
  const last = samples[samples.length - 1]
  if (!last || progress < last[1]) return [[now, progress]]
  return progress === last[1] ? samples : [...samples, [now, progress] as Sample].slice(-MAX_SAMPLES)
}

/** Time per 1 % over the sample window (null until progress has moved between two samples). */
export function msPerPercent(samples: Sample[]): number | null {
  const a = samples[0], b = samples[samples.length - 1]
  return a && b && b[1] > a[1] ? (b[0] - a[0]) / (b[1] - a[1]) : null
}

/** Rolling rate (bytes/s) and ETA; ETA counts from the last progress change, so it is stable between polls. */
export function estimate(samples: Sample[], sizeBytes: number | null): { rateBps: number | null; etaAt: Date | null } {
  const pace = msPerPercent(samples), last = samples[samples.length - 1]
  if (!pace || !last) return { rateBps: null, etaAt: null }
  return { rateBps: sizeBytes ? Math.round(sizeBytes / 100 / (pace / 1000)) : null, etaAt: new Date(last[0] + (100 - last[1]) * pace) }
}

export function stalled(samples: Sample[], now: number): boolean {
  const last = samples[samples.length - 1], pace = msPerPercent(samples)
  if (!last) return false
  return now - last[0] > (pace === null ? STALL_UNKNOWN_PACE_MS : Math.max(STALL_FLOOR_MS, STALL_FACTOR * pace))
}

/** Volumes of each backup recurring job, split into done / remaining for the run in progress (none when nothing is running). */
export function runSummaries(lh: LonghornPart['items'], jobs: Array<{ volume: string; state: string; startedAt: Date | null; completedAt: Date | null }>) {
  const latest = new Map<string, (typeof jobs)[number]>()
  for (const j of jobs) { const c = latest.get(j.volume); if (!c || (j.startedAt?.getTime() ?? 0) > (c.startedAt?.getTime() ?? 0)) latest.set(j.volume, j) }
  return (lh.recurringJobs ?? []).filter(r => r.task === 'backup').flatMap(r => {
    const vols = (lh.volumes ?? []).filter(v => v.recurringJobs.includes(`recurring-job.longhorn.io/${r.name}`) || r.groups.some(g => v.recurringJobs.includes(`recurring-job-group.longhorn.io/${g}`)))
    const mine = vols.flatMap(v => latest.get(v.name) ?? []).sort((a, b) => (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0))
    if (!mine.some(j => !TERMINAL.has(j.state))) return []
    // Walk back from the newest while each backup began soon after the previous one ended: that chain is this run.
    const run = [mine[0]]
    for (const j of mine.slice(1)) {
      const next = run[run.length - 1]
      if (!j.completedAt || !next.startedAt || next.startedAt.getTime() - j.completedAt.getTime() > RUN_GAP_MS) break
      run.push(j)
    }
    const done = run.filter(j => j.state === 'Completed').length
    return [{ job: r.name, done, remaining: vols.length - done }]
  })
}

const toBig = (v: number | null) => (v == null ? null : BigInt(Math.round(v)))

export async function syncBackups(envId: string, lh: LonghornPart, now = new Date()) {
  const { backups, volumes } = lh.items
  if (!lh.ok || !backups) return // a failed listing is not "no backups": keep the last state, let the health row go stale
  const baseKey = `dco.backup.baselined.${envId}`
  const baselined = (await getConfigJson<boolean>(baseKey)) === true
  const vol = new Map((volumes ?? []).map(v => [v.name, v]))
  const prior = new Map((await prisma.backupJob.findMany({ where: { environmentId: envId } })).map(r => [r.name, r]))
  const windowRun = await openLinkedRun()
  const live: Array<{ name: string; volume: string; state: string; startedAt: Date | null; completedAt: Date | null; etaAt: Date | null; progress: number }> = []
  for (const b of backups) {
    const old = prior.get(b.name), was = old && { progress: old.progress, state: old.state }
    const state = b.state || 'Unknown', progress = b.progress ?? 0
    const terminal = TERMINAL.has(state)
    const samples = terminal ? ((old?.samples as Sample[] | null) ?? []) : recordSample((old?.samples as Sample[] | null) ?? [], now.getTime(), progress)
    const v = vol.get(b.volume ?? '')
    const { rateBps, etaAt } = terminal ? { rateBps: null, etaAt: null } : estimate(samples, b.size || v?.actualSize || v?.size || null)
    const completedAt = state === 'Completed' ? old?.completedAt ?? now : null
    const startedAt = old?.startedAt ?? now
    const running = !terminal
    const data = { volume: b.volume ?? '', state, progress, sizeBytes: toBig(b.size || v?.actualSize || v?.size || null), rateBps: toBig(rateBps), etaAt, startedAt, completedAt, samples, windowRunId: running && windowRun ? windowRun.id : null }
    if (old) await prisma.backupJob.update({ where: { id: old.id }, data }); else await prisma.backupJob.create({ data: { environmentId: envId, name: b.name, ...data } })
    live.push({ name: b.name, volume: data.volume, state, startedAt, completedAt, etaAt, progress })

    const raw = { environmentId: envId, backup: b.name, volume: b.volume, state, progress, rateBps, etaAt, startedAt, lastProgressAt: samples.length ? new Date(samples[samples.length - 1][0]) : null, assetId: windowRun?.assetId ?? null, error: b.error }
    const isStalled = state === 'InProgress' && stalled(samples, now.getTime())
    const key = (t: string) => `dco.backup.${t}:${envId}:${b.name}`
    if (isStalled) await emit('dco.backup.stalled', 'longhorn_backups', 50, 'Backup stalled: no progress', key('stalled'), raw, now, envId)
    else if (was && (was.progress !== progress || (TERMINAL.has(state) && !TERMINAL.has(was.state))) && await prisma.securityEvent.findFirst({ where: { dedupKey: key('stalled'), source: 'longhorn_backups' }, select: { id: true } })) {
      await emit('dco.backup.stalled', 'longhorn_backups', 50, 'Backup stalled (progress resumed)', key('stalled'), { ...raw, resumedAt: now }, now, envId)
    }
    if (state === 'Error' && baselined) await emit('dco.backup.failed', 'longhorn_backups', 60, 'Backup failed', key('failed'), raw, now, envId)
  }
  // A backup that left the listing (deleted, or pruned by retention) while running is gone, not still running.
  const names = new Set(backups.map(b => b.name))
  await prisma.backupJob.updateMany({ where: { environmentId: envId, state: { notIn: ['Completed', 'Error', 'Gone'] }, name: { notIn: [...names] } }, data: { state: 'Gone', etaAt: null, rateBps: null, windowRunId: null } })

  await setConfigJson(`dco.backup.runs.${envId}`, runSummaries(lh.items, live))
  if (windowRun) await linkWindow(windowRun, live.filter(j => !TERMINAL.has(j.state)), now, envId)
  await prisma.environmentSourceHealth.upsert({ where: { environmentId_source: { environmentId: envId, source: 'longhorn_backups' } }, update: { lastSeenAt: now }, create: { environmentId: envId, source: 'longhorn_backups', lastSeenAt: now, staleAfterMs: DCO_ENV_SOURCES.longhorn_backups } })
  if (!baselined) await setConfigJson(baseKey, true)
}

type WindowRun = { id: string; assetId: string; openedAt: Date; expectedOffAt: Date | null; maxDurationMin: number; detail: unknown }
/** The newest open run of a window flagged `linkBackups` (the backups of this install all target that window's NAS). */
async function openLinkedRun(): Promise<WindowRun | null> {
  const windows = await prisma.powerWindow.findMany({ where: { linkBackups: true } })
  if (!windows.length) return null
  const runs = (await prisma.powerWindowRun.findMany({ where: { windowId: { in: windows.map(w => w.id) }, closedAt: null } })).sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
  const r = runs[0], w = r && windows.find(x => x.id === r.windowId)
  return r && w ? { id: r.id, assetId: w.assetId, openedAt: r.openedAt, expectedOffAt: r.expectedOffAt, maxDurationMin: w.maxDurationMin, detail: r.detail } : null
}

/** Record "kept on by backup X, ETA Y" on the run, and raise one `window_overrun` event when the last ETA is past the run's expected-off. */
async function linkWindow(run: WindowRun, active: Array<{ name: string; etaAt: Date | null; progress: number }>, now: Date, envId: string) {
  if (!active.length) return
  const lastEta = active.every(j => j.etaAt) ? new Date(Math.max(...active.map(j => j.etaAt!.getTime()))) : null // unknown while any ETA is
  const backups = active.map(j => ({ name: j.name, progress: j.progress, etaAt: j.etaAt }))
  const detail = { ...((run.detail as object | null) ?? {}), backups, backupsEtaAt: lastEta }
  if (JSON.stringify(detail) !== JSON.stringify(run.detail)) await prisma.powerWindowRun.update({ where: { id: run.id }, data: { detail } })
  const limit = Math.min(run.expectedOffAt?.getTime() ?? Infinity, run.openedAt.getTime() + run.maxDurationMin * MIN)
  const asset = await prisma.asset.findUnique({ where: { id: run.assetId } })
  if (!lastEta || lastEta.getTime() <= limit || !asset || (asset.muteUntil && asset.muteUntil > now)) return
  await emit('dco.backup.window_overrun', 'longhorn_backups', 50, 'Backup will overrun its power window', `dco.backup.window_overrun:${run.id}`, { environmentId: envId, assetId: asset.id, src_ip: asset.primaryIp, runId: run.id, backups, etaAt: lastEta, windowOffAt: new Date(limit) }, now, envId)
}
