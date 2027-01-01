import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ db: {} as any, denial: '', capUsd: 20, refs: {} as Record<string, Record<string, string>>, fail: null as Error | null, hang: null as Promise<void> | null, moved: '', getSetting: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => { if (h.denial) throw new Error(h.denial); return { id: 'admin-1' } } }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: h.getSetting }))
vi.mock('@/lib/specs/deploy-key', () => ({ SpecKeyError: class SpecKeyError extends Error {}, fetchSpecRepo: async () => {
  await h.hang
  if (h.fail) throw h.fail
  const { GitReadError } = await import('@/lib/specs/git-reader')
  const files = (ref: string) => { if (!h.refs[ref]) throw new GitReadError('no such branch', 'ref-not-found'); return h.refs[ref] }
  return {
    listFiles: async (ref: string, path: string) => path.endsWith('-broken') ? Promise.reject(new GitReadError('git ls-tree failed: timed out', 'timeout')) : Object.entries(files(ref)).filter(([p]) => p.startsWith(`${path}/`)).map(([p, body]) => ({ path: p, sha: sha(body) })),
    readFile: async (ref: string, path: string) => {
      const body = h.moved && path.endsWith('/spec.md') ? h.moved : files(ref)[path]
      if (body === 'TOO LARGE') throw new GitReadError('file too large', 'too-large')
      if (body === 'NOT A FILE') throw new GitReadError('not a regular file', 'invalid-input')
      if (body === 'TIMEOUT') throw new GitReadError('git cat-file failed: timed out', 'timeout')
      if (body === 'BROKEN') throw new Error('token=fake-token')
      return body === undefined ? null : { sha: sha(body), content: Buffer.from(body) }
    },
  }
} }))

import { POST as approve } from '@/app/api/specs/[id]/stages/[stage]/approve/route'
import { POST as requestChanges } from '@/app/api/specs/[id]/stages/[stage]/request-changes/route'
import { parseTasks } from '@/lib/specs/parse'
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
const post = (route: typeof approve, name: string, body: unknown) =>
  route(new NextRequest('http://x', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 's1', stage: name }) })
const shasOf = (documents: any) => Object.fromEntries(documents.files.map((f: any) => [f.path, f.sha]))
const approved = (name: 'spec' | 'plan', over: Record<string, unknown> = {}) =>
  stage(name, { state: 'approved', approvedShas: { [path(`${name}.md`)]: sha(FILES[path(`${name}.md`)]) }, approvedByUserId: 'admin-1', ...over })
const UNREADABLE = "the project's files could not be read; try again later"
const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  Object.assign(h, { denial: '', capUsd: 20, refs: { main: { ...FILES } }, fail: null, hang: null, moved: '' })
  h.getSetting.mockReset().mockImplementation(async () => h.capUsd)
  data = { id: 's1', ref: 'sk-1', title: 'A', repo: 'example/app', featureDir: '001-a', docsBranch: null, docsPrUrl: null, status: 'draft', source: 'chat', createdAt: new Date(0), stages: [stage('spec')], slices: [] }
  h.db.spec = { findUnique: vi.fn(async ({ where }: any) => (where.id === 's1' ? structuredClone(data) : null)), findUniqueOrThrow: async () => structuredClone(data), update: async () => data, findMany: vi.fn(async () => []) }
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
      stages: { spec: { state: 'requested', running: false, approvedAt: '1970-01-01T00:00:00.000Z', pending: true, prUrl: 'https://git.example.com/pr/1', spendUsd: 1.5 }, plan: null, tasks: null },
      slices: [{ key: 'S2', title: 'Two', state: 'merged', running: false, dependsOn: [], prUrl: null, spendUsd: 2 }, { key: 'S10', title: 'Ten', state: 'waiting', running: false, dependsOn: ['S2'], prUrl: null, spendUsd: null }],
      spendUsd: 3.5, capUsd: 20, documentsError: null,
      documents: { stage: 'spec', changed: false, errors: [], questions: [], files: [{ path: path('spec.md'), sha: sha(FILES[path('spec.md')]), content: '# A <script>x</script>', problem: null }] },
    })
    expect(JSON.stringify(body)).not.toContain('SECRET')
    expect(h.db.spec.findUnique.mock.calls[0][0].select.stages.select).not.toHaveProperty('pendingComment')
    h.capUsd = 7
    expect((await get()).body.capUsd).toBe(7)
    expect(h.getSetting).toHaveBeenLastCalledWith('factory.usage.perSpecUsd', { cached: false })
    data.stages[0].pendingAction = 'resend'
    expect((await get()).body.stages.spec.pending).toBe(false)
  })

  it.each([[null, true], ['running', true], ['in_review', false]])('says whether a running row with gate state %s really runs', async (gateState, running) => {
    data.stages = [stage('spec', { state: 'running', gateState })]
    data.slices = [{ key: 'S1', state: 'running', gateState, usage: null }]
    const { body } = await get()
    expect([body.stages.spec.running, body.slices[0].running]).toEqual([running, running])
  })

  it('names the stage changed since its approval as the one to approve', async () => {
    data.stages = [approved('spec'), stage('plan')]
    h.refs.main[path('spec.md')] = '# Changed'
    const { waitingForOwner, documents } = (await get()).body
    expect([waitingForOwner, documents.stage, documents.changed]).toEqual([{ kind: 'approve', stage: 'spec' }, 'spec', true])
    expect((await post(approve, 'spec', { shas: shasOf(documents), uiChange: false })).status).toBe(200)
  })

  it.each([['a slice was sent', 'sk-1-s1', false], ['no slice was sent', null, true]])('says whether ticked tasks.md changed the approval when %s', async (_name, dispatcherRef, changed) => {
    data.stages = [approved('spec'), approved('plan', { approvedShas: { [path('plan.md')]: sha('# Plan'), [path('research.md')]: sha('# Research') } }),
      stage('tasks', { state: 'approved', approvedShas: { [path('tasks.md')]: sha(FILES[path('tasks.md')]) }, approvedByUserId: 'admin-1' })]
    data.slices = [{ key: 'S1', state: 'merged', dependsOn: [], dispatcherRef, usage: null }]
    h.refs.main[path('tasks.md')] = FILES[path('tasks.md')].replace('[ ]', '[x]')
    const { body } = await get()
    expect([body.documents.stage, body.documents.changed]).toEqual(['tasks', changed])
    expect(body.slices[0]).not.toHaveProperty('dispatcherRef')
    h.refs.main[path('plan.md')] = '# Changed'
    const { documents } = (await get()).body
    expect([documents.stage, documents.changed]).toEqual(['plan', true])
  })

  it('shows a skipped stage that still waits for a person', async () => {
    data.stages = [approved('spec', { approvedByUserId: null }), stage('plan')]
    const { waitingForOwner, documents } = (await get()).body
    expect([waitingForOwner, documents.stage, documents.changed]).toEqual([{ kind: 'approve', stage: 'spec' }, 'spec', false])
  })

  it('reads the docs branch while main has no files, and its shas are accepted by approve', async () => {
    h.refs = { main: {}, 'spec/a': { ...FILES } }
    data.docsBranch = 'spec/a'
    for (const name of ['spec', 'plan', 'tasks']) {
      const { documents, waitingForOwner } = (await get()).body
      expect([documents.stage, waitingForOwner]).toEqual([name, { kind: 'approve', stage: name }])
      const shas = shasOf(documents)
      expect((await post(approve, name, { shas, uiChange: false })).status).toBe(200)
      const done = stage(name, { state: 'approved', approvedShas: shas, approvedByUserId: 'admin-1' })
      data.stages = [...data.stages.filter((s: any) => s.stage !== name), done]
      if (name !== 'tasks') data.stages.push(stage(name === 'spec' ? 'plan' : 'tasks'))
    }
    expect((await get()).body.documents.stage).toBe('tasks')
    h.refs['spec/a'][path('spec.md')] = '# Changed'
    expect((await get()).body.documents.stage).toBe('spec')
  })

  it('returns the open questions as the parser does, and request-changes accepts answers to them', async () => {
    h.refs.main[path('spec.md')] = '# A\n[NEEDS CLARIFICATION:  who   signs?]'
    const { questions } = (await get()).body.documents
    expect(questions).toEqual([{ line: 2, question: 'who signs?' }])
    const answers = questions.map((q: any) => ({ question: q.question, answer: 'yes' }))
    expect((await post(requestChanges, 'spec', { answers })).status).toBe(200)
  })

  it('says why the parser refuses the stage shown', async () => {
    data.stages = [approved('spec'), approved('plan'), stage('tasks', { state: 'invalid' })]
    delete h.refs.main[path('research.md')]
    h.refs.main[path('tasks.md')] = '## Slice one'
    const parsed = parseTasks('## Slice one')
    expect((await get()).body.documents).toMatchObject({ stage: 'tasks', errors: parsed.ok ? [] : parsed.errors })
    data.stages = [stage('spec')]
    h.refs.main[path('spec.md')] = `[NEEDS CLARIFICATION: who?]${'x'.repeat(262_144)}`
    expect((await get()).body.documents).toMatchObject({ questions: null, errors: ['file is over 262144 characters'] })
  })

  it('shows the description while another main file is unreadable, and marks an unreadable one', async () => {
    h.refs.main[path('plan.md')] = 'TOO LARGE'
    const { documents } = (await get()).body
    expect([documents.stage, documents.files[0].content]).toEqual(['spec', FILES[path('spec.md')]])
    expect((await post(approve, 'spec', { shas: shasOf(documents), uiChange: false })).status).toBe(200)
    h.refs.main[path('spec.md')] = 'TOO LARGE'
    expect((await get()).body.documents).toMatchObject({
      questions: null, files: [{ path: path('spec.md'), sha: sha('TOO LARGE'), content: null, problem: 'not_shown' }],
    })
  })

  it('says which files are missing or not shown, and still lists their shas', async () => {
    data.stages = [approved('spec'), stage('plan')]
    delete h.refs.main[path('plan.md')]
    const files = async () => (await get()).body.documents.files.map((f: any) => [f.path, !!f.sha, f.content?.length ?? null, f.problem])
    h.refs.main[path('research.md')] = 'TOO LARGE'
    expect(await files()).toEqual([[path('plan.md'), false, null, 'missing'], [path('research.md'), true, null, 'not_shown']])
    h.refs.main[path('research.md')] = 'NOT A FILE'
    expect((await files())[1]).toEqual([path('research.md'), true, null, 'not_shown'])
    h.refs.main[path('research.md')] = 'TOO LARGE'
    // Each is under the reader's per-file limit; together they pass its output limit.
    for (let i = 0; i < 5; i++) h.refs.main[path(`contracts/${i}.md`)] = 'x'.repeat(1024 * 1024)
    expect((await files()).slice(2).map((f: any) => f[3])).toEqual([null, null, null, null, 'not_shown'])
  })

  it('returns the text of at most 100 files', async () => {
    data.stages = [approved('spec'), stage('plan')]
    delete h.refs.main[path('research.md')]
    for (let i = 0; i < 101; i++) h.refs.main[path(`contracts/${i}.md`)] = 'x'
    const { files } = (await get()).body.documents
    expect(files.map((f: any) => f.problem)).toEqual([...Array(100).fill(null), 'not_shown', 'not_shown'])
    expect(files.every((f: any) => f.sha)).toBe(true)
  })

  const research = (body: string) => () => { data.stages = [approved('spec'), stage('plan')]; h.refs.main[path('research.md')] = body }
  it.each([
    ['the git server', () => { h.fail = new Error('token=fake-token') }, UNREADABLE, '[spec-read] example/app: read failed (Error)'],
    ['a missing branch', () => { h.refs = {} }, UNREADABLE, '[spec-read] example/app: read failed (no such branch)'],
    ['a slow file', research('TIMEOUT'), UNREADABLE, '[spec-detail] example/app: documents not read (git cat-file failed: timed out)'],
    ['a broken file', research('BROKEN'), UNREADABLE, '[spec-detail] example/app: documents not read (Error)'],
    ['files that keep still', () => { h.moved = 'moved' }, 'the files changed while being read; reload', null],
  ])('still returns the rows without %s, and logs the cause once', async (_name, broken, error, logged) => {
    const warn = quiet()
    broken()
    const { status, body } = await get()
    expect([status, body.ref, body.documents, body.documentsError]).toEqual([200, 'sk-1', null, error])
    expect(warn.mock.calls).toEqual(logged ? [[logged]] : [])
    expect(JSON.stringify(body)).not.toContain('fake-token')
  })

  it('reports nothing wrong for a feature with nothing written yet', async () => {
    const warn = quiet()
    data.featureDir = null
    const { body } = await get()
    expect([body.documents, body.documentsError, body.blockedReason]).toEqual([null, null, null])
    expect(warn).not.toHaveBeenCalled()
  })

  it('answers with the rows when git takes too long', async () => {
    const warn = quiet()
    vi.useFakeTimers()
    let release = () => {}
    h.hang = new Promise<void>(done => { release = done })
    const answer = get()
    await vi.advanceTimersByTimeAsync(15_000)
    const { status, body } = await answer
    expect([status, body.ref, body.documents, body.documentsError]).toEqual([200, 'sk-1', null, UNREADABLE])
    expect(warn.mock.calls).toEqual([['[spec-detail] example/app: documents not read (timed out)']])
    release()
    h.hang = null
    await get()
    expect(vi.getTimerCount()).toBe(0)
  })

  const blocked = (key: string, gateState: string | null = null) => ({ key, state: 'blocked', gateState, usage: null })
  const stuck = (pendingAction: string) => [stage('plan', { state: 'running', gateState: 'stuck', pendingAction })]
  it.each([
    ['the first blocked slice', { slices: [blocked('S10'), blocked('S2')] }, [], 'step S2 is blocked'],
    ['a slice whose request ended, before sync says so', { status: 'in progress', slices: [blocked('S2', 'closed')] }, [], 'step S2 is blocked: its request ended without a result (closed)'],
    ['a stuck request', { stages: stuck('none') }, [], 'the plan request ended without a result (stuck)'],
    ['a stuck request already answered', { stages: stuck('answer') }, [], null],
    ['a duplicate number', {}, ['0001-b'], 'an earlier feature has the same number'],
    ['another number', {}, ['002-b'], null],
    ['an earlier directory no longer on main', {}, ['001-gone'], null],
    ['an earlier directory git cannot list', {}, ['001-broken'], null],
    ['its own directory gone', { featureDir: '003-gone' }, ['003-b'], 'its files are no longer in the project'],
    ['not blocked', { status: 'draft' }, ['0001-b'], null],
    ['paused with a blocked slice', { status: 'paused', slices: [blocked('S2')] }, [], null],
  ])('says why it is blocked: %s', async (_name, over, earlier, reason) => {
    Object.assign(data, { status: 'blocked' }, over)
    h.refs.main['specs/0001-b/spec.md'] = h.refs.main['specs/002-b/spec.md'] = h.refs.main['specs/003-b/spec.md'] = '# B'
    h.db.spec.findMany.mockResolvedValue(earlier.map(featureDir => ({ featureDir })))
    expect((await get()).body.blockedReason).toBe(reason)
    if (reason === 'an earlier feature has the same number') expect(h.db.spec.findMany).toHaveBeenCalledWith({ where: { repo: 'example/app', id: { not: 's1' }, createdAt: { lt: new Date(0) } }, select: { featureDir: true } })
  })

  it('looks for the earlier directory on main while reading the docs branch', async () => {
    Object.assign(data, { status: 'blocked', docsBranch: 'spec/a' })
    h.refs = { main: { 'specs/0001-b/spec.md': '# B' }, 'spec/a': { ...FILES } }
    h.db.spec.findMany.mockResolvedValue([{ featureDir: '0001-b' }])
    expect((await get()).body.blockedReason).toBe('an earlier feature has the same number')
  })

  it('does not name a duplicate number when git could not be read', async () => {
    quiet()
    data.status = 'blocked'
    h.fail = new Error('down')
    h.db.spec.findMany.mockResolvedValue([{ featureDir: '0001-b' }])
    expect((await get()).body.blockedReason).toBeNull()
  })
})
