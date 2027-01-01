import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ db: {} as any, userId: 'admin-1', denial: '', refs: {} as Record<string, Record<string, string>>, fail: null as Error | null, moved: '' }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: h.userId } } }))
vi.mock('./deploy-key', () => ({ SpecKeyError: class SpecKeyError extends Error {}, fetchSpecRepo: async () => {
  if (h.fail) throw h.fail
  const { GitReadError } = await import('./git-reader')
  const files = (ref: string) => { if (!h.refs[ref]) throw new GitReadError('no such branch', 'ref-not-found'); return h.refs[ref] }
  return {
    listFiles: async (ref: string, path: string) => Object.entries(files(ref)).filter(([p]) => p.startsWith(`${path}/`)).map(([p, body]) => ({ path: p, sha: sha(body) })),
    readFile: async (ref: string, path: string) => {
      const body = h.moved && path.endsWith('/spec.md') ? h.moved : files(ref)[path]
      if (body === 'too-large' || body === 'invalid-input') throw new GitReadError('cannot be read', body)
      return body === undefined ? null : { sha: sha(body), content: Buffer.from(body) }
    },
  }
} }))

import { POST as approve } from '@/app/api/specs/[id]/stages/[stage]/approve/route'
import { POST as requestChanges } from '@/app/api/specs/[id]/stages/[stage]/request-changes/route'
import { Prisma } from '@prisma/client'
import { SpecKeyError } from './deploy-key'

const sha = (body: string) => createHash('sha1').update(body).digest('hex')
const path = (name: string) => `specs/001-a/${name}`
const FILES = {
  [path('spec.md')]: '# Feature Specification: A', [path('plan.md')]: '# Plan',
  [path('tasks.md')]: '## Slice S1: One  depends: none  est: +10 lines\nFiles: a.ts\n- [ ] T001 do it\n',
}
const shas = (...names: string[]) => Object.fromEntries(names.map(n => [path(n), sha(FILES[path(n)])]))
const SPEC = { shas: shas('spec.md'), uiChange: false }

let data: { spec: any; stages: any[]; audit: any[]; slices?: any[] }
let queue: Promise<unknown>
const load = () => structuredClone({ ...data.spec, stages: data.stages, slices: data.slices ?? [] })
const client = {
  spec: { findUnique: async ({ where }: any) => (where.id === 's1' ? load() : null), findUniqueOrThrow: async () => load(), update: async (a: any) => Object.assign(data.spec, a.data) },
  specStage: { updateMany: async ({ where, data: next }: any) => {
    const is = (value: unknown, want: any) => want === undefined || (want.in ? want.in.includes(value) : value === want)
    const rows = data.stages.filter(s => is(s.id, where.id) && is(s.stage, where.stage) && is(s.state, where.state) && is(s.pendingAction, where.pendingAction))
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
  vi.restoreAllMocks()
  Object.assign(h, { userId: 'admin-1', denial: '', refs: { main: { ...FILES } }, fail: null, moved: '' })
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
    expect(await post(approve, 'spec', { ...SPEC, shas: shown })).toEqual([409, expect.stringMatching(/^the files differ from the ones shown: specs\/001-a\/(spec|plan)\.md; reload$/)])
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

  it('refuses what the planner refuses: no source can approve a later stage before the spec stage, open questions, a changed earlier file', async () => {
    for (const source of ['bug', 'discord', 'unknown', 'chat']) {
      data.spec.source = source
      expect(await post(approve, 'plan', { shas: shas('plan.md') })).toEqual([409, 'an earlier stage is not approved'])
    }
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

  it.each(['too-large', 'invalid-input'])('refuses to approve a file that cannot be read (%s)', async code => {
    const listed = (name: string) => ({ [path(name)]: sha(code) })
    h.refs.main[path('spec.md')] = code
    expect(await post(approve, 'spec', { ...SPEC, shas: listed('spec.md') })).toEqual([409, 'spec.md is missing or cannot be read'])
    untouched()
    h.refs.main = { ...FILES }
    await post(approve, 'spec', SPEC)
    h.refs.main[path('plan.md')] = code
    expect(await post(approve, 'plan', { shas: listed('plan.md') })).toEqual([409, 'the plan file is missing or invalid'])
    h.refs.main = { ...FILES }
    await post(approve, 'plan', { shas: shas('plan.md') })
    h.refs.main[path('tasks.md')] = code
    expect(await post(approve, 'tasks', { shas: listed('tasks.md') })).toEqual([409, 'the tasks file is missing or invalid'])
    expect([stage('plan').state, stage('tasks').state]).toEqual(['approved', 'ready'])
  })

  it('refuses a stage in the wrong state', async () => {
    for (const state of ['requested', 'running', 'invalid', 'rejected']) {
      stage('spec').state = state
      expect(await post(approve, 'spec', SPEC)).toEqual([409, `the spec stage is ${state}`])
    }
    expect(data.audit).toHaveLength(0)
  })

  it.each(['paused', 'blocked', 'superseded', 'abandoned'])('refuses a %s spec', async status => {
    data.spec.status = status
    expect(await post(approve, 'spec', SPEC)).toEqual([409, `the spec is ${status}`])
    expect([data.audit.length, data.spec.status, stage('spec').approvedByUserId]).toEqual([0, status, undefined])
  })

  it('lets one of two racing approvals through, and keeps nothing when the audit write fails', async () => {
    const create = vi.spyOn(client.auditLog, 'create').mockRejectedValueOnce(new Error('db down'))
    await expect(post(approve, 'spec', SPEC)).rejects.toThrow('db down')
    create.mockRestore()
    untouched()
    expect(stage('spec').state).toBe('ready')
    const lock = vi.spyOn(client, '$queryRaw'), write = vi.spyOn(client.specStage, 'updateMany')
    const results = await Promise.all([post(approve, 'spec', SPEC), post(approve, 'spec', SPEC)])
    expect(results.map(r => r[0]).sort()).toEqual([200, 409])
    expect(data.audit).toHaveLength(1)
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0])
    expect(String(lock.mock.calls[0])).toContain('FOR UPDATE')
  })

  it('lets one of two racing re-approvals of a changed file through', async () => {
    // The state stays "approved", so only the comparison with what was judged can refuse the second.
    Object.assign(stage('spec'), { state: 'approved', approvedByUserId: 'admin-2', approvedShas: { [path('spec.md')]: sha('old') } })
    const results = await Promise.all([post(approve, 'spec', SPEC), post(approve, 'spec', SPEC)])
    expect(results.map(r => r[0]).sort()).toEqual([200, 409])
    expect(data.audit).toHaveLength(1)
  })

  it('lets a skipped spec stage be approved, and refuses the plan until then', async () => {
    Object.assign(stage('spec'), { state: 'approved', approvedShas: SPEC.shas })
    expect(await post(approve, 'plan', { shas: shas('plan.md') })).toEqual([409, 'the spec stage was skipped: approve it first, with uiChange'])
    expect((await post(approve, 'spec', SPEC))[0]).toBe(200)
    expect((await post(approve, 'plan', { shas: shas('plan.md') }))[0]).toBe(200)
  })

  it('refuses a missing feature dir, body or stage file', async () => {
    expect((await post(approve, 'spec', { uiChange: false }))[0]).toBe(400)
    delete h.refs.main[path('plan.md')]
    expect(await post(approve, 'plan', { shas: {} })).toEqual([409, 'the plan files are not in the repo'])
    data.spec.featureDir = null
    expect(await post(approve, 'spec', SPEC)).toEqual([409, 'no feature directory is recorded for this spec yet'])
    untouched()
  })

  it.each([['an unlisted blob', 'moved'], ["another listed file's blob", FILES[path('plan.md')]]])('refuses when the read returns %s', async (_name, body) => {
    h.moved = body
    expect(await post(approve, 'spec', SPEC)).toEqual([409, 'the files changed while being read; reload'])
    untouched()
  })

  it.each([
    [new SpecKeyError('Git provider not configured'), 'Git provider not configured'],
    [new Error('token=fake-token'), 'Error'],
  ])('answers 503 when the repo cannot be read, logging only our own messages (%s)', async (error, logged) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.fail = error
    expect(await post(approve, 'spec', SPEC)).toEqual([503, 'the repo could not be read'])
    expect(warn.mock.calls).toEqual([[`[spec-read] example/app: read failed (${logged})`]])
    untouched()
  })

  it('reads the docs branch only while main lacks the feature', async () => {
    h.refs = { main: {}, 'spec/a': { ...FILES } }
    expect((await post(approve, 'spec', SPEC))[0]).toBe(409) // no docs branch: main
    data.spec.docsBranch = 'spec/gone'
    expect(await post(approve, 'spec', SPEC)).toEqual([409, 'the files cannot be read from the repo'])
    data.spec.docsBranch = 'spec/a'
    expect((await post(approve, 'spec', SPEC))[0]).toBe(200)
    for (const name of ['plan', 'tasks']) expect((await post(approve, name, { shas: shas(`${name}.md`) }))[0]).toBe(200)
    expect(data.spec.status).toBe('planned') // not tasked until the docs PR merges
    h.refs.main = { [path('spec.md')]: '# Merged' }
    expect(await post(approve, 'spec', SPEC)).toEqual([409, `the files differ from the ones shown: ${path('spec.md')}; reload`])
  })
})

describe('request changes', () => {
  const COMMENT = { comment: 'Please split the second step' }
  const ASKED = '# A\n[NEEDS CLARIFICATION: who signs?]\n[NEEDS CLARIFICATION: how long?]'
  const answers = (question = 'who signs?', answer = 'an admin') => ({ answers: [{ question, answer }] })
  const approveAll = async () => {
    await post(approve, 'spec', { ...SPEC, uiChange: true })
    for (const name of ['plan', 'tasks']) await post(approve, name, { shas: shas(`${name}.md`) })
    data.audit = []
  }

  it('records the comment, clears the approval and marks later approved stages stale', async () => {
    await approveAll()
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([200, ''])
    expect(stage('spec')).toMatchObject({
      state: 'requested', pendingAction: 'request_changes', pendingComment: COMMENT.comment,
      approvedByUserId: null, approvedAt: null, approvedShas: Prisma.DbNull, uiApprovedByUserId: null, uiApprovedAt: null,
    })
    expect([stage('plan').state, stage('tasks').state, data.spec.status]).toEqual(['stale', 'stale', 'requested'])
    expect(data.audit).toMatchObject([{ userId: 'admin-1', action: 'factory.stage.request_changes', target: 'spec:s1' }])
    expect(data.audit[0].detail).toEqual({ stage: 'spec', commentLength: COMMENT.comment.length })
    expect(JSON.stringify(data.audit)).not.toContain(COMMENT.comment)
  })

  it('leaves earlier stages, their UI approval and unapproved later stages alone', async () => {
    await approveAll()
    stage('tasks').state = 'ready'
    expect(await post(requestChanges, 'plan', COMMENT)).toEqual([200, ''])
    expect(stage('spec')).toMatchObject({ state: 'approved', uiApprovedByUserId: 'admin-1' })
    expect([stage('plan').state, stage('tasks').state, data.spec.status]).toEqual(['requested', 'ready', 'clarified'])
    expect(stage('plan')).toMatchObject({ approvedByUserId: null, approvedAt: null, approvedShas: Prisma.DbNull, pendingAction: 'request_changes' })
  })

  it('records answers to open questions as readable text, and audits only their lengths', async () => {
    h.refs.main[path('spec.md')] = ASKED
    const body = { answers: [...answers().answers, ...answers('how long?', 'a week').answers] }
    expect(await post(requestChanges, 'spec', body)).toEqual([200, ''])
    expect(stage('spec')).toMatchObject({ state: 'requested', pendingAction: 'answer', pendingComment: 'Q: who signs?\nA: an admin\n\nQ: how long?\nA: a week' })
    expect(data.audit[0].detail).toEqual({ stage: 'spec', answerLengths: [8, 6] })
    expect(JSON.stringify(data.audit)).not.toMatch(/who signs|an admin|a week/)
  })

  it('refuses an answer to a question that is not open, and answers for another stage', async () => {
    h.refs.main[path('spec.md')] = ASKED
    expect(await post(requestChanges, 'spec', answers('who pays?'))).toEqual([409, 'a question is not open in spec.md; reload'])
    expect(await post(requestChanges, 'plan', answers())).toEqual([400, 'answers are for the spec stage'])
    delete h.refs.main[path('spec.md')]
    expect(await post(requestChanges, 'spec', answers())).toEqual([409, 'spec.md is missing or cannot be read'])
    untouched()
  })

  it('refuses two answers to one question', async () => {
    h.refs.main[path('spec.md')] = ASKED
    const body = { answers: [...answers('who signs?', 'yes').answers, ...answers('who signs?', 'no').answers] }
    expect(await post(requestChanges, 'spec', body)).toEqual([400, 'each question may be answered once'])
    untouched()
  })

  it('records an answer to a marker without a question', async () => {
    h.refs.main[path('spec.md')] = '[NEEDS CLARIFICATION]'
    expect(await post(requestChanges, 'spec', answers(''))).toEqual([200, ''])
    expect(stage('spec').pendingComment).toBe('Q: (marker without a question)\nA: an admin')
  })

  const ten = Array.from({ length: 10 }, (_, i) => `q${i}?`)
  it.each([
    ['a comment of 4000 characters', [], { comment: 'x'.repeat(4000) }],
    ['10 answers', ten, { answers: ten.map(question => ({ question, answer: 'yes' })) }],
    ['a question of 500 and an answer of 1000 characters', ['q'.repeat(500)], answers('q'.repeat(500), 'x'.repeat(1000))],
    ['a question of 300 emoji', ['\u{1F600}'.repeat(300)], answers('\u{1F600}'.repeat(300))],
  ])('accepts %s', async (_name, asked, body) => {
    h.refs.main[path('spec.md')] = asked.map(q => `[NEEDS CLARIFICATION:${q}]`).join('\n')
    expect(await post(requestChanges, 'spec', body)).toEqual([200, ''])
  })

  it.each([
    ['nothing', {}], ['both', { ...COMMENT, ...answers() }], ['an empty comment', { comment: '  ' }], ['a long comment', { comment: 'x'.repeat(4001) }],
    ['a non-string', { comment: 5 }], ['a NUL', { comment: 'a\0b' }], ['no answers', { answers: [] }], ['11 answers', { answers: Array(11).fill(answers().answers[0]) }],
    ['a null answer', { answers: [null] }], ['a long question', answers('q'.repeat(501))], ['a long answer', answers('who signs?', 'x'.repeat(1001))], ['an empty answer', answers('who signs?', '')],
  ])('answers 400 to %s', async (_name, body) => {
    h.refs.main[path('spec.md')] = ASKED
    expect((await post(requestChanges, 'spec', body))[0]).toBe(400)
    untouched()
  })

  it('refuses non-admins', async () => {
    h.denial = 'Unauthorized'
    expect((await post(requestChanges, 'spec', COMMENT))[0]).toBe(401)
    Object.assign(h, { denial: '', userId: '' })
    expect((await post(requestChanges, 'spec', COMMENT))[0]).toBe(403)
    untouched()
  })

  it.each(['paused', 'blocked', 'superseded', 'abandoned'])('refuses a %s spec', async status => {
    data.spec.status = status
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, `the spec is ${status}`])
    expect(data.audit).toHaveLength(0)
  })

  it('refuses a missing, requested, running or already pending stage', async () => {
    for (const state of ['requested', 'running']) {
      stage('spec').state = state
      expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, `the spec stage is ${state}`])
    }
    Object.assign(stage('spec'), { state: 'ready', pendingAction: 'resend' })
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, 'the spec stage already has a pending action'])
    data.stages.shift()
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, 'the spec stage is missing'])
    expect(data.audit).toHaveLength(0)
  })

  it.each(['requested', 'running', 'in_review', 'merged', 'blocked', 'skipped'])('refuses once a slice is %s', async state => {
    data.slices = [{ state: 'waiting' }, { state }]
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, 'work has started on a slice'])
    untouched()
  })

  it('refuses once a waiting or ready slice has a dispatcher request', async () => {
    data.slices = [{ state: 'ready', dispatcherRef: 'sk-1-s1' }]
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, 'work has started on a slice'])
    untouched()
  })

  it('judges the slices again under the lock', async () => {
    data.slices = [{ state: 'ready' }]
    vi.spyOn(client.spec, 'findUniqueOrThrow').mockImplementationOnce(async () => ({ ...load(), slices: [{ state: 'requested' }] }))
    expect(await post(requestChanges, 'spec', COMMENT)).toEqual([409, 'work has started on a slice'])
    untouched()
  })

  it.each([['approval', [approve, requestChanges]], ['request', [requestChanges, approve]]] as const)('lets only the first through when the %s races ahead', async (_name, routes) => {
    const lock = vi.spyOn(client, '$queryRaw')
    // Both read the stage before either writes.
    const results = await Promise.all(routes.map(r => post(r, 'spec', r === approve ? SPEC : COMMENT)))
    expect(results.map(r => r[0]).sort()).toEqual([200, 409])
    expect(results.find(r => r[0] === 409)![1]).toBe('the spec changed meanwhile; reload')
    expect(data.audit).toHaveLength(1)
    expect(String(lock.mock.calls[0])).toContain('FOR UPDATE')
  })
})
