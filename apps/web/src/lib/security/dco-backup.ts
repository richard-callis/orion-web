/**
 * DCO Longhorn backup jobs (docs/design/dco-visibility.md §5.8, §9). The k8s inventory poll already fetches
 * `dco_k8s_snapshot`; its `longhorn` part is mirrored into BackupJob here: rolling rate and ETA from progress
 * samples, stalled / failed events, and the link from a running backup to the open power window that keeps its
 * NAS on. Read-only. Titles are static: backup, volume and error text only reach rawEvent.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson, type K8sSettings } from './dco-config'
import { DCO_ENV_SOURCES } from './dco-sources'
import type { VolumeHealth } from './dco-storage'

export interface LonghornPart {
  ok: boolean
  error?: string
  items: {
    backups: Array<{ name: string; state: string | null; progress: number | null; volume: string | null; size: number | null; createdAt: string | null; error: string | null }> | null
    volumes: Array<{ name: string; size: number | null; actualSize: number | null; recurringJobs: string[] } & VolumeHealth> | null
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

/** Time per 1 % over the sample window. samples[0] is when Orion first saw the backup, not when it reached that value, so
 *  the pace starts at the first observed change (null until progress has moved twice). */
export function msPerPercent(samples: Sample[]): number | null {
  const a = samples.length >= 3 ? samples[1] : null, b = samples[samples.length - 1]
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
export function runSummaries(lh: LonghornPart['items'], jobs: Array<{ volume: string; state: string; startedAt: Date | null; completedAt: Date | null; etaAt?: Date | null; rateBps?: number | null }>) {
  const latest = new Map<string, (typeof jobs)[number]>()
  for (const j of jobs) {
    const c = latest.get(j.volume), t = j.startedAt?.getTime() ?? 0, ct = c?.startedAt?.getTime() ?? 0
    if (!c || t > ct || (t === ct && !TERMINAL.has(j.state))) latest.set(j.volume, j)
  }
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
    // Volumes of a sequential run have no Backup CR until their turn: add their size at the current rate to the running ETA.
    // A volume whose own backup is still running (concurrency > 1) is not queued: its ETA is already counted on its own.
    const queued = vols.filter(v => !run.some(j => j.volume === v.name) && TERMINAL.has(latest.get(v.name)?.state ?? 'Completed')).reduce((n, v) => n + (v.actualSize ?? v.size ?? 0), 0)
    const cur = run[0], endsAt = cur.etaAt && (queued === 0 ? cur.etaAt : cur.rateBps ? new Date(cur.etaAt.getTime() + queued / cur.rateBps * 1000) : null)
    return [{ job: r.name, done, remaining: vols.length - done, endsAt: endsAt ?? null }]
  })
}

const toBig = (v: number | null) => (v == null ? null : BigInt(Math.round(v)))
const sameAt = (a: Date | null | undefined, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null)
const STALLED = 'Backup stalled: no progress', OVERRUN = 'Backup will overrun its power window'

export async function syncBackups(envId: string, lh: LonghornPart, now = new Date()) {
  const { backups, volumes } = lh.items
  // An environment disabled mid-run (the Sources PUT deleted its rows) must not get its rows or window detail back.
  if (!(await prisma.environmentSourceHealth.count({ where: { environmentId: envId, source: 'k8s_inventory' } }))) return
  const stKey = `dco.backup.status.${envId}`
  if (!lh.ok || !backups) { // a failed listing is not "no backups": keep the last state, let the health row go stale, say why
    await setConfigJson(stKey, { lastError: (lh.error ?? 'backups listing failed').slice(0, 300), lastErrorAt: now.toISOString() })
    return
  }
  if ((await getConfigJson<{ lastError: string | null }>(stKey))?.lastError) await setConfigJson(stKey, { lastError: null, lastErrorAt: null })
  const baseKey = `dco.backup.baselined.${envId}`
  const baselined = (await getConfigJson<boolean>(baseKey)) === true
  const vol = new Map((volumes ?? []).map(v => [v.name, v]))
  const prior = new Map((await prisma.backupJob.findMany({ where: { environmentId: envId } })).map(r => [r.name, r]))
  const windowRun = await openLinkedRun()
  const live: Array<{ name: string; volume: string; state: string; startedAt: Date | null; completedAt: Date | null; etaAt: Date | null; rateBps: number | null; progress: number }> = []
  for (const b of backups) {
    const old = prior.get(b.name), was = old && { progress: old.progress, state: old.state }
    const state = b.state || 'Unknown', progress = b.progress ?? 0
    const terminal = TERMINAL.has(state)
    const os = (old?.samples as Sample[] | null) ?? []
    const samples = terminal ? os : recordSample(os, now.getTime(), progress)
    const v = vol.get(b.volume ?? '')
    const { rateBps, etaAt } = terminal ? { rateBps: null, etaAt: null } : estimate(samples, b.size || v?.actualSize || v?.size || null)
    // A row first seen already finished keeps Longhorn's own time, so history does not look like it all happened now.
    const created = b.createdAt && !isNaN(Date.parse(b.createdAt)) ? new Date(b.createdAt) : now
    const completedAt = state === 'Completed' ? old?.completedAt ?? (old ? now : created) : null
    const startedAt = old ? old.startedAt : terminal ? null : now
    const data = { volume: b.volume ?? '', state, progress, sizeBytes: toBig(b.size || v?.actualSize || v?.size || null), rateBps: toBig(rateBps), etaAt, startedAt, completedAt, samples, windowRunId: !terminal && windowRun ? windowRun.id : null }
    const unchanged = old && old.volume === data.volume && old.state === state && old.progress === progress && os.length === samples.length && os[os.length - 1]?.[0] === samples[samples.length - 1]?.[0] &&
      old.windowRunId === data.windowRunId && sameAt(old.etaAt, etaAt) && old.sizeBytes === data.sizeBytes && old.rateBps === data.rateBps && sameAt(old.startedAt, startedAt) && sameAt(old.completedAt, completedAt)
    if (old) { if (!unchanged) await prisma.backupJob.update({ where: { id: old.id }, data }) } else await prisma.backupJob.create({ data: { environmentId: envId, name: b.name, ...data } })
    live.push({ name: b.name, volume: data.volume, state, startedAt, completedAt, etaAt, rateBps, progress })

    const raw = { environmentId: envId, backup: b.name, volume: b.volume, state, progress, rateBps, etaAt, startedAt, lastProgressAt: samples.length ? new Date(samples[samples.length - 1][0]) : null, assetId: windowRun?.assetId ?? null, error: b.error }
    // One event per stall episode (keyed by when progress last moved), so a second stall of the same backup is a new event.
    const stallKey = (s: Sample[]) => `dco.backup.stalled:${envId}:${b.name}:${new Date(s[s.length - 1][0]).toISOString()}`
    if (!terminal && stalled(samples, now.getTime())) await emit('dco.backup.stalled', 'longhorn_backups', 50, STALLED, stallKey(samples), raw, now, envId)
    else if (was && state !== 'Error' && os.length && (was.progress !== progress || (state === 'Completed' && was.state !== 'Completed')) && await prisma.securityEvent.findFirst({ where: { dedupKey: stallKey(os), source: 'longhorn_backups', title: STALLED }, select: { id: true } })) {
      await emit('dco.backup.stalled', 'longhorn_backups', 50, 'Backup stalled (progress resumed)', stallKey(os), { ...raw, resumedAt: now }, now, envId)
    }
    // Only a change into Error alerts: backups that were already failed when Orion started watching are history.
    if (state === 'Error' && baselined && (!was || was.state !== 'Error')) await emit('dco.backup.failed', 'longhorn_backups', 60, 'Backup failed', `dco.backup.failed:${envId}:${b.name}`, raw, now, envId)
  }
  const names = [...new Set(backups.map(b => b.name))]
  // Finished backups that left the listing (Longhorn retention) are dropped; one that left while running is gone, not still running.
  await prisma.backupJob.deleteMany({ where: { environmentId: envId, state: { in: ['Completed', 'Error', 'Gone'] }, name: { notIn: names } } })
  await prisma.backupJob.updateMany({ where: { environmentId: envId, state: { notIn: ['Completed', 'Error', 'Gone'] }, name: { notIn: names } }, data: { state: 'Gone', etaAt: null, rateBps: null, windowRunId: null } })

  const runs = runSummaries(lh.items, live)
  await setConfigJson(`dco.backup.runs.${envId}`, runs)
  if (windowRun) await linkWindow(windowRun, live.filter(j => !TERMINAL.has(j.state)), runs, now, envId)
  // update-only unless k8s_inventory still has its row: an environment disabled mid-run must not get its health row back
  if (await prisma.environmentSourceHealth.count({ where: { environmentId: envId, source: 'k8s_inventory' } })) {
    await prisma.environmentSourceHealth.upsert({ where: { environmentId_source: { environmentId: envId, source: 'longhorn_backups' } }, update: { lastSeenAt: now }, create: { environmentId: envId, source: 'longhorn_backups', lastSeenAt: now, staleAfterMs: DCO_ENV_SOURCES.longhorn_backups } })
  }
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

/**
 * Record "kept on by backup X, ETA Y" on the run (per environment: `detail.backups|etas|runs[envId]`, `backupsEtaAt` = the latest ETA of
 * all of them) and raise one `window_overrun` event when that ETA is past the run's expected-off. The ETA is the latest known one,
 * plus, per recurring-job run, the volumes still to start at the current rate. Cleared once an environment has no active backup.
 */
async function linkWindow(run: WindowRun, active: Array<{ name: string; etaAt: Date | null; progress: number }>, runs: ReturnType<typeof runSummaries>, now: Date, envId: string) {
  const prev = (run.detail as Record<string, unknown> | null) ?? {}
  // Only environments still enabled count: a disabled one's entry would keep a stale ETA on the run until it closes.
  const enabled = new Set((await getConfigJson<K8sSettings>('dco.k8s'))?.environmentIds ?? [])
  const at = (m: unknown) => (m && typeof m === 'object' && !Array.isArray(m) ? Object.fromEntries(Object.entries(m as Record<string, unknown>).filter(([k]) => enabled.has(k))) : {})
  const stale = Object.keys(prev.backups && typeof prev.backups === 'object' && !Array.isArray(prev.backups) ? prev.backups as object : {}).some(k => !enabled.has(k))
  if (!active.length && !(envId in at(prev.backups)) && !stale) return
  const known = [...active.flatMap(j => j.etaAt ?? []), ...runs.flatMap(r => r.endsAt ?? [])]
  const lastEta = known.length ? new Date(Math.max(...known.map(d => d.getTime()))) : null
  const set = (m: unknown, v: unknown) => { const o = { ...at(m) }; if (active.length) o[envId] = v; else delete o[envId]; return o }
  const backups = active.map(j => ({ name: j.name, progress: j.progress, etaAt: j.etaAt }))
  const etas = set(prev.etas, lastEta), all = Object.values(etas).flatMap(e => (e ? [new Date(e as string).getTime()] : []))
  const backupsEtaAt = all.length ? new Date(Math.max(...all)) : null
  const detail = { ...prev, backups: set(prev.backups, backups), etas, runs: set(prev.runs, runs), backupsEtaAt }
  // Guarded: an owner who closed the run meanwhile keeps their closeReason and the run stays free of backup detail.
  if (JSON.stringify(detail) !== JSON.stringify(run.detail)) await prisma.powerWindowRun.updateMany({ where: { id: run.id, closedAt: null }, data: { detail: detail as Prisma.InputJsonValue } })
  const limit = Math.min(run.expectedOffAt?.getTime() ?? Infinity, run.openedAt.getTime() + run.maxDurationMin * MIN)
  const key = `dco.backup.window_overrun:${run.id}`
  // Every linked backup finished: a forecast overrun that did not happen is retitled, as for a resumed stall.
  const finished = !active.length && !backupsEtaAt && now.getTime() <= limit
  if (!finished && (!active.length || !backupsEtaAt)) return
  const asset = await prisma.asset.findUnique({ where: { id: run.assetId } })
  if (!asset) return
  const raw = { environmentId: envId, assetId: asset.id, src_ip: asset.primaryIp, runId: run.id, backups, runs, etaAt: backupsEtaAt, windowOffAt: new Date(limit) }
  if (finished || (backupsEtaAt?.getTime() ?? 0) <= limit) {
    if (await prisma.securityEvent.findFirst({ where: { dedupKey: key, source: 'longhorn_backups', title: OVERRUN }, select: { id: true } })) {
      await emit('dco.backup.window_overrun', 'longhorn_backups', 50, `${OVERRUN} (back on schedule)`, key, { ...raw, resumedAt: now }, now, envId)
    }
    return
  }
  if (asset.muteUntil && asset.muteUntil > now) return
  await emit('dco.backup.window_overrun', 'longhorn_backups', 50, OVERRUN, key, raw, now, envId)
}
