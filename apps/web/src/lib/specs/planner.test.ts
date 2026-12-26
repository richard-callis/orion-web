import { describe, expect, it } from 'vitest'
import { parseClarifications } from './parse'
import { boundShas, isOwnerOnlyPath, isStale, planStage, type PlanFacts } from './planner'
import type { StageName, StageState } from './status'

const stages = (spec: StageState, plan?: StageState, tasks?: StageState, ui?: string): PlanFacts['stages'] =>
  ([['spec', spec], ['plan', plan], ['tasks', tasks]] as [StageName, StageState?][])
    .flatMap(([stage, state]) => (state ? [{ stage, state, uiApprovedByUserId: stage === 'spec' ? ui : null }] : []))

/** Everything allows a skip unless a test says otherwise. */
const plan = (stage: StageName, facts: Partial<PlanFacts> = {}) => planStage(stage, {
  source: 'chat', approvalOn: false, clarifications: parseClarifications('# Spec'), uiChange: false, addsResource: false,
  paths: ['apps/web/src/lib/foo.ts'],
  stages: stage === 'spec' ? stages('ready') : stage === 'plan' ? stages('approved', 'ready') : stages('approved', 'approved', 'ready'),
  ...facts,
})
const needs = (...reasons: string[]) => ({ action: 'needs_approval', reasons })

describe('planStage', () => {
  it.each(['spec', 'plan', 'tasks'] as const)('%s: skips only with the approval off; on, or stale, needs a person', stage => {
    expect(plan(stage)).toEqual({ action: 'skip' })
    expect(plan(stage, { approvalOn: true })).toEqual(needs('approval is turned on'))
    const stale = plan(stage).action === 'skip' && plan(stage, { stages: stages(stage === 'spec' ? 'stale' : 'approved', stage === 'plan' ? 'stale' : 'approved', stage === 'tasks' ? 'stale' : undefined) })
    expect(stale).toEqual(needs('files changed since the approval'))
  })

  it('never skips the spec of a bug or discord request, nor any stage of an unknown source', () => {
    expect(plan('spec', { source: 'bug' })).toEqual(needs('source bug'))
    expect(plan('spec', { source: 'discord' })).toEqual(needs('source discord'))
    expect(plan('plan', { source: 'bug' })).toEqual({ action: 'skip' })
    for (const stage of ['spec', 'plan', 'tasks'] as const) expect(plan(stage, { source: 'unknown' })).toEqual(needs('source unknown'))
  })

  it.each(['spec', 'plan', 'tasks'] as const)('%s: an owner-only or unknown path blocks skipping', stage => {
    for (const paths of [['a.ts', 'deploy/bootstrap.sh'], [], null]) expect(plan(stage, { paths })).toEqual(needs('owner-only or unknown paths'))
  })

  it('does not skip on a new resource, a UI change, or when either is unknown', () => {
    for (const addsResource of [true, null]) expect(plan('plan', { addsResource }).action).toBe('needs_approval')
    for (const uiChange of [true, null]) expect(plan('spec', { uiChange })).toEqual(needs('UI change'))
  })

  it('holds a UI change until a user id approved it', () => {
    const at = (ui?: string) => ({ uiChange: true, stages: stages('approved', 'ready', undefined, ui) })
    expect(plan('spec', at())).toEqual(needs('UI change'))
    expect(plan('plan', at()).action).toBe('wait')
    expect(plan('spec', at('user-1'))).toEqual({ action: 'advance' })
    expect(plan('plan', at('user-1'))).toEqual({ action: 'skip' })
  })

  it('waits on open questions, an unready stage and an unapproved earlier one', () => {
    expect(plan('spec', { clarifications: parseClarifications('[NEEDS CLARIFICATION: who?]') }).action).toBe('wait')
    for (const state of ['requested', 'running', 'invalid', 'rejected'] as const) expect(plan('spec', { stages: stages(state) }).action).toBe('wait')
    expect(plan('tasks', { stages: stages('approved', 'stale', 'ready') }).action).toBe('wait')
  })
})

describe('owner-only paths', () => {
  it.each([
    'deploy/x.sh', '.github/workflows/ci.yml', 'apps/web/prisma/schema.prisma', 'apps/web/src/lib/auth.ts', 'apps/gateway/src/index.ts',
    'apps/executor/a.ts', 'apps/web/Dockerfile', 'apps/web/src/app/login/page.tsx', 'apps/web/entrypoint.sh', '.env.example', 'apps/web/package.json', 'apps/web/src/lib/agent-tools.ts', '.specify/memory/constitution.md', 'apps/web',
  ])('%s', path => expect(isOwnerOnlyPath(path)).toBe(true))

  it('leaves ordinary code alone', () => expect(isOwnerOnlyPath('apps/web/src/lib/specs/status.ts')).toBe(false))
})

describe('sha binding', () => {
  const files = (sha: Record<string, string> = {}) => ['spec.md', 'plan.md', 'contracts/api.md', 'tasks.md', 'notes.md']
    .map(name => ({ path: `specs/001-a/${name}`, sha: sha[name] ?? '1' }))
  const at = (stage: StageName, sha?: Record<string, string>) => boundShas(files(sha), '001-a', stage)

  it('goes stale when a bound blob changes, not when another file does', () => {
    expect(Object.keys(at('plan'))).toEqual(['specs/001-a/plan.md', 'specs/001-a/contracts/api.md'])
    expect(isStale(at('plan'), at('plan', { 'notes.md': '2', 'spec.md': '2' }))).toBe(false)
    expect(isStale(at('plan'), at('plan', { 'contracts/api.md': '2' }))).toBe(true)
    expect(isStale(at('spec'), at('spec', { 'spec.md': '2' }))).toBe(true)
    expect(isStale(null, at('spec'))).toBe(true) // approved without a binding
    expect(isStale(at('spec'), {})).toBe(false)
  })
})
