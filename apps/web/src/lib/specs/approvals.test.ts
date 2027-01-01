import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ db: {} as any, userId: 'admin-1', denial: '', refs: {} as Record<string, Record<string, string>> }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: h.userId } } }))
vi.mock('./deploy-key', () => ({ fetchSpecRepo: async () => {
  const { GitReadError } = await import('./git-reader')
  const files = (ref: string) => { if (!h.refs[ref]) throw new GitReadError('no such branch', 'ref-not-found'); return h.refs[ref] }
  return {
    listFiles: async (ref: string, path: string) => Object.entries(files(ref)).filter(([p]) => p.startsWith(`${path}/`)).map(([p, body]) => ({ path: p, sha: sha(body) })),
    readFile: async (ref: string, path: string) => (path in files(ref) ? { sha: sha(h.refs[ref][path]), content: Buffer.from(h.refs[ref][path]) } : null),
  }
} }))

import { POST as approve } from '@/app/api/specs/[id]/stages/[stage]/approve/route'

const sha = (body: string) => createHash('sha1').update(body).digest('hex')
const path = (name: string) => `specs/001-a/${name}`
const FILES = {
  [path('spec.md')]: '# Feature Specification: A', [path('plan.md')]: '# Plan',
  [path('tasks.md')]: '## Slice S1: One  depends: none  est: +10 lines\nFiles: a.ts\n- [ ] T001 do it\n',
}
const shas = (...names: string[]) => Object.fromEntries(names.map(n => [path(n), sha(FILES[path(n)])]))
const SPEC = { shas: shas('spec.md'), uiChange: false }

let data: { spec: any; stages: any[]; audit: any[] }
let queue: Promise<unknown>
const load = () => structuredClone({ ...data.spec, stages: data.stages, slices: [] })
const client = {
  spec: { findUnique: async ({ where }: any) => (where.id === 's1' ? load() : null), findUniqueOrThrow: async () => load(), update: async (a: any) => Object.assign(data.spec, a.data) },
  specStage: { updateMany: async ({ where, data: next }: any) => {
    const rows = data.stages.filter(s => s.id === where.id && s.state === where.state)
    rows.forEach(r => Object.assign(r, next, { updatedAt: new Date(r.updatedAt.getTime() + 1) }))
    return { count: rows.length }
  } },
  auditLog: { findFirst: async () => null, create: async (a: any) => { data.audit.push(a.data) } },
  $queryRaw: async () => [],
}
const stage = (name: string) => data.stages.find(s => s.stage === name)
const post = async (route: typeof approve, name: string, body: unknown, id = 's1') => {
  const res = await route(new NextRequest('http://x', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id, stage: name }) })
  return [res.status, (await res.json()).error ?? ''] as const
}
const untouched = () => { expect(data.audit).toHaveLength(0); expect(data.spec.status).toBe('draft'); expect(stage('spec').approvedByUserId).toBeUndefined() }

beforeEach(() => {
  Object.assign(h, { userId: 'admin-1', denial: '', refs: { main: { ...FILES } } })
  data = {
    spec: { id: 's1', ref: 'sk-1', repo: 'example/app', featureDir: '001-a', status: 'draft', source: 'chat', docsBranch: null },
    stages: ['spec', 'plan', 'tasks'].map(name => ({ id: name, stage: name, state: 'ready', pendingAction: 'none', updatedAt: new Date(0) })),
    audit: [],
  }
  queue = Promise.resolve()
  // One transaction at a time stands in for the row lock; a throw rolls back.
  h.db.spec = client.spec
  h.db.$transaction = (fn: (tx: typeof client) => Promise<unknown>) => {
    const run = queue.then(async () => { const before = structuredClone(data); try { return await fn(client) } catch (e) { data = before; throw e } })
    queue = run.catch(() => {})
    return run
  }
})

describe('approve', () => {
  it('records the approval, the status and an audit entry without file contents', async () => {
    expect(await post(approve, 'spec', SPEC)).toEqual([200, ''])
    expect(stage('spec')).toMatchObject({ state: 'approved', approvedByUserId: 'admin-1', approvedShas: SPEC.shas, approvedAt: expect.any(Date), uiApprovedByUserId: null })
    expect(data.spec.status).toBe('clarified')
    expect(data.audit).toMatchObject([{ userId: 'admin-1', action: 'factory.stage.approve', target: 'spec:s1', detail: { stage: 'spec', shas: SPEC.shas } }])
    expect(JSON.stringify(data.audit)).not.toContain('Feature Specification')
    expect(await post(approve, 'plan', { shas: shas('plan.md') })).toEqual([200, ''])
    expect(await post(approve, 'tasks', { shas: shas('tasks.md') })).toEqual([200, ''])
    expect(data.spec.status).toBe('tasked')
  })

  it('records a UI approval only for a UI change, and never without a user id', async () => {
    h.userId = ''
    expect((await post(approve, 'spec', { ...SPEC, uiChange: true }))[0]).toBe(403)
    untouched()
    h.userId = 'admin-1'
    expect((await post(approve, 'spec', { shas: SPEC.shas }))[0]).toBe(400)
    expect((await post(approve, 'spec', { ...SPEC, uiChange: true }))[0]).toBe(200)
    expect(stage('spec')).toMatchObject({ uiApprovedByUserId: 'admin-1', uiApprovedAt: expect.any(Date) })
  })

  it.each([
    ['a wrong', { [path('spec.md')]: sha('other') }], ['a missing', {}], ['an extra', { ...SPEC.shas, [path('plan.md')]: sha('# Plan') }],
  ])('refuses %s blob sha', async (_name, shown) => {
    expect(await post(approve, 'spec', { ...SPEC, shas: shown })).toEqual([409, 'the files differ from the ones shown; reload'])
    untouched()
  })

  it('refuses non-admins, and unknown specs and stages', async () => {
    for (const [denial, status] of [['Unauthorized', 401], ['MFA verification required', 403]] as const) {
      h.denial = denial
      expect((await post(approve, 'spec', SPEC))[0]).toBe(status)
    }
    h.denial = ''
    expect((await post(approve, 'spec', SPEC, 'nope'))[0]).toBe(404)
    expect((await post(approve, 'deploy', SPEC))[0]).toBe(404)
    untouched()
  })

  it('refuses what the planner refuses: a bug spec cannot be skipped, open questions, a changed earlier file', async () => {
    data.spec.source = 'bug'
    expect(await post(approve, 'plan', { shas: shas('plan.md') })).toEqual([409, 'an earlier stage is not approved'])
    h.refs.main[path('spec.md')] = '[NEEDS CLARIFICATION: who?]'
    expect(await post(approve, 'spec', { ...SPEC, shas: { [path('spec.md')]: sha('[NEEDS CLARIFICATION: who?]') } })).toEqual([409, 'spec.md has open questions'])
    untouched()
    h.refs.main = { ...FILES }
    await post(approve, 'spec', SPEC)
    h.refs.main[path('spec.md')] = '# Changed'
    expect(await post(approve, 'plan', { shas: shas('plan.md') })).toEqual([409, 'files changed since the spec stage was approved'])
    // The changed spec itself can be approved again.
    expect((await post(approve, 'spec', { ...SPEC, shas: { [path('spec.md')]: sha('# Changed') } }))[0]).toBe(200)
  })

  it('refuses a stage in the wrong state and a held spec', async () => {
    for (const state of ['requested', 'running', 'invalid', 'rejected']) {
      stage('spec').state = state
      expect(await post(approve, 'spec', SPEC)).toEqual([409, `the spec stage is ${state}`])
    }
    stage('spec').state = 'ready'
    data.spec.status = 'paused'
    expect(await post(approve, 'spec', SPEC)).toEqual([409, 'the spec is paused'])
    expect(data.audit).toHaveLength(0)
  })

  it('lets one of two racing approvals through, and keeps nothing when the audit write fails', async () => {
    const create = vi.spyOn(client.auditLog, 'create').mockRejectedValueOnce(new Error('db down'))
    await expect(post(approve, 'spec', SPEC)).rejects.toThrow('db down')
    create.mockRestore()
    untouched()
    expect(stage('spec').state).toBe('ready')
    const results = await Promise.all([post(approve, 'spec', SPEC), post(approve, 'spec', SPEC)])
    expect(results.map(r => r[0]).sort()).toEqual([200, 409])
    expect(data.audit).toHaveLength(1)
  })

  it('reads the docs branch only while main lacks the feature', async () => {
    h.refs = { main: {}, 'spec/a': { ...FILES } }
    expect((await post(approve, 'spec', SPEC))[0]).toBe(409) // no docs branch: main
    data.spec.docsBranch = 'spec/gone'
    expect(await post(approve, 'spec', SPEC)).toEqual([409, 'the files cannot be read from the repo'])
    data.spec.docsBranch = 'spec/a'
    expect((await post(approve, 'spec', SPEC))[0]).toBe(200)
    h.refs.main = { [path('spec.md')]: '# Merged' }
    expect((await post(approve, 'plan', { shas: shas('plan.md') }))[0]).toBe(409)
  })
})
