import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ db: {} as any, denial: '', capUsd: 20, refs: {} as Record<string, Record<string, string>>, fail: null as Error | null, getSetting: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: 'admin-1' } } }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: h.getSetting }))
vi.mock('@/lib/specs/deploy-key', () => ({ SpecKeyError: class SpecKeyError extends Error {}, fetchSpecRepo: async () => {
  if (h.fail) throw h.fail
  const { GitReadError } = await import('@/lib/specs/git-reader')
  const files = (ref: string) => { if (!h.refs[ref]) throw new GitReadError('no such branch', 'ref-not-found'); return h.refs[ref] }
  return {
    listFiles: async (ref: string, path: string) => Object.entries(files(ref)).filter(([p]) => p.startsWith(`${path}/`)).map(([p, body]) => ({ path: p, sha: sha(body) })),
    readFile: async (ref: string, path: string) => {
      const body = files(ref)[path]
      if (body === 'TOO LARGE') throw new GitReadError('file too large', 'too-large')
      return body === undefined ? null : { sha: sha(body), content: Buffer.from(body) }
    },
  }
} }))

import { POST as approve } from '@/app/api/specs/[id]/stages/[stage]/approve/route'
import { GET } from './route'

const sha = (body: string) => createHash('sha1').update(body).digest('hex')
const path = (name: string) => `specs/001-a/${name}`
const FILES = { [path('spec.md')]: '# A <script>x</script>', [path('plan.md')]: '# Plan', [path('research.md')]: '# Research', [path('tasks.md')]: '## Slice S1: One  depends: none  est: +10 lines\nFiles: a.ts\n- [ ] T001 do it\n' }
let data: any
const stage = (name: string, over: Record<string, unknown> = {}) =>
  ({ id: name, stage: name, state: 'ready', gateState: null, prUrl: null, usage: null, approvedAt: null, approvedShas: null, approvedByUserId: null, uiApprovedByUserId: null, pendingAction: 'none', pendingComment: null, updatedAt: new Date(0), ...over })
const get = async (id = 's1') => {
  const res = await GET(new NextRequest('http://x'), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  vi.restoreAllMocks()
  Object.assign(h, { denial: '', capUsd: 20, refs: { main: { ...FILES } }, fail: null })
  h.getSetting.mockReset().mockImplementation(async () => h.capUsd)
  data = { id: 's1', ref: 'sk-1', title: 'A', repo: 'example/app', featureDir: '001-a', docsBranch: null, docsPrUrl: null, status: 'draft', source: 'chat', createdAt: new Date(0), stages: [stage('spec')], slices: [] }
  h.db.spec = { findUnique: vi.fn(async ({ where }: any) => (where.id === 's1' ? structuredClone(data) : null)), findUniqueOrThrow: async () => structuredClone(data), update: async () => data, count: async () => 1 }
  h.db.specStage = { updateMany: async () => ({ count: 1 }) }
  h.db.auditLog = { findFirst: async () => null, create: async () => {} }
  h.db.$queryRaw = async () => []
  h.db.$transaction = (fn: (tx: unknown) => unknown) => fn(h.db)
})

describe('GET /api/specs/[id]', () => {
  it.each([['Unauthorized', 401], ['MFA verification required', 403]])('refuses: %s', async (denial, status) => {
    h.denial = denial
    expect(await get()).toEqual({ status, body: { error: denial } })
    expect(h.db.spec.findUnique).not.toHaveBeenCalled()
  })

  it('answers 404 to an unknown id', async () => {
    expect((await get('nope')).status).toBe(404)
  })

  it('returns the rows, spend, cap and the files of the stage on main, with no comment text', async () => {
    Object.assign(data, {
      status: 'in progress',
      stages: [stage('spec', { state: 'requested', pendingAction: 'answer', pendingComment: 'SECRET words', approvedAt: new Date(0), prUrl: 'https://git.example.com/pr/1', usage: { t: { cost_usd: 1.5 } } })],
      slices: [{ key: 'S10', title: 'Ten', state: 'waiting', dependsOn: ['S2'], prUrl: null, usage: null }, { key: 'S2', title: 'Two', state: 'merged', dependsOn: [], prUrl: null, usage: { u: { cost_usd: 2 } } }],
    })
    const { body } = await get()
    expect(body).toEqual({
      id: 's1', ref: 'sk-1', title: 'A', repo: 'example/app', status: 'in progress', source: 'chat', blockedReason: null, waitingForOwner: null,
      stages: { spec: { state: 'requested', approvedAt: '1970-01-01T00:00:00.000Z', pending: true, prUrl: 'https://git.example.com/pr/1', spendUsd: 1.5 }, plan: null, tasks: null },
      slices: [{ key: 'S2', title: 'Two', state: 'merged', dependsOn: [], prUrl: null, spendUsd: 2 }, { key: 'S10', title: 'Ten', state: 'waiting', dependsOn: ['S2'], prUrl: null, spendUsd: null }],
      spendUsd: 3.5, capUsd: 20, documentsError: null,
      documents: { stage: 'spec', questions: [], files: [{ path: path('spec.md'), sha: sha(FILES[path('spec.md')]), content: '# A <script>x</script>', problem: null }] },
    })
    expect(JSON.stringify(body)).not.toContain('SECRET')
    expect(h.db.spec.findUnique.mock.calls[0][0].select.stages.select).not.toHaveProperty('pendingComment')
    h.capUsd = 7
    expect((await get()).body.capUsd).toBe(7)
    expect(h.getSetting).toHaveBeenLastCalledWith('factory.usage.perSpecUsd', { cached: false })
  })

  it('reads the docs branch while main has no files, and its shas are accepted by approve', async () => {
    h.refs = { main: {}, 'spec/a': { ...FILES } }
    data.docsBranch = 'spec/a'
    for (const name of ['spec', 'plan', 'tasks']) {
      const { documents, waitingForOwner } = (await get()).body
      expect([documents.stage, waitingForOwner]).toEqual([name, { kind: 'approve', stage: name }])
      const shas = Object.fromEntries(documents.files.map((f: any) => [f.path, f.sha]))
      const req = new NextRequest('http://x', { method: 'POST', body: JSON.stringify({ shas, uiChange: false }) })
      expect((await approve(req, { params: Promise.resolve({ id: 's1', stage: name }) })).status).toBe(200)
      const done = stage(name, { state: 'approved', approvedShas: shas, approvedByUserId: 'admin-1' })
      data.stages = [...data.stages.filter((s: any) => s.stage !== name), done]
      if (name !== 'tasks') data.stages.push(stage(name === 'spec' ? 'plan' : 'tasks'))
    }
    expect((await get()).body.documents.stage).toBe('tasks')
    h.refs['spec/a'][path('spec.md')] = '# Changed'
    expect((await get()).body.documents.stage).toBe('spec')
  })

  it('returns the open questions as the parser does', async () => {
    h.refs.main[path('spec.md')] = '# A\n[NEEDS CLARIFICATION:  who   signs?]'
    expect((await get()).body.documents.questions).toEqual([{ line: 2, question: 'who signs?' }])
  })

  it('says which files are missing or cut, and still lists their shas', async () => {
    data.stages = [stage('spec', { state: 'approved', approvedShas: { [path('spec.md')]: sha(FILES[path('spec.md')]) }, approvedByUserId: 'admin-1' }), stage('plan')]
    delete h.refs.main[path('plan.md')]
    const files = async () => (await get()).body.documents.files.map((f: any) => [f.path, !!f.sha, f.content?.length ?? null, f.problem])
    h.refs.main[path('research.md')] = 'TOO LARGE'
    expect(await files()).toEqual([[path('plan.md'), false, null, 'missing'], [path('research.md'), true, null, 'cut']])
    // Each is under the reader's per-file limit; together they pass its output limit.
    for (let i = 0; i < 5; i++) h.refs.main[path(`contracts/${i}.md`)] = 'x'.repeat(1024 * 1024)
    expect((await files()).slice(2).map((f: any) => f[3])).toEqual([null, null, null, null, 'cut'])
  })

  it.each([
    ['the git server', () => { h.fail = new Error('token=fake-token') }, 'the repo could not be read'],
    ['a missing branch', () => { h.refs = {} }, 'the files cannot be read from the repo'],
    ['an unrecorded feature dir', () => { data.featureDir = null }, 'no feature directory is recorded for this spec yet'],
  ])('still returns the rows without %s, and logs the cause only', async (_name, broken, error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    broken()
    const { status, body } = await get()
    expect([status, body.ref, body.documents, body.documentsError]).toEqual([200, 'sk-1', null, error])
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify([body, warn.mock.calls])).not.toContain('fake-token')
  })

  it.each([
    ['a blocked slice', { slices: [{ key: 'S2', state: 'blocked', usage: null }] }, 'step S2 is blocked'],
    ['a stuck request', { stages: [stage('plan', { state: 'running', gateState: 'stuck' })] }, 'the plan request ended without a result (stuck)'],
    ['a duplicate number', {}, 'an earlier feature has the same number'],
  ])('says why it is blocked: %s', async (_name, over, reason) => {
    Object.assign(data, { status: 'blocked' }, over)
    expect((await get()).body.blockedReason).toBe(reason)
  })
})
