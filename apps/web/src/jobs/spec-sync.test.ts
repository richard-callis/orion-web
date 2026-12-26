import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ db: {} as Record<string, any>, writes: [] as string[] }))
vi.mock('@/lib/db', () => ({ prisma: h.db }))
vi.mock('@/lib/git-provider', () => ({ getGitProviderConfig: vi.fn(async () => ({ token: 'org-token' })) }))
vi.mock('@/lib/specs/deploy-key', () => ({ SpecKeyError: class extends Error {}, fetchSpecRepo: vi.fn() }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: vi.fn(async (k: string) => (k === 'factory.sync.minutes' ? 2 : false)) })) // factory.enabled off

import { runSpecSync, specSyncTick } from './spec-sync'
import { SpecKeyError } from '@/lib/specs/deploy-key'

const matches = (row: any, where: any): boolean => Object.entries<any>(where).every(([k, v]) =>
  k.includes('_') ? matches(row, v) : v?.in ? v.in.includes(row[k]) : v?.notIn ? !v.notIn.includes(row[k]) : row[k] === v)

function table(name: string, defaults: object = {}) {
  const rows: any[] = []
  const find = async ({ where = {} }: any = {}) => rows.find(r => matches(r, where)) ?? null
  const create = async ({ data }: any) => { h.writes.push(name); const row = { id: `${name}${rows.length}`, ...defaults, ...data }; rows.push(row); return { ...row } }
  const update = async ({ where, data }: any) => { h.writes.push(name); return Object.assign(await find({ where }), data) }
  return {
    rows, create, update, findUnique: find, findFirst: find,
    findMany: async ({ where = {}, include }: any = {}) => rows.filter(r => matches(r, where)).map(r => include
      ? { ...r, stages: h.db.specStage.rows.filter((s: any) => s.specId === r.id), slices: h.db.specSlice.rows.filter((s: any) => s.specId === r.id) }
      : { ...r }),
    upsert: async ({ where, update: data, create: fresh }: any) => (await find({ where })) ? update({ where, data }) : create({ data: fresh }),
    deleteMany: async ({ where }: any) => { for (let i = rows.length; i--;) if (matches(rows[i], where)) rows.splice(i, 1) },
  }
}

const TASKS = '## Slice S1: One  depends: none  est: +10 lines\nFiles: a.ts\n- [x] T001 do it\n## Slice S2: Two  depends: S1  est: +10 lines\nFiles: b.ts\n- [ ] T002 do it\n'
const reader = (files: Record<string, string>) => ({
  listFiles: async (_ref: string, path: string) => Object.keys(files).filter(p => p.startsWith(`${path}/`)).map(p => ({ path: p, mode: '100644', sha: 'b', size: 1 })),
  readFile: async (_ref: string, path: string) => (path in files ? { sha: `blob:${files[path].length}`, content: Buffer.from(files[path]) } : null),
  history: async () => [{ sha: 'c1', date: '', changes: [] }],
})

let repos: Record<string, Record<string, string>>
const open = async (slug: string) => {
  if (slug === 'acme/broken') throw new Error('row with a private-key') // not one of ours: may quote a row
  if (!repos[slug]) throw new (SpecKeyError as any)(`no access to ${slug} with org-token`)
  return reader(repos[slug])
}
const run = () => runSpecSync(new Date(1000), open)
const specs = () => h.db.spec.rows

beforeEach(() => {
  Object.assign(h.db, { spec: table('spec', { status: 'requested' }), specStage: table('specStage'), specSlice: table('specSlice', { state: 'waiting', dispatcherRef: null }), factoryRepo: table('factoryRepo'), sourceHealth: table('sourceHealth') })
  h.writes.length = 0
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
    repos['acme/app']['.specify/factory.json'] = 'not json'
    await h.db.factoryRepo.create({ data: { slug: 'acme/app', enabled: true } })
    expect(await run()).toBe('ok')
    expect(h.db.specStage.rows.map((s: any) => s.state)).toEqual(['ready', 'ready', 'invalid', 'invalid'])
    expect(specs().map((s: any) => [s.title, s.status])).toEqual([['First thing', 'draft'], ['002-none', 'requested'], ['003-big', 'draft']])
    expect(h.db.factoryRepo.rows).toMatchObject([{ enabled: true }])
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

  it('carries on past a failing repo, leaves health stale, and logs no token', async () => {
    for (const slug of ['acme/broken', 'acme/other']) await h.db.factoryRepo.create({ data: { slug } })
    repos = { 'acme/other': repos['acme/app'] }
    expect(await run()).toBe('failed')
    expect(specs()).toMatchObject([{ repo: 'acme/other' }])
    expect(h.db.sourceHealth.rows[0].lastSeenAt).toBeUndefined()
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls)
    expect(logged).toContain('no access to acme/app with ***')
    expect(logged).not.toMatch(/org-token|dispatcher-token|private-key/)
  })

  it('is off, with no health row, without the dispatcher client', async () => {
    await run()
    vi.stubEnv('DISPATCHER_REQUESTS_TOKEN', '')
    expect(await run()).toBe('off')
    expect(h.db.sourceHealth.rows).toEqual([])
  })

  it('runs every factory.sync.minutes', async () => {
    const job = vi.fn(async () => {})
    for (const minute of [0, 1, 2, 3, 4]) await specSyncTick(1e9 + minute * 60_000, job)
    expect(job).toHaveBeenCalledTimes(3)
  })
})
