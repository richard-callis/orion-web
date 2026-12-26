import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ db: {} as Record<string, any>, writes: [] as string[], sql: [] as string[], minutes: 2, list: vi.fn() }))
vi.mock('@/lib/dispatcher-requests', async actual => ({ ...await actual<object>(), listRequests: h.list }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/git-provider', () => ({ getGitProviderConfig: vi.fn(async () => ({ token: 'org-token' })) }))
vi.mock('@/lib/specs/deploy-key', () => ({ SpecKeyError: class extends Error {}, fetchSpecRepo: vi.fn() }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: vi.fn(async (k: string) => (k === 'factory.sync.minutes' ? h.minutes : false)) })) // factory.enabled off

import { runSpecSync, specSyncTick } from './spec-sync'
import { getGitProviderConfig } from '@/lib/git-provider'
import { SpecKeyError } from '@/lib/specs/deploy-key'
import { GitReadError } from '@/lib/specs/git-reader'
import { boundShas } from '@/lib/specs/planner'

const relations: Record<string, string> = { stages: 'specStage', slices: 'specSlice' }
const matches = (row: any, where: any): boolean => Object.entries<any>(where).every(([k, v]) => {
  if (k.includes('_')) return matches(row, v) // a compound unique key
  if (v?.every) return h.db[relations[k]].rows.filter((c: any) => c.specId === row.id).every((c: any) => matches(c, v.every))
  if (v?.in) return v.in.includes(row[k])
  if (v?.not === null && !v.notIn) return row[k] != null
  if (v?.notIn) return !v.notIn.includes(row[k]) && !(v.not === null && row[k] == null)
  return row[k] === v
})

const uniques: Record<string, string[]> = { spec: ['id'], specStage: ['specId', 'stage'], specSlice: ['specId', 'key'], factoryRepo: ['slug'] }

function table(name: string, defaults: object = {}) {
  const rows: any[] = []
  const find = async ({ where = {} }: any = {}) => rows.find(r => matches(r, where)) ?? null
  const create = async ({ data }: any) => { h.writes.push(name); const row = { id: `${name}${rows.length}`, ...defaults, ...data }; rows.push(row); return { ...row } }
  const update = async ({ where, data }: any) => { h.writes.push(name); return Object.assign(await find({ where }), data) }
  return {
    rows, create, update, findUnique: find, findFirst: find,
    findUniqueOrThrow: async (args: any) => { const row = await find(args); if (!row) throw new Error('not found'); return row },
    createMany: async ({ data, skipDuplicates }: any) => {
      for (const d of data) if (!(skipDuplicates && rows.some(r => uniques[name].every(k => r[k] === d[k])))) await create({ data: d })
    },
    updateMany: async ({ where, data }: any) => { for (const r of rows.filter(r => matches(r, where))) await update({ where: { id: r.id }, data }) },
    findMany: async ({ where = {}, include }: any = {}) => rows.filter(r => matches(r, where)).map(r => include
      ? include.spec ? { ...r, spec: h.db.spec.rows.find((s: any) => s.id === r.specId) } : { ...r, stages: h.db.specStage.rows.filter((s: any) => s.specId === r.id), slices: h.db.specSlice.rows.filter((s: any) => s.specId === r.id) }
      : { ...r }),
    upsert: async ({ where, update: data, create: fresh }: any) => (await find({ where })) ? update({ where, data }) : create({ data: fresh }),
    deleteMany: async ({ where }: any) => {
      let count = 0
      for (let i = rows.length; i--;) if (matches(rows[i], where)) { rows.splice(i, 1); count++; h.writes.push(name) }
      return { count }
    },
  }
}

const TASKS = '## Slice S1: One  depends: none  est: +10 lines\nFiles: a.ts\n- [x] T001 do it\n## Slice S2: Two  depends: S1  est: +10 lines\nFiles: b.ts\n- [ ] T002 do it\n'
type Files = Record<string, string | Error> // an Error is what reading that file throws
const reader = (files: Files) => ({
  listFiles: async (_ref: string, path: string) => Object.keys(files).filter(p => p.startsWith(`${path}/`)).map(p => ({ path: p, mode: '100644', sha: `blob:${String(files[p])}`, size: 1 })),
  readFile: async (_ref: string, path: string) => {
    const file = files[path]
    if (file instanceof Error) throw file
    return file === undefined ? null : { sha: `blob:${file.length}`, content: Buffer.from(file) }
  },
  history: async () => [{ sha: 'c1', date: '', changes: [] }],
})

let repos: Record<string, Files>
const open = async (slug: string) => {
  if (slug === 'acme/broken') throw new Error('row with a private-key') // not one of ours: may quote a row
  if (!repos[slug]) throw new (SpecKeyError as any)(`no access to ${slug} with org-token`)
  return reader(repos[slug])
}
const run = () => runSpecSync(new Date(1000), open)
const specs = () => h.db.spec.rows
const stages = () => h.db.specStage.rows.map((s: any) => [s.stage, s.state])
const sliceKeys = () => h.db.specSlice.rows.map((s: any) => s.key)
/** Approves stages, bound to the blobs now on main. */
const approve = (...rows: any[]) => {
  const files = Object.entries(repos['acme/app']).map(([path, body]) => ({ path, sha: `blob:${String(body)}` }))
  for (const row of rows) Object.assign(row, { state: 'approved', approvedShas: boundShas(files, '001-first', row.stage), approvedAt: new Date(500) })
}
const logged = () => JSON.stringify([...vi.mocked(console.error).mock.calls, ...vi.mocked(console.warn).mock.calls])

// The advisory lock: $executeRaw waits for the transaction holding it, which frees it when it ends.
let lock: Promise<void>
const transaction = async (fn: (tx: any) => Promise<unknown>) => {
  let free = () => {}
  const undo: (() => void)[] = []
  // What is written through tx is undone if the transaction throws; a write through prisma stays.
  const inTx = (t: any) => {
    const tracked = (write: (args: any) => Promise<unknown>) => (args: any) => {
      const before = t.rows.map((r: any) => [r, { ...r }])
      undo.push(() => t.rows.splice(0, Infinity, ...before.map(([r, old]: any) => { for (const k in r) delete r[k]; return Object.assign(r, old) })))
      return write(args)
    }
    return { ...t, create: tracked(t.create), update: tracked(t.update), updateMany: tracked(t.updateMany) }
  }
  const tx = { ...h.db, agentTokenUsage: inTx(h.db.agentTokenUsage), specStage: inTx(h.db.specStage), specSlice: inTx(h.db.specSlice),
    agent: { findUnique: async (a: any) => { h.sql.push('tx.agent'); return h.db.agent.findUnique(a) } },
    $executeRaw: async (sql: TemplateStringsArray) => { h.sql.push(sql.join('?')); const held = lock; lock = new Promise(done => { free = done }); await held } }
  try { return await fn(tx) } catch (e) { undo.reverse().forEach(u => u()); throw e } finally { free() }
}
/** A dispatcher request, and the overview that lists it. */
const request = (ref: string, over: object = {}) => ({
  ref, repo: 'acme/app', branch: ref, created: '2026-01-01T00:00:00Z', task_id: `t-${ref}`, state: 'running', pr_url: null, gate: null,
  usage: { cost_usd: 1, input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, attempts: 1 }, ...over,
})
const listing = (...requests: object[]) => h.list.mockResolvedValue({ ok: true, overview: { requests } })
const used = () => h.db.agentTokenUsage.rows.map((u: any) => [u.agentId, u.inputTokens, u.outputTokens, u.modelId])
/** A first sync, then S1 and S2 as sent under refs sk-1 and sk-2. */
const sent = async () => {
  await run()
  const [s1, s2] = h.db.specSlice.rows
  Object.assign(s1, { dispatcherRef: 'sk-1', state: 'requested' })
  Object.assign(s2, { dispatcherRef: 'sk-2', state: 'requested' })
  return [s1, s2]
}

beforeEach(() => {
  lock = Promise.resolve()
  h.list.mockReset()
  listing()
  Object.assign(h.db, { $transaction: transaction, agent: table('agent'), agentTokenUsage: table('agentTokenUsage') })
  h.db.agent.rows.push({ id: 'alpha-id', name: 'Alpha' })
  Object.assign(h.db, { spec: table('spec', { status: 'requested', source: 'unknown' }), specStage: table('specStage', { dispatcherRef: null, pendingAction: 'none' }), specSlice: table('specSlice', { state: 'waiting', dispatcherRef: null }), factoryRepo: table('factoryRepo'), sourceHealth: table('sourceHealth') })
  h.writes.length = 0
  h.sql.length = 0
  h.minutes = 2
  vi.stubEnv('DISPATCHER_REQUESTS_URL', 'https://dispatcher.example.com')
  vi.stubEnv('DISPATCHER_REQUESTS_TOKEN', 'dispatcher-token')
  vi.stubEnv('DISPATCHER_REQUESTS_REPO', 'acme/app')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  repos = { 'acme/app': {
    '.specify/factory.json': JSON.stringify({ specKit: { version: '1.4.5' }, constitutionSha: 'a'.repeat(40) }),
    'specs/001-first/spec.md': '# Feature Specification: First thing\n', 'specs/001-first/tasks.md': TASKS,
  } }
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('spec-sync', () => {
  it('upserts specs, stages and slices, creates a disabled FactoryRepo row, and re-syncs without writing', async () => {
    expect(await run()).toBe('ok')
    expect(specs()).toMatchObject([{ repo: 'acme/app', featureDir: '001-first', title: 'First thing', status: 'draft', lastSyncedSha: 'c1', ref: expect.stringMatching(/^sk-[0-9a-f]{10}$/) }])
    expect(h.db.specStage.rows.map((s: any) => [s.stage, s.state])).toEqual([['spec', 'ready'], ['tasks', 'ready']])
    expect(h.db.specSlice.rows).toMatchObject([{ key: 'S1', paths: ['a.ts'], tasksDone: 1 }, { key: 'S2', dependsOn: ['S1'], tasksDone: 0 }])
    expect(h.db.factoryRepo.rows).toMatchObject([{ slug: 'acme/app', enabled: false, specKitVersion: '1.4.5' }])
    expect(h.db.sourceHealth.rows).toMatchObject([{ source: 'factory', lastSeenAt: new Date(1000) }])
    h.writes.length = 0
    await run()
    expect(h.writes).toEqual(['sourceHealth'])
    expect(console.error).not.toHaveBeenCalled() // the reader offers only reads: nothing else was called
  })

  it('marks unparsable and zero-slice tasks invalid, and keeps an enabled repo enabled', async () => {
    repos['acme/app']['specs/002-none/tasks.md'] = '# Tasks\n'
    repos['acme/app']['specs/003-big/spec.md'] = 'x'.repeat(300_000)
    const valid = JSON.stringify({ specKit: { version: '2.0.0' } })
    repos['acme/app']['.specify/factory.json'] = 'not json'
    await h.db.factoryRepo.create({ data: { slug: 'acme/app', enabled: true } })
    expect(await run()).toBe('ok')
    expect(h.db.specStage.rows.map((s: any) => s.state)).toEqual(['ready', 'ready', 'invalid', 'invalid'])
    expect(specs().map((s: any) => [s.title, s.status])).toEqual([['First thing', 'draft'], ['002-none', 'requested'], ['003-big', 'draft']])
    expect(h.db.factoryRepo.rows[0].specKitVersion).toBeUndefined()
    repos['acme/app']['.specify/factory.json'] = valid
    await run()
    expect(h.db.factoryRepo.rows).toMatchObject([{ enabled: true, specKitVersion: '2.0.0' }])
  })

  it.each(['too-large', 'invalid-input'] as const)('marks a file the reader refuses (%s) invalid, without failing', async code => {
    repos['acme/app']['specs/001-first/spec.md'] = new GitReadError('refused', code)
    expect(await run()).toBe('ok')
    expect(stages()).toEqual([['spec', 'invalid'], ['tasks', 'ready']])
  })

  it('marks an oversized spec.md invalid', async () => {
    repos['acme/app']['specs/001-first/spec.md'] = 'x'.repeat(300_000)
    expect(await run()).toBe('ok')
    expect(stages()).toEqual([['spec', 'invalid'], ['tasks', 'ready']])
  })

  it('makes an approval stale when a bound blob changes, not on other changes', async () => {
    await run()
    approve(...h.db.specStage.rows)
    repos['acme/app']['specs/001-first/notes.md'] = 'other'
    await run()
    expect(stages()).toEqual([['spec', 'approved'], ['tasks', 'approved']])
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    await run()
    expect(stages()).toEqual([['spec', 'stale'], ['tasks', 'approved']])
    expect(specs()[0].status).toBe('draft')
    await run()
    expect(stages()).toEqual([['spec', 'stale'], ['tasks', 'approved']])
    repos['acme/app']['specs/001-first/spec.md'] = '# Feature Specification: First thing\n'
    await run()
    expect(stages()).toEqual([['spec', 'stale'], ['tasks', 'approved']])
  })

  it('drops the UI approval when spec.md changes, not when plan.md does', async () => {
    repos['acme/app']['specs/001-first/plan.md'] = '# Plan\n'
    await run()
    approve(...h.db.specStage.rows)
    const [spec, plan] = h.db.specStage.rows
    const ui = { uiApprovedByUserId: 'user-1', uiApprovedAt: new Date(500) }
    Object.assign(spec, ui)
    Object.assign(plan, ui)
    repos['acme/app']['specs/001-first/plan.md'] = '# New plan\n'
    await run()
    expect(plan).toMatchObject({ state: 'stale', ...ui })
    expect(spec).toMatchObject({ state: 'approved', ...ui })
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    await run()
    expect(spec).toMatchObject({ state: 'stale', uiApprovedByUserId: null, uiApprovedAt: null })
  })

  it('leaves an approval given after the sync began to the next sync', async () => {
    await run()
    const [spec] = h.db.specStage.rows
    await runSpecSync(new Date(1000), async slug => {
      const at = reader(repos[slug])
      const listFiles = async (ref: string, path: string) => {
        const listed = await at.listFiles(ref, path)
        repos[slug]['specs/001-first/spec.md'] = '# Newer\n' // main moves on, and the owner approves it
        approve(spec)
        spec.approvedAt = new Date()
        return listed
      }
      return { ...at, listFiles }
    })
    expect(spec.state).toBe('approved')
  })

  it('drops the UI approval when a spec sent again lands', async () => {
    await run()
    const [spec] = h.db.specStage.rows
    Object.assign(spec, { state: 'requested', gateState: 'merged', pendingAction: 'none', uiApprovedByUserId: 'user-1', uiApprovedAt: new Date(500) })
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    await run()
    expect(spec).toMatchObject({ state: 'ready', uiApprovedByUserId: null, uiApprovedAt: null })
  })

  it('leaves an approval given during the fetch to the next sync', async () => {
    await run()
    const [spec] = h.db.specStage.rows
    await runSpecSync(new Date(1000), async slug => {
      const fetched = reader({ ...repos[slug] })
      repos[slug]['specs/001-first/spec.md'] = '# Newer\n'
      approve(spec)
      spec.approvedAt = new Date()
      await new Promise(r => setTimeout(r, 5))
      return fetched
    })
    expect(spec.state).toBe('approved')
  })

  it('leaves a stage re-approved between the read and the stale write alone', async () => {
    await run()
    approve(h.db.specStage.rows[0])
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    const read = h.db.specStage.findUnique
    h.db.specStage.findUnique = async (args: any) => {
      const row = await read(args)
      const before = row && { ...row }
      if (row?.stage === 'spec') { approve(row); row.approvedAt = new Date(600) }
      return before
    }
    await run()
    expect(stages()).toEqual([['spec', 'approved'], ['tasks', 'ready']])
  })

  it('leaves a stage sent back between the read and the stale write alone', async () => {
    await run()
    approve(h.db.specStage.rows[0])
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    const read = h.db.specStage.findUnique
    h.db.specStage.findUnique = async (args: any) => {
      const row = await read(args)
      const before = row && { ...row }
      if (row?.stage === 'spec') row.state = 'requested' // approvedAt stays
      return before
    }
    await run()
    expect(stages()).toEqual([['spec', 'requested'], ['tasks', 'ready']])
  })

  it('still finds a stale approval when only another spec has a sent slice', async () => {
    repos['acme/app']['specs/002-next/tasks.md'] = TASKS
    await run()
    approve(h.db.specStage.rows[0])
    const first = specs()[0].id
    h.db.specSlice.rows.find((s: any) => s.specId !== first).dispatcherRef = 'sk-other'
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    await run()
    expect(h.db.specStage.rows[0]).toMatchObject({ specId: first, stage: 'spec', state: 'stale' })
  })

  it('leaves tasks approved when a sent slice ticks tasks.md', async () => {
    await run()
    approve(...h.db.specStage.rows)
    h.db.specSlice.rows[0].dispatcherRef = 'sk-1'
    repos['acme/app']['specs/001-first/tasks.md'] = TASKS.replace('[ ]', '[x]')
    await run()
    expect(stages()).toEqual([['spec', 'approved'], ['tasks', 'approved']])
  })

  it('leaves a stage approved mid-sync alone', async () => {
    await run()
    approve(h.db.specStage.rows[0])
    const read = h.db.specStage.findUnique // approved between the read and the write
    h.db.specStage.findUnique = async (args: any) => { const row = await read(args); return row && { ...row, state: 'ready' } }
    repos['acme/app']['specs/001-first/spec.md'] = 'x'.repeat(300_000)
    await run()
    expect(stages()).toEqual([['spec', 'approved'], ['tasks', 'ready']])
  })

  it('drops removed slices nobody started, and keeps the rest', async () => {
    repos['acme/app']['specs/001-first/tasks.md'] = ['S1', 'S2', 'S3', 'S4'].map((k, i) => `## Slice ${k}: T  depends: none  est: +1 lines\nFiles: a.ts\n- [ ] T00${i + 1} do it\n`).join('')
    await run()
    const [, s2, s3, s4] = h.db.specSlice.rows
    s2.state = 'ready'
    s3.state = 'requested'
    s4.dispatcherRef = 'ref-4'
    repos['acme/app']['specs/001-first/tasks.md'] = TASKS.split('## Slice S2')[0]
    await run()
    expect(sliceKeys()).toEqual(['S1', 'S3', 'S4'])
  })

  it.each([
    ['spec.md', [['plan', 'ready'], ['tasks', 'ready']], ['S1', 'S2'], 'requested'],
    ['plan.md', [['spec', 'ready'], ['tasks', 'ready']], ['S1', 'S2'], 'draft'],
    ['tasks.md', [['spec', 'ready'], ['plan', 'ready']], [], 'draft'],
  ])('treats a deleted %s as absent', async (file, left, slices, status) => {
    repos['acme/app']['specs/001-first/plan.md'] = '# Plan\n'
    await run()
    delete repos['acme/app'][`specs/001-first/${file}`]
    await run()
    expect(stages()).toEqual(left)
    expect(sliceKeys()).toEqual(slices)
    expect(specs()[0].status).toBe(status)
  })

  it('does not call an approved spec clarified once spec.md is gone', async () => {
    await run()
    approve(h.db.specStage.rows[0])
    await run()
    expect(specs()[0].status).toBe('clarified')
    delete repos['acme/app']['specs/001-first/spec.md']
    delete repos['acme/app']['specs/001-first/tasks.md']
    repos['acme/app']['specs/001-first/notes.md'] = 'kept\n'
    await run()
    expect(specs()[0]).toMatchObject({ status: 'draft', specSha: null })
    expect(stages()).toEqual([['spec', 'approved']])
    expect(sliceKeys()).toEqual([])
  })

  it('deletes the spec of a removed dir, and replaces a renamed one', async () => {
    await run()
    repos['acme/app'] = { 'specs/002-renamed/spec.md': '# Renamed\n' }
    await run()
    expect(specs().map((s: any) => [s.featureDir, s.status])).toEqual([['002-renamed', 'draft']])
    repos['acme/app'] = {}
    expect(await run()).toBe('ok')
    expect(specs()).toEqual([])
  })

  it.each([
    ['an approved stage', () => { h.db.specStage.rows[0].state = 'approved' }, 'blocked'],
    ['a requested stage', () => { h.db.specStage.rows[0].dispatcherRef = 'ref-1' }, 'blocked'],
    ['a started slice', () => { h.db.specSlice.rows[0].state = 'running' }, 'blocked'],
    ['a chat request', () => { specs()[0].source = 'chat' }, 'blocked'],
    ['a pause', () => { specs()[0].status = 'paused' }, 'paused'],
  ])('keeps the spec of a removed dir that has %s', async (_what, act, status) => {
    await run()
    act()
    repos['acme/app'] = {}
    await run()
    expect(specs().map((s: any) => [s.featureDir, s.status])).toEqual([['001-first', status]])
  })

  it('follows a changed title, but not on a requested spec', async () => {
    delete repos['acme/app']['specs/001-first/spec.md']
    await run()
    expect(specs()[0].title).toBe('001-first')
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed\n'
    await run()
    expect(specs()[0].title).toBe('Changed')
    specs()[0].source = 'chat'
    repos['acme/app']['specs/001-first/spec.md'] = '# Changed again\n'
    await run()
    expect(specs()[0].title).toBe('Changed')
  })

  it('takes no spec from a plain file under specs/', async () => {
    repos['acme/app']['specs/004-notes'] = 'notes'
    await run()
    expect(specs().map((s: any) => s.featureDir)).toEqual(['001-first'])
  })

  it('creates each row once when two runs overlap', async () => {
    expect(await Promise.all([run(), run()])).toEqual(['ok', 'ok'])
    expect([specs(), h.db.specStage.rows, h.db.specSlice.rows, h.db.factoryRepo.rows].map(r => r.length)).toEqual([1, 2, 2, 1])
  })

  it('lets two overlapping syncs both remove a spec whose dir left main', async () => {
    await run()
    repos['acme/app'] = {}
    expect(await Promise.all([run(), run()])).toEqual(['ok', 'ok'])
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    ['is still on main', () => {}],
    ['left main', () => { repos['acme/app'] = {} }],
  ])('keeps a pause made while a sync runs, when the dir %s', async (_what, change) => {
    await run()
    approve(h.db.specStage.rows[0]) // the sync has a new status to write
    change()
    const read = h.db.spec.findMany // paused between the read and the write
    h.db.spec.findMany = async (args: any) => { const rows = await read(args); if (rows.length) specs()[0].status = 'paused'; return rows }
    await run()
    expect(specs()[0].status).toBe('paused')
  })

  it.each(['plan.md', 'tasks.md'])('does not call an approved spec tasked once %s is gone', async file => {
    repos['acme/app']['specs/001-first/plan.md'] = '# Plan\n'
    await run()
    approve(...h.db.specStage.rows)
    await run()
    expect(specs()[0].status).toBe('tasked')
    delete repos['acme/app'][`specs/001-first/${file}`]
    await run()
    expect(specs()[0].status).toBe('planned')
  })

  it('carries on past a failing feature and scrubs the token from its log line', async () => {
    repos['acme/app']['specs/001-first/spec.md'] = new GitReadError('git show failed: https://org-token@git.example.com')
    repos['acme/app']['specs/002-next/spec.md'] = '# Next\n'
    expect(await run()).toBe('failed')
    expect(specs().map((s: any) => s.featureDir)).toEqual(['002-next'])
    expect(logged()).toContain('specs/001-first: git show failed: https://***@git.example.com')
    expect(logged()).not.toContain('org-token')
  })

  it('does not log a configured value that is not a repo name', async () => {
    vi.stubEnv('DISPATCHER_REQUESTS_REPO', 'https://bot:not-a-real-password@git.example.com/acme/app')
    expect(await run()).toBe('failed')
    expect(logged()).toContain('configured repo or FactoryRepo row: invalid repo name')
    expect(logged()).not.toContain('not-a-real-password')
  })

  it('reports failed health, with a fixed message, when the git provider config cannot be read', async () => {
    vi.mocked(getGitProviderConfig).mockRejectedValueOnce(new Error('unable to authenticate data'))
    expect(await run()).toBe('failed')
    expect(h.db.sourceHealth.rows).toMatchObject([{ source: 'factory', lastSeenAt: new Date(1000) }])
    expect(logged()).toContain('git provider config could not be read (wrong encryption key?)')
    expect(logged()).not.toContain('authenticate')
  })

  it('keeps lastSeenAt of the last success through a later failure', async () => {
    await run()
    repos = {}
    expect(await runSpecSync(new Date(9000), open)).toBe('failed')
    expect(h.db.sourceHealth.rows).toMatchObject([{ lastSeenAt: new Date(1000) }])
  })

  it('blocks the later duplicate NNN, keeps a pause, and drops a removed waiting slice', async () => {
    await run()
    specs()[0].status = 'paused'
    repos['acme/app']['specs/001-first/tasks.md'] = TASKS.split('## Slice S2')[0]
    repos['acme/app']['specs/001-again/spec.md'] = '# Feature Specification: Again\n'
    await run()
    expect(specs().map((s: any) => [s.featureDir, s.status])).toEqual([['001-first', 'paused'], ['001-again', 'blocked']])
    expect(h.db.specSlice.rows.map((s: any) => s.key)).toEqual(['S1'])
  })

  it('carries on past a failing repo, does not advance health, and logs no token', async () => {
    for (const slug of ['acme/broken', 'acme/other']) await h.db.factoryRepo.create({ data: { slug } })
    repos = { 'acme/other': repos['acme/app'] }
    expect(await run()).toBe('failed')
    expect(specs()).toMatchObject([{ repo: 'acme/other' }])
    expect(h.db.sourceHealth.rows[0].lastSeenAt).toEqual(new Date(1000))
    await runSpecSync(new Date(9000), open)
    expect(h.db.sourceHealth.rows[0].lastSeenAt).toEqual(new Date(1000))
    expect(logged()).toContain('no access to acme/app with ***')
    expect(logged()).not.toMatch(/org-token|dispatcher-token|private-key/)
  })

  it('is off, with no health row, without the dispatcher client', async () => {
    await run()
    vi.stubEnv('DISPATCHER_REQUESTS_TOKEN', '')
    expect(await run()).toBe('off')
    expect(h.db.sourceHealth.rows).toEqual([])
  })

  it('is off without the git provider', async () => {
    vi.mocked(getGitProviderConfig).mockResolvedValueOnce(null)
    expect(await run()).toBe('off')
    expect(specs()).toEqual([])
  })

  it('runs every factory.sync.minutes', async () => {
    const job = vi.fn(async () => {})
    for (const minute of [0, 1, 2, 3, 4]) await specSyncTick(1e9 + minute * 60_000, job)
    expect(job).toHaveBeenCalledTimes(3)
  })

  it('runs at once when the interval changes', async () => {
    const job = vi.fn(async () => {})
    await specSyncTick(2e9, job)
    h.minutes = 30
    await specSyncTick(2e9 + 60_000, job)
    await specSyncTick(2e9 + 120_000, job)
    expect(job).toHaveBeenCalledTimes(2)
  })

  it('never runs two at once', async () => {
    let finish = () => {}
    const job = vi.fn(() => new Promise<void>(done => { finish = done }))
    const first = specSyncTick(3e9, job)
    await vi.waitFor(() => expect(job).toHaveBeenCalled())
    await specSyncTick(4e9, job) // long past the interval
    expect(job).toHaveBeenCalledTimes(1)
    finish()
    await first
  })
})

describe('spec-sync dispatcher copy', () => {
  it('copies state, PR, gate and usage per ref, ignoring unknown refs and other repos, once however often it runs', async () => {
    const [s1, s2] = await sent()
    listing(
      request('sk-1', { state: 'done', gate: { state: 'merged', round: 2 }, pr_url: 'https://git.example.com/pr/1' }),
      request('sk-2', { state: 'paused', pr_url: 'javascript:alert(1)' }),
      request('sk-unknown'), request('sk-1', { repo: 'acme/elsewhere', task_id: 't-other' }),
      request('sk-2', { task_id: '__proto__' }),
      request('sk-1', { task_id: 't-odd', repo: { toString: 1, valueOf: 1 }, created: { toString: 1, valueOf: 1 } }),
    )
    for (let i = 0; i < 3; i++) expect(await run()).toBe('ok')
    expect(s1).toMatchObject({ state: 'merged', gateState: 'merged', gateRound: 2, taskId: 't-sk-1', branch: 'sk-1', prUrl: 'https://git.example.com/pr/1' })
    expect(s2).toMatchObject({ state: 'requested', gateState: 'paused', usage: { 't-sk-2': { input_tokens: 100, cost_usd: 1 } } })
    expect(s2.prUrl).toBeFalsy()
    expect(used()).toEqual([['alpha-id', 230, 100, 'dispatcher']])
    expect(specs()[0].status).toBe('in progress')
    expect(h.sql[0]).toContain('pg_advisory_xact_lock')
    h.writes.length = 0
    await run()
    expect(h.writes).toEqual(['sourceHealth'])
  })

  it('re-syncs a sent stage without writing', async () => {
    await run()
    Object.assign(h.db.specStage.rows[0], { state: 'requested', dispatcherRef: 'sk-spec' })
    listing(request('sk-spec'))
    await run()
    h.writes.length = 0
    await run()
    expect(h.writes).toEqual(['sourceHealth'])
  })

  it('counts growth once, also across overlapping syncs and an older read', async () => {
    await sent()
    listing(request('sk-1'))
    await Promise.all([run(), run()])
    listing(request('sk-1', { usage: { input_tokens: 130, output_tokens: 60 } }))
    await Promise.all([run(), run()])
    listing(request('sk-1')) // an older read commits late
    await run()
    listing(request('sk-1', { usage: { input_tokens: 130, output_tokens: 60 } }))
    await run()
    expect(used()).toEqual([['alpha-id', 115, 50, 'dispatcher'], ['alpha-id', 30, 10, 'dispatcher']])
  })

  it('counts a task once when two rows carry its ref', async () => {
    const [, s2] = await sent()
    s2.dispatcherRef = 'sk-1'
    listing(request('sk-1'))
    await run()
    await run()
    expect(used()).toEqual([['alpha-id', 115, 50, 'dispatcher']])
    expect(h.sql).toContain('tx.agent')
  })

  it('keeps the baseline until Alpha exists', async () => {
    const [s1] = await sent()
    listing(request('sk-1'))
    const alpha = h.db.agent.rows.pop()
    await run()
    expect(s1).toMatchObject({ state: 'running' })
    expect(s1.usage).toBeUndefined()
    h.db.agent.rows.push(alpha)
    await run()
    expect(used()).toEqual([['alpha-id', 115, 50, 'dispatcher']])
  })

  it('moves a requested stage to running, and blocks the spec when its request is stuck', async () => {
    await run()
    Object.assign(h.db.specStage.rows[0], { state: 'requested', dispatcherRef: 'sk-spec' })
    listing(request('sk-spec'))
    await run()
    expect(h.db.specStage.rows[0]).toMatchObject({ state: 'running', taskId: 't-sk-spec' })
    expect(specs()[0].status).toBe('requested')
    listing(request('sk-spec', { state: 'stuck' }))
    await run()
    expect(specs()[0].status).toBe('blocked')
  })

  it.each(['closed', 'stuck', 'superseded'])('blocks a %s slice and leaves it blocked', async state => {
    const [s1] = await sent()
    listing(request('sk-1', { state }))
    await run()
    listing(request('sk-1'))
    await run()
    expect(s1.state).toBe('blocked')
    expect(specs()[0].status).toBe('blocked')
  })

  it.each([
    ['refuses', { ok: false, reason: 'disabled', status: 404 }],
    ['cannot be reached', { ok: false, reason: 'error' }],
  ])('still syncs specs, and advances health, when the dispatcher %s', async (_what, reply) => {
    await sent()
    h.list.mockResolvedValue(reply)
    repos['acme/app']['specs/002-next/spec.md'] = '# Next\n'
    expect(await runSpecSync(new Date(9000), open)).toBe('ok')
    expect(specs()).toHaveLength(2)
    expect(h.db.sourceHealth.rows[0].lastSeenAt).toEqual(new Date(9000))
  })

  it('still syncs specs, without advancing health, when the copy itself throws', async () => {
    await sent()
    h.db.$transaction = async () => { throw new Error('row with a private-key') }
    repos['acme/app']['specs/002-next/spec.md'] = '# Next\n'
    expect(await runSpecSync(new Date(9000), open)).toBe('failed')
    expect(specs()).toHaveLength(2)
    expect(h.db.sourceHealth.rows[0].lastSeenAt).toEqual(new Date(1000))
    expect(logged()).toContain('dispatcher copy: Error')
    expect(logged()).not.toContain('private-key')
  })

  it('records usage exactly once when a baseline write fails', async () => {
    await sent()
    listing(request('sk-1'), request('sk-2'))
    const update = h.db.specSlice.update
    h.db.specSlice.update = vi.fn(update).mockImplementationOnce(update).mockRejectedValueOnce(new Error('db gone'))
    expect(await run()).toBe('failed')
    expect(used()).toEqual([])
    await run()
    await run()
    expect(used()).toEqual([['alpha-id', 230, 100, 'dispatcher']])
  })

  const PR = 'https://git.example.com/pr/1'
  const newer = { task_id: 't-new', created: '2026-02-01T00:00:00Z' }

  it('leaves a slice alone while its request is paused', async () => {
    const [s1, s2] = await sent()
    s2.state = 'running'
    listing(request('sk-1', { state: 'paused', pr_url: PR }), request('sk-2', { state: 'paused', pr_url: PR }))
    await run()
    expect([s1.state, s2.state]).toEqual(['requested', 'running'])
  })

  it.each(['requested', 'queued'])('moves a running slice back to requested when its request is %s', async state => {
    const [s1] = await sent()
    s1.state = 'running'
    listing(request('sk-1', { state }))
    await run()
    expect(s1.state).toBe('requested')
  })

  it('puts a slice with a gate, or a finished build with a PR, in review', async () => {
    const [s1, s2] = await sent()
    listing(request('sk-1', { gate: { state: 'approved', round: 1 } }), request('sk-2', { state: 'done', pr_url: PR }))
    await run()
    expect([s1.state, s2.state]).toEqual(['in_review', 'in_review'])
  })

  it.each(['running', 'queued', 'requested'])('reads a gate state of %s as review, not as the build', async state => {
    const [s1] = await sent()
    listing(request('sk-1', { state: 'done', gate: { state, round: 1 } }))
    await run()
    expect(s1.state).toBe('in_review')
  })

  it.each(['running', 'stuck'])('never moves a merged or skipped slice on %s', async state => {
    const [s1, s2] = await sent()
    s1.state = 'merged'
    s2.state = 'skipped'
    listing(request('sk-1', { state }), request('sk-2', { state }))
    await run()
    expect([s1.state, s2.state]).toEqual(['merged', 'skipped'])
  })

  it.each([false, true])('follows the newest request of a ref (listed first: %s)', async first => {
    const [s1] = await sent()
    const requests = [request('sk-1', { task_id: 't-old', state: 'closed' }), request('sk-1', newer)]
    listing(...(first ? requests.reverse() : requests))
    await run()
    expect(s1).toMatchObject({ state: 'running', taskId: 't-new' })
  })

  it('keeps the PR and branch of the same task only', async () => {
    const [s1] = await sent()
    listing(request('sk-1', { pr_url: PR }))
    await run()
    listing(request('sk-1', { branch: null }))
    await run()
    expect(s1).toMatchObject({ prUrl: PR, branch: 'sk-1' })
    s1.dispatcherRef = 'sk-again'
    listing(request('sk-again', { branch: null }))
    await run()
    expect(s1).toMatchObject({ taskId: 't-sk-again', prUrl: null, branch: null })
  })

  it('logs an ended or unmapped request once', async () => {
    await sent()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    listing(request('sk-1', { state: 'closed' }), request('sk-2', { state: 'failed' }))
    await run()
    await run()
    expect(info.mock.calls).toEqual([['[spec-sync] slice specSlice0: request t-sk-1 ended closed; not re-requested']])
    expect(vi.mocked(console.warn).mock.calls).toEqual([['[spec-sync] slice specSlice1: request t-sk-2 has unmapped state failed']])
  })

  it.each([
    ['has a pending action', { pendingAction: 'resend' }, {}],
    ['ended', {}, { gate: { state: 'closed', round: 1 } }],
    ['merged', {}, { gate: { state: 'merged', round: 1 } }],
  ])('does not move a requested stage to running when it %s', async (_what, stage, reply) => {
    await run()
    await h.db.specStage.create({ data: { specId: specs()[0].id, stage: 'plan', state: 'requested', dispatcherRef: 'sk-plan', ...stage } })
    listing(request('sk-plan', reply))
    await run()
    expect(h.db.specStage.rows.find((s: any) => s.stage === 'plan')).toMatchObject({ state: 'requested', taskId: 't-sk-plan' })
  })

  it('marks a stage ready once its request merged and its file is on main', async () => {
    await run()
    const [spec, tasks] = h.db.specStage.rows
    Object.assign(spec, { state: 'requested', dispatcherRef: 'sk-spec' })
    Object.assign(tasks, { state: 'running', gateState: 'merged', pendingAction: 'request_changes' })
    listing(request('sk-spec'))
    await run()
    expect(spec.state).toBe('running')
    listing(request('sk-spec', { gate: { state: 'merged', round: 1 } }))
    await run()
    expect([spec.state, tasks.state]).toEqual(['ready', 'running'])
  })

  it('does not give a new task the old one\'s gate state', async () => {
    await run()
    const [spec] = h.db.specStage.rows
    Object.assign(spec, { state: 'requested', dispatcherRef: 'sk-spec', taskId: 't-old', gateState: 'merged' })
    listing(request('sk-spec', { state: '' }))
    await run()
    expect(spec).toMatchObject({ state: 'requested', taskId: 't-sk-spec', gateState: null })
  })

  it('blocks a spec without a feature dir while its stage request is stuck', async () => {
    await h.db.spec.create({ data: { id: 'new', repo: 'acme/app', featureDir: null, title: 'New' } })
    await h.db.specStage.create({ data: { specId: 'new', stage: 'spec', state: 'requested', dispatcherRef: 'sk-new' } })
    const status = () => specs().find((s: any) => s.id === 'new').status
    const stage = h.db.specStage.rows[0]
    listing(request('sk-new', { state: 'stuck' }))
    await run()
    expect(status()).toBe('blocked')
    stage.pendingAction = 'resend'
    await run()
    expect(status()).toBe('requested')
    stage.pendingAction = 'none'
    await run()
    expect(status()).toBe('blocked')
    listing(request('sk-new', { state: 'stuck' }), request('sk-new', newer))
    await run()
    expect(status()).toBe('requested')
  })

  it('does not ask the dispatcher while nothing was sent', async () => {
    await run()
    await run()
    expect(h.list).not.toHaveBeenCalled()
  })
})
