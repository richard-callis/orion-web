/**
 * Spec.status is derived, never typed in (docs/design/spec-driven-factory.md §3.1). No I/O.
 */
import type { Parsed } from './parse'

export type SpecStatus =
  | 'requested' | 'draft' | 'clarified' | 'planned' | 'tasked' | 'in progress' | 'done'
  | 'paused' | 'blocked' | 'superseded' | 'abandoned'
export type StageName = 'spec' | 'plan' | 'tasks'
export type StageState = 'requested' | 'running' | 'ready' | 'invalid' | 'approved' | 'rejected' | 'stale'
export type SliceState =
  | 'waiting' | 'ready' | 'requested' | 'running' | 'in_review' | 'merged' | 'blocked' | 'skipped'

export interface SpecFacts {
  stages: readonly { stage: StageName; state: StageState }[]
  /** parseClarifications of spec.md at the approved sha. A failed parse is never "clarified". */
  clarifications: Parsed<{ markers: readonly unknown[] }>
  slices: readonly { state: SliceState }[]
  // Not visible in stage or slice states. Required, so no caller drops one by omission.
  docsPrMerged: boolean
  abandoned: boolean
  superseded: boolean
  paused: boolean
  /** A block on the spec itself, e.g. a duplicate number, an unexpected change under specs/, or a stage that is stuck or over its cap. */
  blocked: boolean
}

const STARTED: readonly SliceState[] = ['requested', 'running', 'in_review', 'merged']
const FINISHED: readonly SliceState[] = ['merged', 'skipped']

/** The first rule that matches wins; the order is the precedence documented in §3.1. */
export function deriveSpecStatus(facts: SpecFacts): SpecStatus {
  const { slices, clarifications } = facts
  const state = (name: StageName) => facts.stages.find(s => s.stage === name)?.state
  const spec = state('spec')

  if (facts.abandoned || spec === 'rejected') return 'abandoned'
  if (facts.superseded) return 'superseded'
  if (slices.length > 0 && slices.every(s => FINISHED.includes(s.state))) return 'done'
  if (facts.paused) return 'paused'
  if (facts.blocked || slices.some(s => s.state === 'blocked')) return 'blocked'
  if (slices.some(s => STARTED.includes(s.state))) return 'in progress'

  // The stage chain: each step needs every step before it.
  if (spec === undefined || spec === 'requested' || spec === 'running') return 'requested'
  if (spec !== 'approved' || !clarifications.ok || clarifications.markers.length > 0) return 'draft'
  if (state('plan') !== 'approved') return 'clarified'
  if (state('tasks') !== 'approved' || !facts.docsPrMerged) return 'planned'
  return 'tasked'
}
