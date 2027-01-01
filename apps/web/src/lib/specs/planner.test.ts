import { describe, expect, it } from 'vitest'
import { parseClarifications } from './parse'
import { boundShas, isOwnerOnlyPath, isStale, planStage, type PlanFacts } from './planner'
import type { StageName, StageState } from './status'

const stages = (spec: StageState, plan?: StageState, tasks?: StageState, ui?: string): PlanFacts['stages'] =>
  ([['spec', spec], ['plan', plan], ['tasks', tasks]] as [StageName, StageState?][])
    .flatMap(([stage, state]) => (state ? [{ stage, state, uiApprovedByUserId: stage === 'spec' ? ui : null }] : []))

const filesOk = (bad?: StageName) => ({ spec: true, plan: true, tasks: true, ...(bad && { [bad]: false }) })

/** Everything allows a skip unless a test says otherwise. */
const plan = (stage: StageName, facts: Partial<PlanFacts> = {}) => planStage(stage, {
  source: 'chat', approvalOn: false, clarifications: parseClarifications('# Spec'), filesOk: filesOk(), uiChange: false, addsResource: false,
  paths: ['apps/web/src/lib/foo.ts'],
  stages: stage === 'spec' ? stages('ready') : stage === 'plan' ? stages('approved', 'ready') : stages('approved', 'approved', 'ready'),
  ...facts,
})
const needs = (...reasons: string[]) => ({ action: 'needs_approval', reasons })
const waits = (reason: string) => ({ action: 'wait', reason })
const STALE = { spec: stages('stale'), plan: stages('approved', 'stale'), tasks: stages('approved', 'approved', 'stale') }
const NO_UI = 'not known whether the UI changes'

describe('planStage', () => {
  it.each(['spec', 'plan', 'tasks'] as const)('%s: skips only with the approval off; on, or stale, needs a person', stage => {
    expect(plan(stage)).toEqual({ action: 'skip' })
    expect(plan(stage, { approvalOn: true })).toEqual(needs('approval is turned on'))
    expect(plan(stage, { stages: STALE[stage] })).toEqual(needs('files changed, or changes were requested to an earlier stage, after this stage was approved or skipped'))
  })

  it('never skips the spec of a bug or discord request, nor any stage of an unknown source', () => {
    expect(plan('spec', { source: 'bug' })).toEqual(needs('source bug'))
    expect(plan('spec', { source: 'discord' })).toEqual(needs('source discord'))
    for (const source of ['bug', 'discord', 'owner']) expect(plan('plan', { source })).toEqual({ action: 'skip' })
    expect(plan('spec', { source: 'owner' })).toEqual({ action: 'skip' })
    for (const stage of ['spec', 'plan', 'tasks'] as const) expect(plan(stage, { source: 'unknown' })).toEqual(needs('source unknown'))
  })

  it.each(['spec', 'plan', 'tasks'] as const)('%s: an owner-only or unknown path blocks skipping', stage => {
    expect(plan(stage, { paths: ['a.ts', 'deploy/bootstrap.sh'] })).toEqual(needs('owner-only paths'))
    for (const paths of [[], null]) expect(plan(stage, { paths })).toEqual(needs('paths not known'))
  })

  it('does not skip on a new resource, a UI change, or when either is unknown', () => {
    expect(plan('plan', { addsResource: true })).toEqual(needs('adds a table, container, secret or dependency'))
    expect(plan('plan', { addsResource: null })).toEqual(needs('not known whether it adds a table, container, secret or dependency'))
    expect(plan('spec', { uiChange: true })).toEqual(needs('UI change'))
    expect(plan('spec', { uiChange: null })).toEqual(needs(NO_UI))
  })

  it.each([[true, 'UI change', 'the UI change has no owner approval'], [null, NO_UI, NO_UI]])('holds a UI change of %s until a user id approved it', (uiChange, reason, held) => {
    const at = (ui?: string) => ({ uiChange, stages: stages('approved', 'ready', undefined, ui) })
    const tasks = (ui?: string) => ({ uiChange, stages: stages('approved', 'approved', 'ready', ui) })
    expect(plan('spec', at())).toEqual(needs(reason))
    expect(plan('plan', at())).toEqual(waits(held))
    expect(plan('tasks', tasks())).toEqual(waits(held))
    expect(plan('spec', at('user-1'))).toEqual({ action: 'advance' })
    expect(plan('plan', at('user-1'))).toEqual({ action: 'skip' })
    expect(plan('tasks', tasks('user-1'))).toEqual({ action: 'skip' })
  })

  it('waits on open questions, an unready stage and an unapproved earlier one', () => {
    expect(plan('spec', { clarifications: parseClarifications('[NEEDS CLARIFICATION: who?]') })).toEqual(waits('spec.md has open questions'))
    const unread = { ok: false as const, errors: [] }
    for (const stage of ['spec', 'plan', 'tasks'] as const) expect(plan(stage, { clarifications: unread })).toEqual(waits('spec.md is missing or cannot be read'))
    for (const state of ['requested', 'running', 'invalid', 'rejected'] as const) expect(plan('spec', { stages: stages(state), clarifications: unread })).toEqual(waits(`the spec stage is ${state}`))
    expect(plan('spec', { stages: [] })).toEqual(waits('the spec stage is missing'))
    expect(plan('plan', { stages: stages('approved') })).toEqual(waits('the plan stage is missing'))
    expect(plan('tasks', { stages: stages('approved', 'stale', 'ready') })).toEqual(waits('an earlier stage is not approved'))
  })

  it.each(['spec', 'plan', 'tasks'] as const)('%s: waits while its file is missing or invalid, whatever its state', stage => {
    const approved = { spec: stages('approved'), plan: stages('approved', 'approved'), tasks: stages('approved', 'approved', 'approved') }
    for (const at of [undefined, STALE[stage], approved[stage]]) expect(plan(stage, { filesOk: filesOk(stage), ...(at && { stages: at }) })).toEqual(waits(`the ${stage} file is missing or invalid`))
  })

  it('names an unready stage before its missing file, and a missing earlier file', () => {
    expect(plan('plan', { filesOk: filesOk('plan'), stages: stages('approved', 'running') })).toEqual(waits('the plan stage is running'))
    expect(plan('tasks', { filesOk: filesOk('tasks'), stages: stages('approved', 'approved', 'requested') })).toEqual(waits('the tasks stage is requested'))
    expect(plan('tasks', { filesOk: filesOk('plan'), stages: stages('approved', 'approved', 'approved') })).toEqual(waits('the plan file is missing or invalid'))
  })
})

describe('owner-only paths', () => {
  it.each([
    'deploy/x.sh', '.github/workflows/ci.yml', 'apps/web/prisma/schema.prisma', 'apps/web/src/lib/auth.ts', 'apps/gateway/src/index.ts',
    'apps/executor/a.ts', 'apps/web/Dockerfile', 'apps/web/src/app/login/page.tsx', 'apps/web/entrypoint.sh', '.env.example', 'apps/web/package.json', 'apps/web/src/lib/agent-tools.ts', '.specify/memory/constitution.md', 'apps/web',
    'docker-compose.gitnexus.yaml', 'apps/web/web.dockerfile', '.claude/settings.json',
    'docker/nginx.conf', 'scripts/x.mjs', '.gitea/workflows/ci.yml', 'CLAUDE.md', '.nvmrc', 'apps/web/src/proxy.ts', 'apps/web/src/middleware.ts',
    'apps/web/prisma.config.mjs', 'apps/web/src/lib/setup-guard.ts', 'apps/web/src/app/api/setup/admin/route.ts', 'apps/web/src/app/api/admin/users/route.ts', 'apps/web/src/app/api/mcp/route.ts', 'apps/web/build.sh', 'AGENTS.md', '.dockerignore', '.npmrc', 'apps/web/src/instrumentation.ts',
    // One per keyword not already matched alone above.
    ...['oidc', 'sso', 'signin', 'password', 'token', 'csrf', 'security', 'gateway', 'executor', 'encrypt', 'crypto', 'secret', 'credential', 'rbac', 'session', 'totp', 'mfa', 'vault', 'ssrf', 'audit', 'redact', 'sanitize', 'policy', 'permission', 'access', 'key', 'host', 'bootstrap',
      'conversation-owner', 'rate-limit', 'user-tiers', 'generate-join', 'attest', 'local-exec', 'kubectl', 'injection'].map(word => `apps/web/src/lib/${word}.ts`),
    'apps/web/src/app/api/webhooks/route.ts', 'apps/web/src/app/api/environments/join/route.ts',
  ])('%s', path => expect(isOwnerOnlyPath(path)).toBe(true))

  it('leaves ordinary code alone', () => expect(isOwnerOnlyPath('apps/web/src/lib/specs/status.ts')).toBe(false))
})

describe('sha binding', () => {
  const files = (sha: Record<string, string> = {}) => [
    ...['spec.md', 'plan.md', 'research.md', 'data-model.md', 'quickstart.md', 'contracts/api.md', 'contracts/spec.md', 'tasks.md', 'notes.md']
      .map(name => ({ path: `specs/001-a/${name}`, sha: sha[name] ?? '1' })),
    { path: 'specs/002-b/plan.md', sha: '1' }, // another feature, its name as long
  ]
  const at = (stage: StageName, sha?: Record<string, string>) => boundShas(files(sha), '001-a', stage)

  it('goes stale when a bound blob changes, not when another file does', () => {
    const keys = (stage: StageName) => Object.keys(at(stage))
    expect(keys('spec')).toEqual(['specs/001-a/spec.md'])
    expect(keys('plan')).toEqual(['plan.md', 'research.md', 'data-model.md', 'quickstart.md', 'contracts/api.md', 'contracts/spec.md'].map(name => `specs/001-a/${name}`))
    expect(keys('tasks')).toEqual(['specs/001-a/tasks.md'])
    expect(isStale(at('plan'), at('plan', { 'notes.md': '2', 'spec.md': '2' }))).toBe(false)
    expect(isStale(at('plan'), at('plan', { 'contracts/api.md': '2' }))).toBe(true)
    expect(isStale(at('spec'), at('spec', { 'spec.md': '2' }))).toBe(true)
    expect(isStale(null, at('spec'))).toBe(true) // approved without a binding
    expect(isStale(at('spec'), {})).toBe(false)
  })
})
