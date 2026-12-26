/**
 * SK-W6b: the spec reader's deploy key, with a fake git provider (HTTP), fake
 * storage and a fake reader; scoped-credentials and encryption are the real ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Prisma } from '@prisma/client'
import { decrypt, encrypt } from '@/lib/encryption'
import type { GitRemote } from './git-reader'
import { fetchSpecRepo } from './deploy-key'

const h = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  config: null as null | Record<string, string>,
  create: vi.fn(),
  fetch: vi.fn<(remote: GitRemote) => Promise<void>>(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    factoryRepoKey: {
      findUnique: async ({ where }: { where: { slug: string } }) => h.rows.get(where.slug) ?? null,
      create: h.create,
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const found = [...h.rows].find(([, row]) => row.id === where.id)
        if (found) h.rows.delete(found[0])
        return { count: found ? 1 : 0 }
      },
    },
  },
}))
vi.mock('@/lib/git-provider', () => ({ getGitProviderConfig: async () => h.config }))
vi.mock('@/lib/git-provider/known-hosts', () => ({ providerKnownHosts: async () => ['[10.0.0.5]:2222 ssh-ed25519 AAAAfake'] }))
vi.mock('./git-reader', async importOriginal => ({
  ...await importOriginal<typeof import('./git-reader')>(),
  gitReader: (_dir: string, remote: GitRemote) => ({ remote, fetch: () => h.fetch(remote) }),
}))

const github = { type: 'github', token: 'ORG-PAT', org: 'acme' }
const bundled = { type: 'gitea-bundled', token: 'ORG-ADMIN-TOKEN', org: 'orion' }
/** The provider: the keys it holds, and every request made to it. */
let keys: Map<number, { key: string; read_only: boolean }>
let requests: { method: string; url: string }[]
let refuse: number | undefined
let logged: string[]
let ids: number

const insert = async ({ data }: { data: Record<string, unknown> }) => {
  if (h.rows.has(data.slug as string)) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
  h.rows.set(data.slug as string, { id: `row-${++ids}`, ...data })
}
const run = (slug = 'acme/app') => fetchSpecRepo('/unused', slug)
const remoteOf = async (slug?: string) => ((await run(slug)) as unknown as { remote: GitRemote }).remote
const methods = () => requests.map(r => r.method).join()
const denied = async () => {
  const { GitReadError } = await import('./git-reader')
  return new GitReadError('git fetch failed: git@github.com: Permission denied (publickey).', 'git-failed', 128)
}

beforeEach(() => {
  vi.stubEnv('ORION_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'))
  vi.stubEnv('MANAGEMENT_IP', '10.0.0.5')
  h.rows.clear()
  h.config = github
  h.create.mockReset().mockImplementation(insert)
  h.fetch.mockReset().mockResolvedValue(undefined)
  keys = new Map(); requests = []; refuse = undefined; logged = []; ids = 0
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.join(' ')) })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ method: init.method!, url })
    if (refuse) return new Response('refused ORG-PAT', { status: refuse })
    if (init.method === 'DELETE') {
      keys.delete(Number(url.split('/').pop()))
      return new Response(null, { status: 204 })
    }
    const id = ++ids
    keys.set(id, JSON.parse(String(init.body)))
    return new Response(JSON.stringify({ id }), { status: 201 })
  }))
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('first use and reuse', () => {
  it('mints one read-only key, stores it encrypted and reuses it', async () => {
    const first = await remoteOf()
    const second = await remoteOf()

    expect(methods()).toBe('POST')
    expect([...keys.values()]).toEqual([expect.objectContaining({ read_only: true })])
    expect(requests[0].url).toBe('https://api.github.com/repos/acme/app/keys')
    expect(second).toEqual(first)
    expect(first.url).toBe('git@github.com:acme/app.git')
    expect(first.ssh!.knownHosts).toMatch(/^github\.com ssh-ed25519 /)
    const secret = h.rows.get('acme/app')!.secret as string
    expect(secret).toMatch(/^enc:v1:/)
    expect(decrypt(secret)).toBe(first.ssh!.privateKey)
    expect(JSON.stringify([...h.rows.values(), [...keys.values()], logged])).not.toContain('PRIVATE KEY')
  })

  it('reaches the bundled Gitea on the compose network, with its host key pinned', async () => {
    h.config = bundled
    const remote = await remoteOf()

    expect(remote.url).toBe('ssh://git@gitea/acme/app.git')
    expect(remote.ssh!.knownHosts).toBe('gitea ssh-ed25519 AAAAfake\n')
    expect(requests).toEqual([{ method: 'POST', url: 'http://gitea:3000/api/v1/repos/acme/app/keys' }])
    expect([...keys.values()][0].read_only).toBe(true)
  })

  it('mints once for concurrent first use', async () => {
    const remotes = await Promise.all([remoteOf(), remoteOf(), remoteOf()])
    expect(methods()).toBe('POST')
    expect(new Set(remotes.map(r => r.ssh!.privateKey)).size).toBe(1)
  })

  it('uses the other process\'s key and removes its own when that one stored first', async () => {
    h.create.mockImplementationOnce(async ({ data }) => {
      await insert({ data: { ...data, secret: encrypt('their-key') } })
      await insert({ data })
    })
    expect((await remoteOf()).ssh!.privateKey).toBe('their-key')
    expect(methods()).toBe('POST,DELETE')
  })
})

describe('partial failure and recovery', () => {
  it('removes the registered key when storing fails, and succeeds next time', async () => {
    h.create.mockImplementationOnce(async ({ data }) => { throw new Error(`db down ${JSON.stringify(data)}`) })
    await expect(run()).rejects.toThrow(/^Could not store the deploy key for acme\/app$/)
    expect(keys.size).toBe(0)

    await run()
    expect(keys.size).toBe(1)
    expect(h.rows.size).toBe(1)
  })

  it('stores nothing and hides the token when the provider refuses', async () => {
    refuse = 403
    await expect(run()).rejects.toThrow(/Could not add a deploy key to acme\/app.*needs admin/)
    refuse = 500
    const err = await run().catch((e: Error) => e) as Error
    expect(err.message).toContain('500')
    expect(err.message).not.toContain('ORG-PAT')
    expect(h.rows.size).toBe(0)
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('replaces a key the server no longer accepts, once', async () => {
    const old = (await remoteOf()).ssh!.privateKey
    keys.clear()
    h.fetch.mockRejectedValueOnce(await denied())

    expect((await remoteOf()).ssh!.privateKey).not.toBe(old)
    expect(keys.size).toBe(1)

    h.fetch.mockRejectedValue(await denied())
    await expect(run()).rejects.toThrow(/Permission denied/)
    expect(methods()).toBe('POST,DELETE,POST,DELETE,POST')
    expect(keys.size).toBe(1)
  })

  it('keeps the key when a fetch fails for any other reason', async () => {
    await run()
    h.fetch.mockRejectedValueOnce(new Error('git fetch failed: timed out'))
    await expect(run()).rejects.toThrow('timed out')
    expect(methods()).toBe('POST')
    expect(h.rows.size).toBe(1)
  })

  it('replaces a key it cannot decrypt', async () => {
    await run()
    h.rows.get('acme/app')!.secret = 'plaintext'
    await run()
    expect(methods()).toBe('POST,DELETE,POST')
  })

  it('does not send the new provider token to the previous provider', async () => {
    await run()
    h.config = bundled
    await run()
    expect(methods()).toBe('POST,POST')
    expect(logged.join()).toContain('remove the old github deploy key')
  })
})

describe('refusals', () => {
  it.each(['app', '../app', 'acme/..', 'acme/app/keys', 'acme/app?x=1', '-o/app'])('refuses the repo name %s before any call', async slug => {
    await expect(run(slug)).rejects.toThrow('invalid repo name')
    expect(requests).toHaveLength(0)
  })

  it.each(['gitea', 'gitlab'])('refuses %s, which has no SSH deploy key here', async type => {
    h.config = { ...github, type }
    await expect(run()).rejects.toThrow(/over SSH with a deploy key/)
    expect(requests).toHaveLength(0)
  })
})
