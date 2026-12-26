/**
 * SK-W6a: read-only git reader for spec repos (docs/design/spec-driven-factory.md §4.1 item 6).
 *
 * Fetches a repo's branches into a bare cache and reads files, blob shas and history.
 * Refs and paths are untrusted: validated, passed as argv (never through a shell), with
 * literal pathspecs, bounded output and timeouts. An SSH key reaches ssh only as a
 * 0600 file that exists for the length of one fetch, with the host keys pinned.
 */
import { execFile, type ExecFileOptions } from 'child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'

const exec = promisify(execFile)

/** Security limits, deliberately not settings. */
export const LIMITS = { fetchMs: 120_000, readMs: 30_000, blobBytes: 1024 * 1024, outputBytes: 4 * 1024 * 1024, commits: 200 }

export interface GitRemote {
  url: string
  /** Absent only for a local path (tests): SSH is then not an allowed protocol. */
  ssh?: { privateKey: string; knownHosts: string }
}

export class GitReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitReadError'
  }
}

const SHA = /^[0-9a-f]{40}$/
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/

export function assertSlug(slug: string): void {
  if (!SLUG.test(slug)) throw new GitReadError('invalid repo name (expected owner/name)')
}

/** A branch name or a full commit sha; no revision syntax (`~`, `^`, `:`, `@{`, `..`). */
function assertRef(ref: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(ref) || /\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$/.test(ref)) {
    throw new GitReadError('invalid ref')
  }
}

function assertPath(path: string): void {
  if (path.length > 1024 || /^[-:]|[\p{Cc}\\]/u.test(path) || path.split('/').some(p => p === '' || p === '.' || p === '..')) {
    throw new GitReadError('invalid path')
  }
}

export interface FileEntry { path: string; mode: string; sha: string; size: number }
export interface Commit {
  sha: string
  date: string
  /** blobSha is null for a deletion; `from` is set on a rename or copy. */
  changes: { status: string; path: string; from?: string; blobSha: string | null }[]
}

export function gitReader(dir: string, remote: GitRemote) {
  // Nothing inherited from the worker's environment but PATH: no secrets, no user git config.
  const env = {
    PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: remote.ssh ? 'ssh' : 'file',
  } as unknown as NodeJS.ProcessEnv

  async function git(args: string[], extra: ExecFileOptions = {}): Promise<Buffer> {
    const base = ['--git-dir', dir, '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
    try {
      const options = { env, timeout: LIMITS.readMs, maxBuffer: LIMITS.outputBytes, killSignal: 'SIGKILL' as const, ...extra }
      return (await exec('git', [...base, ...args], { ...options, encoding: 'buffer' })).stdout
    } catch (err) {
      const e = err as { code?: unknown; killed?: boolean; stderr?: Buffer }
      const why = e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output too large'
        : e.killed ? 'timed out' : e.stderr?.toString().trim().slice(0, 300)
      throw new GitReadError(`git ${args[0]} failed: ${why}`)
    }
  }

  async function commitOf(ref: string): Promise<string> {
    assertRef(ref)
    const rev = SHA.test(ref) ? ref : `refs/heads/${ref}`
    return (await git(['rev-parse', '--verify', `${rev}^{commit}`])).toString().trim()
  }

  async function listFiles(ref: string, path: string): Promise<FileEntry[]> {
    assertPath(path)
    const out = await git(['ls-tree', '-r', '-z', '-l', '--full-tree', await commitOf(ref), '--', path])
    return out.toString().split('\0').filter(Boolean).flatMap(line => {
      const tab = line.indexOf('\t')
      const [mode, type, sha, size] = line.slice(0, tab).split(/ +/)
      return type === 'blob' ? [{ path: line.slice(tab + 1), mode, sha, size: Number(size) }] : []
    })
  }

  return {
    /** Mirror the remote's branches, one call per dir at a time. A failure drops the cache and any stale lock. */
    async fetch(): Promise<void> {
      let keyDir: string | undefined
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await git(['init', '--bare', '--quiet', '--template='])
        let fetchEnv = env
        if (remote.ssh) {
          keyDir = await mkdtemp(join(tmpdir(), 'orion-ssh-'))
          await writeFile(join(keyDir, 'key'), remote.ssh.privateKey, { mode: 0o600 })
          await writeFile(join(keyDir, 'known_hosts'), remote.ssh.knownHosts, { mode: 0o600 })
          // git runs this through a shell: it holds only fixed options and our own temp paths.
          const command = `ssh -F /dev/null -i '${keyDir}/key' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes`
            + ` -o StrictHostKeyChecking=yes -o UserKnownHostsFile='${keyDir}/known_hosts' -o GlobalKnownHostsFile=/dev/null`
            + ' -o ConnectTimeout=10 -o ServerAliveInterval=10'
          fetchEnv = { ...env, GIT_SSH_COMMAND: command, GIT_SSH_VARIANT: 'ssh' }
        }
        const args = ['fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', '--', remote.url, '+refs/heads/*:refs/heads/*']
        await git(args, { env: fetchEnv, timeout: LIMITS.fetchMs })
      } catch (err) {
        await rm(dir, { recursive: true, force: true })
        throw err
      } finally {
        if (keyDir) await rm(keyDir, { recursive: true, force: true })
      }
    },

    listFiles,

    /** A regular file's content and blob sha, or null when the ref has no such file. */
    async readFile(ref: string, path: string): Promise<{ sha: string; content: Buffer } | null> {
      const entry = (await listFiles(ref, path)).find(f => f.path === path)
      if (!entry) return null
      if (!entry.mode.startsWith('100')) throw new GitReadError('not a regular file')
      if (entry.size > LIMITS.blobBytes) throw new GitReadError('file too large')
      return { sha: entry.sha, content: await git(['cat-file', 'blob', entry.sha]) }
    },

    /** Newest first. `follow` tracks one file across renames. */
    async history(ref: string, path: string, opts: { follow?: boolean; limit?: number } = {}): Promise<Commit[]> {
      assertPath(path)
      const limit = Math.min(Math.max(Math.trunc(opts.limit || LIMITS.commits), 1), LIMITS.commits)
      const out = await git(['log', `--max-count=${limit}`, '--raw', '--no-abbrev', '-z', '-M', '--diff-merges=first-parent',
        '--format=%H%x00%cI', ...(opts.follow ? ['--follow'] : []), await commitOf(ref), '--', path])
      // NUL-separated: "sha, date" per commit, then ":modes shas status, path[, new path]" per change.
      const tokens = out.toString().split('\0')
      const commits: Commit[] = []
      for (let i = 0; i < tokens.length - 1;) {
        const token = tokens[i].replace(/^\n/, '')
        if (!token.startsWith(':')) {
          commits.push({ sha: token, date: tokens[i + 1], changes: [] })
          i += 2
          continue
        }
        const [, , , blob, status] = token.split(' ')
        const moved = status[0] === 'R' || status[0] === 'C'
        commits[commits.length - 1].changes.push({
          status: status[0], path: tokens[i + (moved ? 2 : 1)], ...(moved && { from: tokens[i + 1] }),
          blobSha: /^0+$/.test(blob) ? null : blob,
        })
        i += moved ? 3 : 2
      }
      return commits
    },
  }
}
