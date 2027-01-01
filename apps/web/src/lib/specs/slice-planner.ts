/**
 * The slice planner (docs/design/spec-driven-factory.md §3.7, §7.4). No I/O, and no settings of its
 * own: every limit is an input. A number that is not known holds the slice back.
 */
import { computeWaves } from '@/lib/plan-waves'
import type { DispatcherOverview } from '@/lib/dispatcher-requests'
import { deriveSpecStatus, type SliceState, type SpecFacts, type SpecStatus } from './status'

// Statuses that are themselves the cause; any other is explained by what the stage chain lacks.
const BY_NAME: readonly SpecStatus[] = ['abandoned', 'superseded', 'done', 'paused', 'blocked']

/** Whether a spec may start building. The one place for that rule: callers must not repeat it. */
export function mayStart(facts: SpecFacts): { ok: true } | { ok: false; reason: string } {
  const status = deriveSpecStatus(facts)
  if (BY_NAME.includes(status)) return { ok: false, reason: `the spec is ${status}` }
  // 'in progress' outlives a re-opened stage (§3.1), so the stage chain is judged without the slices.
  if (deriveSpecStatus({ ...facts, slices: [] }) === 'tasked') return { ok: true }
  const state = (name: string) => facts.stages.find(s => s.stage === name)?.state
  const open = ['spec', 'plan', 'tasks'].find(name => state(name) !== 'approved')
  if (open) return { ok: false, reason: `the ${open} stage is ${state(open) ?? 'missing'}, not approved` }
  const unclear = !facts.clarifications.ok || facts.clarifications.markers.length > 0
  return { ok: false, reason: unclear ? 'spec.md has open questions or cannot be read' : 'the docs PR is not merged' }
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
  dispatcher: Pick<DispatcherOverview, 'configured' | 'paused' | 'open' | 'max_open' | 'last_24h' | 'max_per_day' | 'usd_last_24h' | 'max_usd_per_day'> | null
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

const inFlight = (s: PlannedSlice) => UNSTARTED.includes(s.state) ? null : `already ${s.state.replace('_', ' ')}`
const known = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0
const within = (a: string, b: string) => a === b || a.startsWith(`${b}/`)

function specStop({ slices, limits, stagesSpentUsd }: SliceFacts, waves: Map<string, number>): SlicePlan['stop'] {
  const keys = (list: readonly PlannedSlice[]) => list.map(s => s.key)
  const stop = (action: 'block' | 'back_to_tasks', list: readonly PlannedSlice[], reason: string) => ({ action, reason, slices: keys(list) })

  if (!slices.length) return stop('back_to_tasks', [], 'the spec has no slices')
  const unknown = slices.filter(s => s.dependsOn.some(d => !waves.has(d)))
  const missing = (s: PlannedSlice) => s.dependsOn.filter(d => !waves.has(d)).join(', ')
  if (unknown.length) return stop('block', unknown, `unknown dependency: ${unknown.map(s => `${s.key} on ${missing(s)}`).join('; ')}`)
  // computeWaves hides a cycle, so order the slices here: what is left is on a cycle or behind one.
  const ordered = new Set<string>()
  for (let size = -1; size < ordered.size; ) {
    size = ordered.size
    for (const s of slices) if (s.dependsOn.every(d => ordered.has(d))) ordered.add(s.key)
  }
  const stuck = slices.filter(s => !ordered.has(s.key))
  if (stuck.length) return stop('block', stuck, `dependency cycle blocks ${keys(stuck).join(', ')}`)
  const costly = slices.filter(s => !FINISHED.includes(s.state) && s.spentUsd > limits.perSliceUsd)
  if (costly.length) return stop('block', costly, `${keys(costly).join(', ')} over the per-slice cap of $${limits.perSliceUsd}`)
  const spent = slices.reduce((sum, s) => sum + s.spentUsd, stagesSpentUsd)
  if (spent > limits.perSpecUsd) return stop('block', [], `the spec is over its cap of $${limits.perSpecUsd}`)
  const large = slices.filter(s => UNSTARTED.includes(s.state) && s.estimateAdded > limits.maxAddedLines)
  if (large.length) return stop('back_to_tasks', large, `split ${keys(large).join(', ')}`)
  return null
}

/** Why the dispatcher takes nothing now, or null. Its numbers are not validated by the client. */
function dispatcherHold(d: SliceFacts['dispatcher'], pauseAtPct: number): string | null {
  if (d?.configured === false) return 'the dispatcher is not configured'
  const numbers = d && [d.open, d.max_open, d.last_24h, d.max_per_day, d.usd_last_24h, d.max_usd_per_day]
  if (!d || !numbers?.every(known) || typeof d.paused !== 'boolean') return 'the dispatcher limits are not known'
  if (d.paused) return 'the dispatcher is paused'
  if (d.usd_last_24h >= d.max_usd_per_day) return "the dispatcher's daily cost limit is reached"
  if (!(d.usd_last_24h * 100 < d.max_usd_per_day * pauseAtPct)) return `at or over ${pauseAtPct}% of the dispatcher's daily cost limit`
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
    ({ send: [], waiting: unfinished.map(s => ({ key: s.key, reason: inFlight(s) ?? reason })), stop })

  const start = mayStart({ ...facts.spec, slices })
  if (!start.ok) return none(start.reason)
  // Not known is not over a limit: hold, without a stop.
  const { maxSlices, maxAddedLines, perSliceUsd, perSpecUsd, pauseAtPct } = limits
  if (![maxSlices, maxAddedLines, perSliceUsd, perSpecUsd, pauseAtPct].every(known)) return none('the factory limits are not known')
  if (![facts.stagesSpentUsd, ...slices.map(s => s.spentUsd)].every(known)) return none('the cost so far is not known')
  const unsized = unfinished.filter(s => UNSTARTED.includes(s.state) && !(known(s.estimateAdded) && s.estimateAdded > 0))
  if (unsized.length) return none(`no estimate for ${unsized.map(s => s.key).join(', ')}`)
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
    const busy = inFlight(s)
    if (busy) return busy
    const skipped = s.dependsOn.filter(key => slices.some(o => o.key === key && o.state === 'skipped'))
    if (skipped.length) return `depends on ${skipped.join(', ')}, which was skipped`
    const unmerged = s.dependsOn.filter(key => !merged.has(key))
    if (unmerged.length) return `waits for ${unmerged.join(', ')} to merge`
    if (hold) return hold
    if (send.length >= d!.max_open - d!.open) return "the dispatcher's open limit is reached"
    if (send.length >= d!.max_per_day - d!.last_24h) return "the dispatcher's daily request limit is reached"
    if (!(active.length < limits.maxSlices)) return `the limit of slices at once (${limits.maxSlices}) is reached`
    const alone = active.find(other => !siblings(s, other))
    if (alone) {
      if (!s.parallel) return `runs one at a time, after ${alone.key}`
      return alone.parallel ? `not parallel with ${alone.key}: different dependencies` : `${alone.key} runs alone`
    }
    // No declared paths: disjointness cannot be shown.
    const undeclared = active.find(other => !s.paths.length || !other.paths.length)
    if (undeclared) {
      return s.paths.length ? `${undeclared.key} has no declared paths` : `no declared paths, so it cannot run beside ${undeclared.key}`
    }
    const clash = active.find(other => overlap(s, other))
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
