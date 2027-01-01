import { describe, it, expect } from 'vitest'
import { waitingForOwner, type WaitingFacts, type WaitingForOwner } from './waiting'

const stage = (name: string, state: string, by: string | null = null, ui: string | null = null) =>
  ({ stage: name, state, gateState: null as string | null, approvedByUserId: by, uiApprovedByUserId: ui, prUrl: null as string | null })
const slice = (state: string, gateState: string | null = null, prUrl: string | null = 'https://git.example.com/pr/1') => ({ state, gateState, prUrl })
const done = (name: string) => stage(name, 'approved', 'admin-1')
const ALL = [done('spec'), done('plan'), done('tasks')]
const questions = { ok: true as const, markers: [{}] }
const approve = (name: 'spec' | 'plan' | 'tasks') => ({ kind: 'approve' as const, stage: name })
const MERGE = { kind: 'merge' as const, url: 'https://git.example.com/pr/1' }
const ASK = { kind: 'answer_questions' as const, stage: 'spec' as const }
const DOCS = 'https://git.example.com/pr/2'
const DOCS_MERGE = { kind: 'merge' as const, url: DOCS }

const CASES: [string, Partial<WaitingFacts>, WaitingForOwner][] = [
  ['no stages or slices', { status: 'requested' }, null],
  ['stage still running', { status: 'requested', stages: [stage('spec', 'running')] }, null],
  ['invalid stage file', { stages: [stage('spec', 'invalid')] }, null],
  ['ready spec, questions not known', { stages: [stage('spec', 'ready')] }, approve('spec')],
  ['ready spec with open questions', { stages: [stage('spec', 'ready')], clarifications: questions }, ASK],
  ['stale spec with open questions', { stages: [stage('spec', 'stale')], clarifications: questions }, ASK],
  ['approved spec with open questions', { stages: [done('spec')], clarifications: questions }, ASK],
  ['questions while the spec is rewritten', { stages: [stage('spec', 'running')], clarifications: questions }, null],
  ['spec.md unreadable', { stages: [stage('spec', 'ready')], clarifications: { ok: false, errors: [] } }, null],
  ['ready plan', { status: 'clarified', stages: [done('spec'), stage('plan', 'ready')] }, approve('plan')],
  ['stale tasks', { status: 'planned', stages: [done('spec'), done('plan'), stage('tasks', 'stale')] }, approve('tasks')],
  ['UI change approved, ready plan', { stages: [stage('spec', 'approved', 'admin-1', 'admin-1'), stage('plan', 'ready')] }, approve('plan')],
  ['skipped spec stage before a ready plan', { stages: [stage('spec', 'approved'), stage('plan', 'ready')] }, approve('spec')],
  ['plan ready before its spec is written', { stages: [stage('spec', 'running'), stage('plan', 'ready')] }, null],
  ['blocked', { status: 'blocked', stages: [stage('spec', 'ready')] }, { kind: 'blocked' }],
  ['blocked slice, status not derived again yet', { status: 'in progress', stages: ALL, slices: [slice('blocked', 'stuck')] }, { kind: 'blocked', url: MERGE.url }],
  ['blocked slice without a PR link', { status: 'blocked', stages: ALL, slices: [slice('blocked', 'stuck', null)] }, { kind: 'blocked' }],
  ['approval links the stage PR before the docs PR', { stages: [{ ...stage('spec', 'ready'), prUrl: MERGE.url }], docsPrUrl: DOCS }, { ...approve('spec'), url: MERGE.url }],
  ['approval falls back to the docs PR', { stages: [stage('spec', 'ready')], docsPrUrl: DOCS }, { ...approve('spec'), url: DOCS }],
  ['stale stage links no PR, which may have the old text', { stages: [done('spec'), { ...stage('plan', 'stale'), prUrl: MERGE.url }], docsPrUrl: DOCS }, approve('plan')],
  ['paused', { status: 'paused', stages: [stage('spec', 'ready')] }, null],
  ['done', { status: 'done', stages: ALL, slices: [slice('merged', 'approved')] }, null],
  ['abandoned', { status: 'abandoned', stages: [stage('spec', 'stale')] }, null],
  ['superseded', { status: 'superseded', stages: [stage('spec', 'ready')] }, null],
  ['docs PR not merged', { status: 'planned', stages: ALL, docsPrUrl: DOCS }, DOCS_MERGE],
  ['planned without a docs PR', { status: 'planned', stages: ALL }, null],
  ['planned, docs PR already merged', { status: 'planned', stages: [done('spec'), done('plan'), { ...done('tasks'), gateState: 'merged' }], docsPrUrl: DOCS }, null],
  ['planned, docs PR closed', { status: 'planned', stages: [done('spec'), done('plan'), { ...done('tasks'), gateState: 'closed' }], docsPrUrl: DOCS }, null],
  ['planned, docs PR passed the gate', { status: 'planned', stages: [done('spec'), done('plan'), { ...done('tasks'), gateState: 'approved' }], docsPrUrl: DOCS }, DOCS_MERGE],
  ['planned, tasks not there yet', { status: 'planned', stages: [done('spec'), done('plan')], docsPrUrl: DOCS }, null],
  ['tasked', { status: 'tasked', stages: ALL, docsPrUrl: DOCS, slices: [slice('waiting')] }, null],
  ['slice passed the gate', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'approved')] }, MERGE],
  ['skipped slice whose gate had approved', { status: 'in progress', stages: ALL, slices: [slice('skipped', 'approved'), slice('waiting')] }, null],
  ['slice still in the gate', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'reviewing')] }, null],
  ['passed without a PR link', { status: 'in progress', stages: ALL, slices: [slice('in_review', 'approved', null)] }, null],
  ['stale stage beats a mergeable slice', { status: 'in progress', stages: [stage('spec', 'stale'), done('plan')], slices: [slice('in_review', 'approved')] }, approve('spec')],
]

describe('waitingForOwner', () => {
  it.each(CASES)('%s', (_name, facts, expected) => {
    expect(waitingForOwner({ status: 'draft', source: 'unknown', stages: [], slices: [], docsPrUrl: null, clarifications: null, ...facts })).toEqual(expected)
  })
})
