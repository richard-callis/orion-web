/**
 * SK-W6b: the read-only SSH deploy key the spec git reader fetches a repo with
 * (docs/design/spec-driven-factory.md §4.1 item 6).
 *
 * Minted on first use by the existing scoped-credentials code (the org token is
 * used only to register and remove the key) and stored encrypted in
 * FactoryRepoKey. GitHub and the bundled Gitea only: the others have no SSH key.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { decryptStrict, encrypt } from '@/lib/encryption'
import { getGitProviderConfig, type GitProviderConfig } from '@/lib/git-provider'
import { providerKnownHosts } from '@/lib/git-provider/known-hosts'
import { mintScopedCredential, revokeScopedCredential, ScopingUnsupportedError, type ProviderRef } from '@/lib/git-provider/scoped-credentials'
import { assertSlug, gitReader, GitReadError, type GitRemote } from './git-reader'

/** github.com's published host keys (also at api.github.com/meta). A protocol value, not a setting. */
const GITHUB_KNOWN_HOSTS = [
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=',
].map(key => `github.com ${key}\n`).join('')

export class SpecKeyError extends Error { name = 'SpecKeyError' }

interface Target { config: GitProviderConfig; slug: string; provider: 'github' | 'gitea'; url: string; host: string }
type Row = { id: string; provider: string; secret: string; repoUrl: string; knownHosts: string; providerRef: unknown; createdAt: Date }
interface ReadKey { remote: GitRemote; provider: Target['provider']; createdAt: Date; discard(): Promise<void> }

/** A key this new that is refused points at the server: replacing it would not help. */
const NEW_KEY_MS = 60 * 60_000

async function targetFor(slug: string): Promise<Target> {
  const config = await getGitProviderConfig()
  if (!config) throw new SpecKeyError('Git provider not configured')
  if (config.type === 'github') return { config, slug, provider: 'github', url: `git@github.com:${slug}.git`, host: 'github.com' }
  if (config.type === 'gitea-bundled') {
    // The worker is on Gitea's compose network, whatever transport clusters use.
    const host = process.env.GITEA_SSH_INTERNAL_HOST ?? 'gitea'
    return { config, slug, provider: 'gitea', url: `ssh://git@${host}/${slug}.git`, host }
  }
  throw new SpecKeyError(`Spec repos are read over SSH with a deploy key, which ORION can't mint for the "${config.type}" git provider (use GitHub or the bundled Gitea)`)
}

/** A provider error can quote the response body. */
const scrubbed = (config: GitProviderConfig, err: Error) => err.message.replaceAll(config.token || '***', '***')
const keyName = (ref: ProviderRef) => 'keyId' in ref ? `deploy key ${ref.keyId}` : 'deploy key'

/** Best effort. A key left behind is read-only and its private half is gone. */
async function revoke({ config, slug }: Target, ref: ProviderRef): Promise<void> {
  await revokeScopedCredential(config, ref).catch((err: Error) => {
    console.warn(`[spec-key] could not remove unused ${keyName(ref)} from ${slug}; remove it manually: ${scrubbed(config, err)}`)
  })
}

/** Delete this row (not a newer one for the repo), then its key at the provider. */
async function discard(target: Target, row: Row): Promise<void> {
  const { count } = await prisma.factoryRepoKey.deleteMany({ where: { id: row.id } })
  if (!count) return
  // Never send the current provider's token to a previous provider.
  if (row.provider === target.provider) await revoke(target, row.providerRef as ProviderRef)
  else console.warn(`[spec-key] git provider changed: remove the old ${row.provider} ${keyName(row.providerRef as ProviderRef)} from ${target.slug} manually`)
}

/** The stored key, or null after discarding one that can't be used any more. */
async function stored(target: Target): Promise<ReadKey | null> {
  const row: Row | null = await prisma.factoryRepoKey.findUnique({ where: { slug: target.slug } })
  if (!row) return null
  let privateKey: string | null
  try { privateKey = decryptStrict(row.secret, 'FactoryRepoKey.secret') } catch { privateKey = null }
  if (!privateKey || row.provider !== target.provider || row.repoUrl !== target.url) {
    await discard(target, row)
    return null
  }
  // GitHub's come from the code, so a rotation reaches keys that are already stored.
  const knownHosts = target.provider === 'github' ? GITHUB_KNOWN_HOSTS : row.knownHosts
  return {
    remote: { url: target.url, ssh: { privateKey, knownHosts } },
    provider: target.provider,
    createdAt: row.createdAt,
    discard: () => discard(target, row),
  }
}

async function mint(target: Target): Promise<ReadKey> {
  const { config, slug, provider, url, host } = target
  // Host keys first: failing here registers nothing.
  const knownHosts = provider === 'github' ? GITHUB_KNOWN_HOSTS
    : await providerKnownHosts(config, { bundledGiteaSsh: true }).then(
      lines => lines.map(line => `${line.replace(/^\S+/, host)}\n`).join(''),
      (err: Error) => {
        throw new SpecKeyError(`Could not read the bundled Gitea's SSH host key at ${host}:22 for ${slug} (is the gitea container running?): ${err.message}`)
      },
    )
  const [owner, repo] = slug.split('/')
  const repoTarget = { owner, repo, label: 'spec-reader', titlePrefix: 'orion' }
  const minted = await mintScopedCredential(config, repoTarget, { bundledGiteaSsh: true })
    .catch((err: Error) => {
      // The provider answers 404 for a missing repo, reported like a missing permission.
      const hint = err instanceof ScopingUnsupportedError ? ', or the repo does not exist' : ''
      throw new SpecKeyError(`Could not add a deploy key to ${slug}: ${scrubbed(config, err)}${hint}`)
    })
  try {
    await prisma.factoryRepoKey.create({
      data: {
        slug, provider, repoUrl: url, knownHosts,
        secret: encrypt(minted.secret),
        providerRef: minted.ref as unknown as Prisma.InputJsonValue,
      },
    })
  } catch (err) {
    await revoke(target, minted.ref)
    // P2002: another process stored one first; use theirs (read below).
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
      // Only the name and code: Prisma's message can quote the row.
      const code = err instanceof Prisma.PrismaClientKnownRequestError ? ` ${err.code}` : ''
      throw new SpecKeyError(`Could not store the deploy key for ${slug} (${(err as Error).name}${code})`)
    }
  }
  const key = await stored(target)
  if (!key) throw new SpecKeyError(`Could not read back the deploy key for ${slug}`)
  return key
}

/** One load-or-mint per repo at a time in this process; the unique slug covers other processes. */
const loading = new Map<string, Promise<ReadKey>>()

function readKey(slug: string): Promise<ReadKey> {
  let running = loading.get(slug)
  if (!running) {
    running = targetFor(slug)
      .then(async target => await stored(target) ?? mint(target))
      .finally(() => loading.delete(slug))
    loading.set(slug, running)
  }
  return running
}

const isDenied = (err: unknown) => err instanceof GitReadError && err.message.includes('Permission denied (publickey')

/**
 * Fetch `slug` (owner/name, untrusted) into the bare cache `dir` and return its
 * reader. If the server no longer accepts the stored key (removed there), it is
 * replaced once, but not while it is under an hour old.
 */
export async function fetchSpecRepo(dir: string, slug: string): Promise<ReturnType<typeof gitReader>> {
  assertSlug(slug)
  const key = await readKey(slug)
  let reader = gitReader(dir, key.remote)
  const refused = () => new SpecKeyError(`${slug} refused a newly added deploy key; check the server's SSH setup`)
  try {
    await reader.fetch()
  } catch (err) {
    if (err instanceof GitReadError && /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(err.message)) {
      // Never re-pinned automatically: it may be someone in the middle.
      throw new SpecKeyError(`The server's SSH host key no longer matches the one pinned for ${slug}. ` + (key.provider === 'gitea'
        ? `If the change was expected, delete the FactoryRepoKey row for ${slug} (docs/GATEWAY_GIT_CREDENTIALS.md)`
        : "GitHub's come with ORION: if GitHub changed them, update ORION"))
    }
    if (!isDenied(err)) throw err
    if (Date.now() - key.createdAt.getTime() < NEW_KEY_MS) throw refused()
    await key.discard()
    reader = gitReader(dir, (await readKey(slug)).remote)
    await reader.fetch().catch(again => { throw isDenied(again) ? refused() : again })
  }
  return reader
}
