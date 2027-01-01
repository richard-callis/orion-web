/**
 * The slice planner (docs/design/spec-driven-factory.md §3.7, §7.4). No I/O, and no settings of its
 * own: every limit is an input. A number that is not known holds the slice back.
 */
import { computeWaves } from '@/lib/plan-waves'
import type { DispatcherOverview } from '@/lib/dispatcher-requests'
import { deriveSpecStatus, type SliceState, type SpecFacts } from './status'

/** Whether a spec may start building. The one place for that rule: callers must not repeat it. */
export function mayStart(facts: SpecFacts): { ok: true } | { ok: false; reason: string } {
  const status = deriveSpecStatus(facts)
  if (status !== 'tasked' && status !== 'in progress') return { ok: false, reason: `the spec is ${status}` }
  // 'in progress' outlives a re-opened stage (§3.1), so the stage chain is judged without the slices.
  const chain = deriveSpecStatus({ ...facts, slices: [] })
  return chain === 'tasked' ? { ok: true } : { ok: false, reason: `the spec is ${chain}, not tasked` }
}

export interface PlannedSlice {
  key: string
  dependsOn: readonly string[]
  parallel: boolean
  paths: readonly string[]
  estimateAdded: number
  state: SliceState
  spentUsd: number
}

export interface SliceFacts {
  spec: Omit<SpecFacts, 'slices'>
  featureDir: string
  slices: readonly PlannedSlice[]
  /** What the spec's planning stages cost; counts against the per-spec cap. */
  stagesSpentUsd: number
  /** The dispatcher's overview; null when it could not be read. */
  dispatcher: Pick<DispatcherOverview, 'paused' | 'open' | 'max_open' | 'last_24h' | 'max_per_day' | 'usd_last_24h' | 'max_usd_per_day'> | null
  limits: { maxSlices: number; maxAddedLines: number; perSliceUsd: number; perSpecUsd: number; pauseAtPct: number }
}

export interface SlicePlan {
  send: string[]
  /** Every other unfinished slice. */
  waiting: { key: string; reason: string }[]
  /** What the caller must do to the spec; nothing is sent then. */
  stop: { action: 'block' | 'back_to_tasks'; reason: string; slices: string[] } | null
}

const FINISHED: readonly SliceState[] = ['merged', 'skipped']
const UNSTARTED: readonly SliceState[] = ['waiting', 'ready']

const within = (a: string, b: string) => a === b || a.startsWith(`${b}/`)

function specStop({ slices, limits, stagesSpentUsd }: SliceFacts, waves: Map<string, number>): SlicePlan['stop'] {
  const keys = (list: readonly PlannedSlice[]) => list.map(s => s.key)
  const stop = (action: 'block' | 'back_to_tasks', list: readonly PlannedSlice[], reason: string) => ({ action, reason, slices: keys(list) })

  const unknown = slices.filter(s => s.dependsOn.some(d => !waves.has(d)))
  if (unknown.length) return stop('block', unknown, `unknown dependency in ${keys(unknown).join(', ')}`)
  // computeWaves hides a cycle, but no cycle can have every wave above its dependencies'.
  const cyclic = slices.filter(s => s.dependsOn.some(d => waves.get(d)! >= waves.get(s.key)!))
  if (cyclic.length) return stop('block', cyclic, `dependency cycle at ${keys(cyclic).join(', ')}`)
  const costly = slices.filter(s => !FINISHED.includes(s.state) && !(s.spentUsd <= limits.perSliceUsd))
  if (costly.length) return stop('block', costly, `${keys(costly).join(', ')} over the per-slice cap of $${limits.perSliceUsd}`)
  const spent = slices.reduce((sum, s) => sum + s.spentUsd, stagesSpentUsd)
  if (!(spent <= limits.perSpecUsd)) return stop('block', [], `the spec is over its cap of $${limits.perSpecUsd}`)
  const large = slices.filter(s => UNSTARTED.includes(s.state) && !(s.estimateAdded <= limits.maxAddedLines))
  if (large.length) return stop('back_to_tasks', large, `split ${keys(large).join(', ')}`)
  return null
}

/** Why the dispatcher takes nothing now, or null. Its numbers are not validated by the client. */
function dispatcherHold(d: SliceFacts['dispatcher'], pauseAtPct: number): string | null {
  const numbers = d && [d.open, d.max_open, d.last_24h, d.max_per_day, d.usd_last_24h, d.max_usd_per_day]
  if (!d || !numbers?.every(n => Number.isFinite(n) && n >= 0)) return 'the dispatcher limits are not known'
  if (d.paused !== false) return 'the dispatcher is paused'
  if (d.usd_last_24h >= d.max_usd_per_day) return "the dispatcher's daily cost limit is reached"
  if (!(d.usd_last_24h * 100 < d.max_usd_per_day * pauseAtPct)) return `paused at ${pauseAtPct}% of the daily cost limit`
  return null
}

/** Which slices to send now, in dependency order. */
export function nextSlices(facts: SliceFacts): SlicePlan {
  const { slices, limits, dispatcher: d } = facts
  const waves = computeWaves(slices.map(s => ({ id: s.key, dependsOn: [...s.dependsOn] })))
  const unfinished = slices
    .filter(s => !FINISHED.includes(s.state))
    .sort((a, b) => waves.get(a.key)! - waves.get(b.key)! || a.key.localeCompare(b.key, 'en', { numeric: true }))
  const none = (reason: string, stop: SlicePlan['stop'] = null): SlicePlan =>
    ({ send: [], waiting: unfinished.map(s => ({ key: s.key, reason })), stop })

  const start = mayStart({ ...facts.spec, slices })
  if (!start.ok) return none(start.reason)
  const stop = specStop(facts, waves)
  if (stop) return none(stop.reason, stop)

  // The spec's own files are in every slice's scope, so they are not overlap.
  const own = new Set(['tasks.md', 'spec.md', 'plan.md'].map(f => `specs/${facts.featureDir}/${f}`))
  const declared = (s: PlannedSlice) => s.paths.filter(p => !own.has(p))
  const overlap = (a: PlannedSlice, b: PlannedSlice) => declared(a).some(x => declared(b).some(y => within(x, y) || within(y, x)))
  // [P] means: alongside siblings with the same dependencies.
  const siblings = (a: PlannedSlice, b: PlannedSlice) =>
    a.parallel && b.parallel && [...a.dependsOn].sort().join() === [...b.dependsOn].sort().join()

  const hold = dispatcherHold(d, limits.pauseAtPct)
  const merged = new Set(slices.filter(s => s.state === 'merged').map(s => s.key))
  const active = unfinished.filter(s => !UNSTARTED.includes(s.state))
  const send: string[] = []
  const waiting: SlicePlan['waiting'] = []
  const reasonToWait = (s: PlannedSlice): string | null => {
    if (!UNSTARTED.includes(s.state)) return `already ${s.state}`
    const unmerged = s.dependsOn.filter(key => !merged.has(key))
    if (unmerged.length) return `waits for ${unmerged.join(', ')} to merge`
    if (hold) return hold
    if (send.length >= d!.max_open - d!.open) return "the dispatcher's open limit is reached"
    if (send.length >= d!.max_per_day - d!.last_24h) return "the dispatcher's daily limit is reached"
    if (!active.length) return null
    if (!(active.length < limits.maxSlices)) return `the limit of slices at once (${limits.maxSlices}) is reached`
    const alone = active.find(other => !siblings(s, other))
    if (alone) return `runs one at a time, after ${alone.key}`
    // No declared paths: disjointness cannot be shown.
    const clash = active.find(other => !s.paths.length || !other.paths.length || overlap(s, other))
    return clash ? `paths overlap with ${clash.key}` : null
  }
  for (const s of unfinished) {
    const reason = reasonToWait(s)
    if (reason) waiting.push({ key: s.key, reason })
    else {
      send.push(s.key)
      active.push(s)
    }
  }
  return { send, waiting, stop: null }
}
