/**
 * What a spec is waiting on the owner for (docs/design/spec-driven-factory.md §3.4), from stored rows. No I/O.
 * Spec.status is already derived (./status.ts); whether a stage needs a person is planStage's call.
 */
import { planStage, type PlanFacts } from './planner'
import type { StageName } from './status'

export type WaitingForOwner = { kind: 'answer_questions' | 'approve' | 'blocked' | 'merge'; stage?: StageName; url?: string } | null

export interface WaitingFacts {
  status: string
  source: string
  stages: readonly { stage: string; state: string; gateState: string | null; approvedByUserId: string | null; uiApprovedByUserId: string | null; prUrl: string | null }[]
  slices: readonly { state: string; gateState: string | null; prUrl: string | null }[]
  docsPrUrl: string | null
  /** parseClarifications of spec.md; null = not known (no row stores it). */
  clarifications: PlanFacts['clarifications'] | null
}

const STAGES: readonly StageName[] = ['spec', 'plan', 'tasks']
const NOTHING: readonly string[] = ['done', 'paused', 'superseded', 'abandoned']

export function waitingForOwner({ status, source, stages, slices, docsPrUrl, clarifications }: WaitingFacts): WaitingForOwner {
  if (NOTHING.includes(status)) return null
  const blocked = slices.find(s => s.state === 'blocked')
  if (status === 'blocked' || blocked) return { kind: 'blocked', ...(blocked?.prUrl && { url: blocked.prUrl }) }
  const find = (name: StageName) => stages.find(s => s.stage === name)
  const isIn = (name: StageName, states: string[]) => states.includes(find(name)?.state ?? '')
  if (clarifications?.ok && clarifications.markers.length && isIn('spec', ['ready', 'stale', 'approved'])) return { kind: 'answer_questions', stage: 'spec' }

  const open = STAGES.findIndex(name => isIn(name, ['ready', 'stale']))
  const first = find('spec')
  const facts: PlanFacts = {
    source, stages: stages as PlanFacts['stages'],
    // Neither changes the answer here: with paths unknown, planStage never skips.
    approvalOn: true, addsResource: null, paths: null,
    clarifications: clarifications ?? { ok: true, markers: [] },
    // `ready` means sync parsed the file. A stale row's file may be invalid or gone, which no row records;
    // the approval reads git again and then refuses.
    filesOk: { spec: true, plan: true, tasks: true },
    // The answer given at the spec approval, as ./approvals.ts reads it.
    uiChange: first?.uiApprovedByUserId ? true : first?.approvedByUserId ? false : null,
  }
  // Up to the first open stage: an earlier one that was skipped may need a person before it.
  for (const stage of STAGES.slice(0, open + 1)) {
    if (planStage(stage, facts).action !== 'needs_approval') continue
    // Stale: its files changed, or changes were requested to an earlier stage. The rows do not say which, so no link: the stored pull request may show the old text.
    const own = find(stage)
    const url = own?.state === 'stale' ? null : own?.prUrl ?? docsPrUrl
    return { kind: 'approve', stage, ...(url && { url }) }
  }

  // A slice PR that passed the gate, or (approved tasks, still "planned") a docs PR that passed it or has no gate state stored.
  // owner_merges is not stored, so a PR the dispatcher will merge itself also shows as merge until it is merged.
  const passed = slices.find(s => s.state === 'in_review' && s.gateState === 'approved' && s.prUrl)
  const docs = status === 'planned' && find('tasks')?.state === 'approved' && (find('tasks')?.gateState ?? 'approved') === 'approved' && docsPrUrl
  const url = passed?.prUrl || docs
  return url ? { kind: 'merge', url } : null
}
