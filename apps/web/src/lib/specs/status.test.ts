import { describe, expect, it } from 'vitest'
import { parseClarifications } from './parse'
import { deriveSpecStatus, type SliceState, type SpecFacts, type SpecStatus, type StageState } from './status'

const stages = (spec: StageState, plan?: StageState, tasks?: StageState): SpecFacts['stages'] => [
  { stage: 'spec', state: spec },
  ...(plan ? [{ stage: 'plan' as const, state: plan }] : []),
  ...(tasks ? [{ stage: 'tasks' as const, state: tasks }] : []),
]
const slices = (...states: SliceState[]) => states.map(state => ({ state }))
const approved = stages('approved', 'approved', 'approved')

const derive = (facts: Partial<SpecFacts> = {}) =>
  deriveSpecStatus({
    stages: approved,
    clarifications: parseClarifications('# Spec'),
    slices: [],
    docsPrMerged: true,
    abandoned: false,
    superseded: false,
    paused: false,
    blocked: false,
    ...facts,
  })

describe('deriveSpecStatus: stage chain', () => {
  const cases: [string, Partial<SpecFacts>, SpecStatus][] = [
    ['no stages', { stages: [] }, 'requested'],
    ['spec requested', { stages: stages('requested') }, 'requested'],
    ['spec running', { stages: stages('running') }, 'requested'],
    ['spec ready', { stages: stages('ready') }, 'draft'],
    ['spec invalid', { stages: stages('invalid') }, 'draft'],
    ['spec stale under approved later stages', { stages: stages('stale', 'approved', 'approved') }, 'draft'],
    ['spec approved with a marker left', { clarifications: parseClarifications('[NEEDS CLARIFICATION: who?]') }, 'draft'],
    ['spec approved but unparsable', { clarifications: { ok: false, errors: ['too large'] } }, 'draft'],
    ['spec approved', { stages: stages('approved') }, 'clarified'],
    ['plan ready', { stages: stages('approved', 'ready') }, 'clarified'],
    ['plan rejected', { stages: stages('approved', 'rejected') }, 'clarified'],
    ['plan stale under approved tasks', { stages: stages('approved', 'stale', 'approved') }, 'clarified'],
    ['plan approved', { stages: stages('approved', 'approved') }, 'planned'],
    ['tasks ready, awaiting approval', { stages: stages('approved', 'approved', 'ready') }, 'planned'],
    ['tasks stale', { stages: stages('approved', 'approved', 'stale') }, 'planned'],
    ['tasks rejected', { stages: stages('approved', 'approved', 'rejected') }, 'planned'],
    ['tasks approved, docs PR open', { docsPrMerged: false }, 'planned'],
    ['tasks approved, docs PR merged, zero slices', {}, 'tasked'],
    ['no slice started', { slices: slices('waiting', 'ready') }, 'tasked'],
    ['a skip alone does not start the spec', { slices: slices('skipped', 'waiting') }, 'tasked'],
  ]
  it.each(cases)('%s', (_, facts, status) => expect(derive(facts)).toBe(status))
})

describe('deriveSpecStatus: slices', () => {
  it.each(['requested', 'running', 'in_review', 'merged'] as const)('a %s slice means in progress', state => {
    expect(derive({ slices: slices(state, 'waiting') })).toBe('in progress')
  })

  it('stays in progress when a stage is re-opened after slices started', () => {
    for (const reopened of [stages('stale', 'approved', 'approved'), stages('ready'), stages('approved', 'running')]) {
      expect(derive({ stages: reopened, slices: slices('merged', 'waiting') })).toBe('in progress')
    }
  })

  it('is done when every slice is merged or skipped, also when all are skipped', () => {
    expect(derive({ slices: slices('merged', 'merged') })).toBe('done')
    expect(derive({ slices: slices('merged', 'skipped') })).toBe('done')
    expect(derive({ slices: slices('skipped', 'skipped') })).toBe('done')
  })

  it('is never done with zero slices', () => {
    expect(derive({ slices: [] })).toBe('tasked')
    expect(derive({ slices: [], stages: stages('requested') })).toBe('requested')
  })
})

describe('deriveSpecStatus: precedence', () => {
  const open = slices('running', 'blocked')
  const done = slices('merged', 'skipped')
  const all = { abandoned: true, superseded: true, paused: true, blocked: true }
  const cases: [string, Partial<SpecFacts>, SpecStatus][] = [
    ['abandoned over everything', { ...all, slices: done }, 'abandoned'],
    ['rejected spec stage over everything', { ...all, abandoned: false, stages: stages('rejected'), slices: done }, 'abandoned'],
    ['superseded over done, paused and blocked', { ...all, abandoned: false, slices: done }, 'superseded'],
    ['done over paused and blocked', { paused: true, blocked: true, slices: done }, 'done'],
    ['paused over blocked and in progress', { paused: true, blocked: true, slices: open }, 'paused'],
    ['paused over the stage chain', { paused: true, stages: stages('requested') }, 'paused'],
    ['blocked slice over in progress', { slices: open }, 'blocked'],
    ['spec-level block over in progress', { blocked: true, slices: slices('running') }, 'blocked'],
    ['spec-level block over the stage chain', { blocked: true }, 'blocked'],
  ]
  it.each(cases)('%s', (_, facts, status) => expect(derive(facts)).toBe(status))
})
