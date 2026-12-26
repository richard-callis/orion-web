/**
 * SK-W6b: the spec reader's deploy key, with a fake git provider (HTTP), fake
 * storage and a fake reader; scoped-credentials and encryption are the real ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Prisma } from '@prisma/client'
import { decrypt, encrypt } from '@/lib/encryption'
import type { GitRemote } from './git-reader'
import { fetchSpecRepo } from './deploy-key'

const h = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  config: null as null | Record<string, string>,
  create: vi.fn(),
  fetch: vi.fn<(remote: GitRemote) => Promise<void>>(),
  knownHosts: vi.fn<() => Promise<string[]>>(),
  realReader: false,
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
vi.mock('@/lib/git-provider/known-hosts', () => ({ providerKnownHosts: h.knownHosts }))
vi.mock('./git-reader', async importOriginal => {
  const real = await importOriginal<typeof import('./git-reader')>()
  return {
    ...real,
    gitReader: (dir: string, remote: GitRemote) => h.realReader ? real.gitReader(dir, remote) : { remote, fetch: () => h.fetch(remote) },
  }
})

const github = { type: 'github', token: 'ORG-PAT', org: 'acme' }
const bundled = { type: 'gitea-bundled', token: 'ORG-ADMIN-TOKEN', org: 'orion' }
/** The provider: the keys it holds, and every request made to it. */
let keys: Map<number, { key: string; title: string; read_only: boolean }>
let requests: { method: string; url: string }[]
let refuse: number | undefined
let refuseDelete: number | undefined
let logged: string[]
let ids: number

const insert = async ({ data }: { data: Record<string, unknown> }) => {
  if (h.rows.has(data.slug as string)) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
  h.rows.set(data.slug as string, { id: `row-${++ids}`, createdAt: new Date(), ...data })
}
const run = (slug = 'acme/app') => fetchSpecRepo('/unused', slug)
const remoteOf = async (slug?: string) => ((await run(slug)) as unknown as { remote: GitRemote }).remote
const methods = () => requests.map(r => r.method).join()
const fetchError = async (message: string) => {
  const { GitReadError } = await import('./git-reader')
  return new GitReadError(`git fetch failed: ${message}`, 'git-failed', 128)
}
const denied = () => fetchError('git@github.com: Permission denied (publickey).')
/** Make the stored key older than the age below which a refused one is kept. */
const age = () => { h.rows.get('acme/app')!.createdAt = new Date(Date.now() - 2 * 3_600_000) }

beforeEach(() => {
  vi.stubEnv('ORION_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'))
  vi.stubEnv('MANAGEMENT_IP', '10.0.0.5')
  h.rows.clear()
  h.config = github
  h.create.mockReset().mockImplementation(insert)
  h.fetch.mockReset().mockResolvedValue(undefined)
  h.knownHosts.mockReset().mockResolvedValue(['[10.0.0.5]:2222 ssh-ed25519 AAAAfake'])
  h.realReader = false
  keys = new Map(); requests = []; refuse = undefined; refuseDelete = undefined; logged = []; ids = 0
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.join(' ')) })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ method: init.method!, url })
    if (refuse) return new Response('refused ORG-PAT', { status: refuse })
    if (init.method === 'DELETE') {
      if (refuseDelete) return new Response('refused ORG-PAT', { status: refuseDelete })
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
    expect([...keys.values()]).toEqual([expect.objectContaining({ read_only: true, title: 'orion-spec-reader' })])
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
    expect([...keys.values()][0]).toMatchObject({ read_only: true, title: expect.stringMatching(/^orion-spec-reader-[0-9a-f]{6}$/) })
  })

  it('reads a stored GitHub key with the current host keys, not the ones saved with it', async () => {
    const current = (await remoteOf()).ssh!.knownHosts
    h.rows.get('acme/app')!.knownHosts = 'github.com ssh-ed25519 AAAAretired\n'
    expect((await remoteOf()).ssh!.knownHosts).toBe(current)
    expect(methods()).toBe('POST')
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
    await expect(run()).rejects.toThrow(/^Could not store the deploy key for acme\/app \(Error\)$/)
    expect(keys.size).toBe(0)

    await run()
    expect(keys.size).toBe(1)
    expect(h.rows.size).toBe(1)
  })

  it('names the database error code, and nothing from its message', async () => {
    h.create.mockImplementationOnce(async () => {
      throw new Prisma.PrismaClientKnownRequestError('no such table ORG-PAT', { code: 'P2021', clientVersion: 'test' })
    })
    await expect(run()).rejects.toThrow(/^Could not store the deploy key for acme\/app \(PrismaClientKnownRequestError P2021\)$/)
  })

  it('registers nothing when the bundled Gitea\'s host key can\'t be read', async () => {
    h.config = bundled
    h.knownHosts.mockRejectedValueOnce(new Error('Command failed: ssh-keyscan'))
    await expect(run()).rejects.toThrow(/host key at gitea:22 for acme\/app .*: Command failed: ssh-keyscan$/)
    expect(requests).toHaveLength(0)
    expect(h.rows.size).toBe(0)
  })

  it('stores nothing and hides the token when the provider refuses', async () => {
    refuse = 403
    await expect(run()).rejects.toThrow(/Could not add a deploy key to acme\/app.*needs admin/)
    refuse = 404
    await expect(run()).rejects.toThrow(/needs admin on the repo\), or the repo does not exist$/)
    refuse = 500
    const err = await run().catch((e: Error) => e) as Error
    expect(err.message).toContain('500')
    expect(err.message).not.toContain('ORG-PAT')
    expect(h.rows.size).toBe(0)
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('replaces a key the server no longer accepts, once', async () => {
    const old = (await remoteOf()).ssh!.privateKey
    age()
    keys.clear()
    h.fetch.mockRejectedValueOnce(await denied())

    expect((await remoteOf()).ssh!.privateKey).not.toBe(old)
    expect(keys.size).toBe(1)

    h.fetch.mockRejectedValue(await denied())
    await expect(run()).rejects.toThrow(/acme\/app refused a newly added deploy key/)
    expect(methods()).toBe('POST,DELETE,POST')
    expect(keys.size).toBe(1)
  })

  it('says so when the replacement is refused too, and leaves it alone afterwards', async () => {
    await run()
    age()
    h.fetch.mockRejectedValue(await denied())

    await expect(run()).rejects.toThrow(/refused a newly added deploy key/)
    await expect(run()).rejects.toThrow(/refused a newly added deploy key/)
    expect(methods()).toBe('POST,DELETE,POST')
  })

  it('removes a refused key once when two callers were using it', async () => {
    await run()
    age()
    const error = await denied()
    h.fetch.mockRejectedValueOnce(error).mockRejectedValueOnce(error)

    await Promise.all([run(), run()])
    expect(requests.filter(r => r.method === 'DELETE')).toHaveLength(1)
    expect(keys.size).toBe(1)
  })

  it('replaces the key when the real reader reports the server refused it', async () => {
    await run()
    age()
    const dir = mkdtempSync(join(tmpdir(), 'spec-key-test-'))
    try {
      writeFileSync(join(dir, 'ssh'), "#!/bin/sh\necho 'git@github.com: Permission denied (publickey).' >&2\nexit 255\n")
      chmodSync(join(dir, 'ssh'), 0o755)
      vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
      h.realReader = true
      await expect(fetchSpecRepo(join(dir, 'cache'), 'acme/app')).rejects.toThrow(/refused a newly added deploy key/)
      expect(methods()).toBe('POST,DELETE,POST')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    ['gitea', bundled, 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!', /delete the FactoryRepoKey row for acme\/app/],
    ['github', github, 'Host key verification failed.', /update ORION/],
  ])('names the remedy for a changed %s host key, and keeps the key', async (_name, config, stderr, remedy) => {
    h.config = config
    await run()
    age()
    h.fetch.mockRejectedValueOnce(await fetchError(stderr))

    const err = await run().catch((e: Error) => e) as Error
    expect(err.message).toMatch(/SSH host key no longer matches the one pinned for acme\/app/)
    expect(err.message).toMatch(remedy)
    expect(methods()).toBe('POST')
    expect(h.rows.size).toBe(1)
  })

  it('replaces a key stored for another URL', async () => {
    await run()
    h.rows.get('acme/app')!.repoUrl = 'git@example.com:acme/app.git'
    await run()
    expect(methods()).toBe('POST,DELETE,POST')
  })

  it('mints anyway when the old key can\'t be removed, and says which one is left', async () => {
    await run()
    h.rows.get('acme/app')!.secret = 'plaintext'
    refuseDelete = 500
    await run()

    expect(methods()).toBe('POST,DELETE,POST')
    expect(h.rows.size).toBe(1)
    expect(logged.join()).toMatch(/could not remove unused deploy key 1 from acme\/app.*500/)
    expect(logged.join()).not.toContain('ORG-PAT')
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
    expect(logged.join()).toContain('remove the old github deploy key 1')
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
