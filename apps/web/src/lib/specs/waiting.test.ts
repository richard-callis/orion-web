import { describe, it, expect } from 'vitest'
import { waitingForOwner, type WaitingFacts, type WaitingForOwner } from './waiting'

const stage = (name: string, state: string, by: string | null = null, ui: string | null = null) =>
  ({ stage: name, state, approvedByUserId: by, uiApprovedByUserId: ui })
const slice = (state: string, gateState: string | null = null, prUrl: string | null = 'https://git.example.com/pr/1') => ({ state, gateState, prUrl })
const done = (name: string) => stage(name, 'approved', 'admin-1')
const ALL = [done('spec'), done('plan'), done('tasks')]
const questions = { ok: true as const, markers: [{}] }
const approve = (name: 'spec' | 'plan' | 'tasks') => ({ kind: 'approve' as const, stage: name })
const MERGE = { kind: 'merge' as const }

const CASES: [string, Partial<WaitingFacts>, WaitingForOwner][] = [
  ['no stages or slices', { status: 'requested' }, null],
  ['stage still running', { status: 'requested', stages: [stage('spec', 'running')] }, null],
  ['invalid stage file', { stages: [stage('spec', 'invalid')] }, null],
  ['ready spec, questions not known', { stages: [stage('spec', 'ready')] }, approve('spec')],
  ['ready spec with open questions', { stages: [stage('spec', 'ready')], clarifications: questions }, { kind: 'answer_questions', stage: 'spec' }],
  ['questions while the spec is rewritten', { stages: [stage('spec', 'running')], clarifications: questions }, null],
  ['spec.md unreadable', { stages: [stage('spec', 'ready')], clarifications: { ok: false, errors: [] } }, null],
  ['ready plan', { status: 'clarified', stages: [done('spec'), stage('plan', 'ready')] }, approve('plan')],
  ['stale tasks', { status: 'planned', stages: [done('spec'), done('plan'), stage('tasks', 'stale')] }, approve('tasks')],
  ['UI change approved, ready plan', { stages: [stage('spec', 'approved', 'admin-1', 'admin-1'), stage('plan', 'ready')] }, approve('plan')],
  ['skipped spec stage before a ready plan', { stages: [stage('spec', 'approved'), stage('plan', 'ready')] }, approve('spec')],
  ['plan ready before its spec is written', { stages: [stage('spec', 'running'), stage('plan', 'ready')] }, null],
  ['blocked', { status: 'blocked', stages: [stage('spec', 'ready')] }, { kind: 'blocked' }],
  ['paused', { status: 'paused', stages: [stage('spec', 'ready')] }, null],
  ['done', { status: 'done', stages: ALL, slices: [slice('merged', 'approved')] }, null],
  ['abandoned', { status: 'abandoned', stages: [stage('spec', 'stale')] }, null],
  ['superseded', { status: 'superseded', stages: [stage('spec', 'ready')] }, null],
  ['docs PR not merged', { status: 'planned', stages: ALL }, MERGE],
  ['planned, tasks not there yet', { status: 'planned', stages: [done('spec'), done('plan')] }, null],
  ['tasked', { status: 'tasked', stages: ALL, slices: [slice('waiting')] }, null],
  ['slice passed the gate', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'approved')] }, MERGE],
  ['slice still in the gate', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'reviewing')] }, null],
  ['passed without a PR link', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'approved', null)] }, null],
  ['stale stage beats a mergeable slice', { status: 'in progress', stages: [stage('spec', 'stale'), done('plan')], slices: [slice('in_review', 'approved')] }, approve('spec')],
]

describe('waitingForOwner', () => {
  it.each(CASES)('%s', (_name, facts, expected) => {
    expect(waitingForOwner({ status: 'draft', source: 'unknown', stages: [], slices: [], clarifications: null, ...facts })).toEqual(expected)
  })
})
