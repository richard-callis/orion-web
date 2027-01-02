/**
 * How well coding work goes (docs/design/factory-logging.md §13, "Measures"): pure functions from stored rows to
 * figures per repo, kind of work and profile. What the records don't hold is "no data" or "unknown", never zero.
 */
export type Kind = 'spec' | 'plan' | 'tasks' | 'slice' | 'bug fix' | 'other'
export interface Task {
  id: string; repo: string; profile: string | null; role: string | null; originTask: string | null
  state: string; gateState: string | null; gateRound: number; prUrl: string | null
  attemptCount: number | null; completeness: unknown; createdAt: Date | null; finishedAt: Date | null
}
export interface Rows {
  tasks: Task[]
  attempts: { taskId: string; costUsd: number | null }[]
  rounds: { taskId: string; round: number; kind: string | null; verdict: string | null }[]
  stages: { stage: string; taskId: string | null; usage: unknown }[]
  slices: { taskId: string | null; usage: unknown }[]
  bugs: { fixTaskId: string | null; fixUsage: unknown }[]
}

const ENDS = ['approved', 'merged', 'stuck', 'failed', 'closed', 'superseded', 'done']
const OPEN = ['queued', 'requested', 'running', 'paused', 'open', 'reviewing']
// The dispatcher's verdicts are not listed in this repo ('changes' is the one seen): any but these is unknown.
const CLEAN = ['approve', 'approved']
const NOT_REVIEWS = ['merge_check', 'merge_check_skipped', 'conflict']

const outcomeOf = (t: Task) => {
  const s = t.gateState || t.state
  return ENDS.includes(s) ? s : OPEN.includes(s) ? 'open' : 'unknown'
}
/** A review or fix run on another task's pull request is a cost of that request, not a piece of work. */
const isWork = (t: Task) => !t.originTask && (!t.role || t.role === 'work')

// The small-number rule: below minTasks there are only counts, so no percentage and no median.
const enough = (n: number, minTasks: number) => n > 0 && n >= minTasks

export function median(values: readonly (number | null)[], minTasks: number) {
  const v = values.filter(x => x !== null).sort((a, b) => a - b)
  const mid = v.length >> 1
  return { median: enough(v.length, minTasks) ? (v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) : null, of: v.length, noData: values.length - v.length }
}

/** Null when any part is unknown. */
const sum = (values: (number | null)[]) => values.reduce<number | null>((a, b) => (a === null || b === null ? null : a + b), 0)

function group<T>(rows: readonly T[], key: (row: T) => string) {
  const out = new Map<string, T[]>()
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row])
  return out
}

/** Kind of work by task id. The usage keys hold the earlier tasks of a stage, slice or bug. */
function kindsByTask({ stages, slices, bugs }: Rows) {
  const kinds = new Map<string, Kind>()
  const put = (kind: Kind, taskId: string | null, usage: unknown) => {
    for (const id of [taskId, ...Object.keys(usage ?? {})]) if (id) kinds.set(id, kind)
  }
  for (const b of bugs) put('bug fix', b.fixTaskId, b.fixUsage)
  for (const s of slices) put('slice', s.taskId, s.usage)
  for (const s of stages) if (['spec', 'plan', 'tasks'].includes(s.stage)) put(s.stage as Kind, s.taskId, s.usage)
  return kinds
}

function firstPass(outcome: string, round: number, entries: Rows['rounds']) {
  if (outcome === 'unknown') return 'unknown'
  if (!round || outcome === 'done') return 'no data'
  const verdicts = entries.filter(e => !NOT_REVIEWS.includes(e.kind ?? '')).map(e => e.verdict)
  if (!['approved', 'merged'].includes(outcome) || round > 1 || verdicts.includes('changes')) return 'not passed'
  return verdicts.some(v => !v || !CLEAN.includes(v)) ? 'unknown' : 'passed'
}

interface Cell {
  repo: string; kind: Kind; profile: string | null
  tasks: Record<string, number>; first: string[]; rounds: (number | null)[]
  prs: { merged: number; waiting: number; unknown: number }
  cost: (number | null)[]; hours: (number | null)[]; unmerged: (number | null)[]
}

/** Tasks count by their finishedAt in [from, to); a pull request, once, by the latest finishedAt of its tasks. */
export function factoryMeasures(rows: Rows, { from, to, minTasks }: { from: Date; to: Date; minTasks: number }) {
  const kinds = kindsByTask(rows)
  const byId = new Map(rows.tasks.map(t => [t.id, t]))
  const attempts = group(rows.attempts, a => a.taskId)
  const rounds = group(rows.rounds, r => r.taskId)
  const inPeriod = (ms: number) => ms >= from.getTime() && ms < to.getTime()
  const cells = new Map<string, Cell>()
  const cellOf = (t: Task) => {
    const id = { repo: t.repo, kind: kinds.get(t.id) ?? ('other' as const), profile: t.profile }
    const key = JSON.stringify(Object.values(id))
    const cell = cells.get(key) ?? { ...id, tasks: Object.fromEntries(['merged', 'waiting', 'done', 'stuck', 'failed', 'closed', 'superseded', 'unknown'].map(o => [o, 0])),
      first: [], rounds: [], prs: { merged: 0, waiting: 0, unknown: 0 }, cost: [], hours: [], unmerged: [] }
    cells.set(key, cell)
    return cell
  }
  const taskCost = (t: Task) => {
    const own = attempts.get(t.id) ?? []
    // Marked to be read again, fewer rows than the dispatcher counted, or none for work that ran: the sum would be too low.
    if ((t.completeness as { reread?: string } | null)?.reread || t.attemptCount === null || own.length < t.attemptCount || (!own.length && (t.gateRound > 0 || ['approved', 'merged', 'done', 'stuck'].includes(outcomeOf(t))))) return null
    return sum(own.map(a => a.costUsd))
  }
  // One unit per pull request; without one, per task. A helper goes with the task it worked for.
  const units = group(rows.tasks, t => {
    const origin = byId.get(t.originTask ?? '')
    return t.prUrl || origin?.prUrl || origin?.id || t.id
  })

  for (const unit of units.values()) {
    unit.sort((a, b) => (a.createdAt?.getTime() ?? Infinity) - (b.createdAt?.getTime() ?? Infinity))
    const outcomes = unit.map(outcomeOf)
    const merged = outcomes.includes('merged')
    unit.forEach((t, i) => {
      const outcome = outcomes[i]
      if (!isWork(t) || outcome === 'open' || !t.finishedAt || !inPeriod(t.finishedAt.getTime())) return
      const cell = cellOf(t)
      const entries = rounds.get(t.id) ?? []
      const round = Math.max(t.gateRound, ...entries.map(e => e.round))
      cell.tasks[outcome !== 'approved' ? outcome : merged ? 'merged' : 'waiting']++
      cell.first.push(firstPass(outcome, round, entries))
      cell.rounds.push(round || null)
    })

    const latest = Math.max(...unit.map(t => t.finishedAt?.getTime() ?? -Infinity))
    const waiting = !merged && outcomes.includes('approved')
    if (!inPeriod(latest) || (!merged && !waiting && outcomes.includes('open')) || !unit.some(t => isWork(t) || t.prUrl)) continue
    const cell = cellOf(unit.find(isWork) ?? unit[0])
    // 'done' without a gate says nothing about whether its pull request was merged.
    const unknown = !unit.some(isWork) || unit.some((t, i) => isWork(t) && ['unknown', 'done'].includes(outcomes[i]))
    if (merged) {
      cell.prs.merged++
      cell.cost.push(sum(unit.map(taskCost)))
      cell.hours.push(unit.every(t => t.createdAt && t.finishedAt) ? (latest - unit[0].createdAt!.getTime()) / 3_600_000 : null)
    } else if (waiting) cell.prs.waiting++
    else if (unknown) { if (unit.some(t => t.prUrl)) cell.prs.unknown++ }
    else cell.unmerged.push(sum(unit.map(taskCost)))
  }

  return [...cells].sort(([a], [b]) => a.localeCompare(b)).map(([, c]) => {
    const count = (result: string) => c.first.filter(f => f === result).length
    const passed = count('passed'), of = passed + count('not passed')
    const known = c.unmerged.filter(x => x !== null)
    return {
      repo: c.repo, kind: c.kind, profile: c.profile, tasks: c.tasks, pullRequests: c.prs,
      firstPass: { passed, of, percent: enough(of, minTasks) ? Math.floor((100 * passed) / of) : null, noData: count('no data'), unknown: count('unknown') },
      rounds: median(c.rounds, minTasks), costPerMergedPr: median(c.cost, minTasks), hoursPerMergedPr: median(c.hours, minTasks),
      neverMerged: { usd: known.length ? sum(known) : null, of: known.length, noData: c.unmerged.length - known.length },
    }
  })
}
