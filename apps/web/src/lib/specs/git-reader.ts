/**
 * SK-W6a: read-only git reader for spec repos (docs/design/spec-driven-factory.md §4.1 item 6).
 *
 * Fetches a repo's branches into a bare cache and reads files, blob shas and history.
 * Refs and paths are untrusted: validated, passed as argv (never through a shell), with
 * literal pathspecs, bounded output and timeouts. An SSH key reaches ssh only as a
 * 0600 file, removed after the fetch (if the process is killed mid-fetch, it stays until
 * a later SSH fetch sweeps it), with the host keys pinned.
 * The caller supplies the key; minting and storing it is a separate slice. SSH remotes only.
 */
import { spawn } from 'child_process'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

/** Security limits, deliberately not settings (only tests override them). */
export const LIMITS = {
  fetchMs: 120_000, readMs: 30_000, blobBytes: 1024 * 1024, outputBytes: 4 * 1024 * 1024, commits: 200,
  cacheBytes: 512 * 1024 * 1024, gcPacks: 20, gcLooseObjects: 1000,
}

export interface GitRemote {
  /** Build it (and gitReader's `dir`) only from a repo name that passed assertSlug. */
  url: string
  /**
   * Absent only for a local path (tests): SSH is then not an allowed protocol.
   * knownHosts is required: for GitHub the minting slice must supply its published host keys.
   */
  ssh?: { privateKey: string; knownHosts: string }
}

export type GitReadErrorCode = 'invalid-input' | 'ref-not-found' | 'not-fetched' | 'timeout' | 'too-large' | 'git-failed'

export class GitReadError extends Error {
  constructor(message: string, readonly code: GitReadErrorCode = 'git-failed', readonly exitCode?: number) {
    super(message)
    this.name = 'GitReadError'
  }
}

/** An untrusted value for an error message: bounded and escaped. */
const shown = (value: string) => JSON.stringify(value.slice(0, 100))

const SHA = /^[0-9a-f]{40}$/
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/

export function assertSlug(slug: string): void {
  if (!SLUG.test(slug)) throw new GitReadError('invalid repo name (expected owner/name)', 'invalid-input')
}

/**
 * A branch name or a full commit sha; no revision syntax (`~`, `^`, `:`, `@{`, `..`).
 * Narrower than git: ASCII letters, digits and `_./+#@-`, starting with a letter, digit
 * or `_`, at most 200 characters. A branch named like a full sha is read as a sha.
 */
function assertRef(ref: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./+#@-]{0,199}$/.test(ref) || /\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$/.test(ref)) {
    throw new GitReadError(`invalid ref: ${shown(ref)}`, 'invalid-input')
  }
}

/**
 * Narrower than git: at most 1024 characters, no leading `-` or `:`, no control characters
 * or backslashes. Names must be UTF-8: listFiles returns others mangled, readFile then null.
 */
function assertPath(path: string): void {
  if (path.length > 1024 || /^[-:]|[\p{Cc}\\]/u.test(path) || path.split('/').some(p => p === '' || p === '.' || p === '..')) {
    throw new GitReadError(`invalid path: ${shown(path)}`, 'invalid-input')
  }
}

export interface FileEntry { path: string; mode: string; sha: string; size: number }
export interface Commit {
  sha: string
  date: string
  /** blobSha is null for a deletion; `from` is set on a rename or copy. */
  changes: { status: string; path: string; from?: string; blobSha: string | null }[]
}

/** Fetches in progress, by cache dir: a second caller shares the first one's result. */
const fetching = new Map<string, Promise<void>>()

/** Remove key dirs left by a process killed mid-fetch; none in use is older than a fetch. */
async function sweepKeyDirs(): Promise<void> {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith('orion-ssh-')) continue
    const path = join(tmpdir(), name)
    // Best effort: it may vanish under us or belong to another user.
    await lstat(path).then(async s => {
      if (s.isDirectory() && Date.now() - s.mtimeMs > LIMITS.fetchMs + 60_000) await rm(path, { recursive: true, force: true })
    }).catch(() => {})
  }
}

/** `dir` is the bare cache for one repo; build it and `remote.url` from a name that passed assertSlug. */
export function gitReader(dir: string, remote: GitRemote, overrides: Partial<typeof LIMITS> = {}) {
  const limits = { ...LIMITS, ...overrides }
  // Nothing inherited from the worker's environment but PATH: no secrets, no user git config.
  const env = {
    PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: remote.ssh ? 'ssh' : 'file',
  } as unknown as NodeJS.ProcessEnv

  function git(args: string[], run: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<Buffer> {
    const base = ['--git-dir', dir, '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
    return new Promise((done, fail) => {
      // Its own process group, so a timeout or overflow also kills ssh and git's other children.
      const child = spawn('git', [...base, ...args], { env: run.env ?? env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout: Buffer[] = [], stderr: Buffer[] = []
      let bytes = 0
      let killed: 'timeout' | 'too-large' | undefined
      const kill = (why: 'timeout' | 'too-large') => {
        killed ??= why
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
      }
      const timer = setTimeout(kill, run.timeout ?? limits.readMs, 'timeout')
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limits.outputBytes) kill('too-large')
        else into.push(chunk)
      }
      child.stdout.on('data', collect(stdout))
      child.stderr.on('data', collect(stderr))
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        fail(new GitReadError(`git ${args[0]} failed: ${err.code === 'ENOENT' ? 'git is not installed' : err.message}`))
      })
      // 'close', not 'exit': every process holding the pipes is gone, so cleanup is safe.
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (!killed && code === 0) return done(Buffer.concat(stdout))
        const text = Buffer.concat(stderr).toString().trim().slice(0, 300)
        const why = killed === 'too-large' ? 'output too large' : killed ? 'timed out' : text || `exit code ${code ?? signal}`
        const missing = args[0] !== 'fetch' && text.includes('not a git repository')
        fail(new GitReadError(`git ${args[0]} failed: ${why}`, killed ?? (missing ? 'not-fetched' : 'git-failed'), code ?? undefined))
      })
    })
  }

  /** A git failure here may mean a damaged object that fetch won't notice: make the next one rebuild. */
  const read = (args: string[]) => git(args).catch(async (err: GitReadError) => {
    if (err.exitCode !== undefined) await rm(join(dir, 'orion-fetched'), { force: true }).catch(() => {})
    throw err
  })

  async function commitOf(ref: string): Promise<string> {
    assertRef(ref)
    const rev = SHA.test(ref) ? ref : `refs/heads/${ref}`
    try {
      return (await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])).toString().trim()
    } catch (err) {
      if ((err as GitReadError).exitCode !== 1) throw err
      // The branch is there but it or its commit is unreadable: a damaged cache, not a deleted branch.
      // for-each-ref skips a ref file with bad content, so look for the file too.
      if (rev !== ref && (await lstat(join(dir, rev)).then(s => s.isFile(), () => false)
        || (await git(['for-each-ref', '--format=%(refname)', rev])).toString().split('\n').includes(rev))) {
        await rm(join(dir, 'orion-fetched'), { force: true }).catch(() => {})
        throw new GitReadError(`cache damaged: cannot read the tip of ${JSON.stringify(ref)}`)
      }
      if (!(await lstat(join(dir, 'orion-fetched')).catch(() => null))) throw new GitReadError('repo not fetched yet, or its cache is damaged: fetch first', 'not-fetched')
      throw new GitReadError(`branch or commit not found: ${JSON.stringify(ref)}`, 'ref-not-found')
    }
  }

  /** Compact the cache when it has grown, and drop it if it is still over the size limit. */
  async function boundCache(): Promise<void> {
    const usage = async () => {
      const lines = (await git(['count-objects', '-v'])).toString().trim().split('\n')
      const n = Object.fromEntries(lines.map(line => line.split(': ')))
      return { loose: +n.count, packs: +n.packs, bytes: (+n.size + +n['size-pack'] + +n['size-garbage']) * 1024 }
    }
    let now = await usage()
    if (now.packs > limits.gcPacks || now.loose > limits.gcLooseObjects || now.bytes > limits.cacheBytes) {
      // A failed gc must not skip the size limit below; the next fetch tries again.
      await git(['gc', '--prune=now', '--quiet'], { timeout: limits.fetchMs }).catch(() => recover(false))
      now = await usage()
    }
    if (now.bytes > limits.cacheBytes) {
      await rm(dir, { recursive: true, force: true })
      throw new GitReadError(`repo cache too large: ${now.bytes} bytes (max ${limits.cacheBytes})`, 'too-large')
    }
  }

  /** After a failed fetch, whose processes are all dead: keep the last good state. */
  async function recover(created: boolean): Promise<void> {
    const corrupt = () => git(['fsck', '--connectivity-only', '--no-dangling', '--no-progress'], { timeout: limits.fetchMs })
      .then(() => false, (e: GitReadError) => e.exitCode !== undefined)
    if (created) return rm(dir, { recursive: true, force: true })
    for (const file of await readdir(dir, { recursive: true })) {
      // Stale locks would block the next fetch; partial packs would pile up.
      if (file.endsWith('.lock') || /^objects\/(.*\/)?tmp_[^/]*$/.test(file)) await rm(join(dir, file), { force: true })
    }
    if (await corrupt()) await rm(dir, { recursive: true, force: true })
  }

  async function mirror(): Promise<void> {
    if (remote.ssh && !remote.ssh.knownHosts.trim()) throw new GitReadError('no pinned host key for this remote', 'invalid-input')
    let keyDir: string | undefined
    let opened: { created: boolean } | undefined
    try {
      if (!(await lstat(join(dir, 'orion-fetched')).catch(() => null))) await rm(dir, { recursive: true, force: true })
      opened = { created: await mkdir(dir, { recursive: true, mode: 0o700 }) !== undefined }
      await git(['init', '--bare', '--quiet', '--template='])
      let fetchEnv = env
      if (remote.ssh) {
        await sweepKeyDirs()
        keyDir = await mkdtemp(join(tmpdir(), 'orion-ssh-'))
        await writeFile(join(keyDir, 'key'), remote.ssh.privateKey, { mode: 0o600 })
        await writeFile(join(keyDir, 'known_hosts'), remote.ssh.knownHosts, { mode: 0o600 })
        // git runs this through a shell: it holds only fixed options and our own temp paths.
        // ssh splits UserKnownHostsFile on spaces, hence its second pair of quotes.
        const command = `ssh -F /dev/null -i '${keyDir}/key' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes`
          + ` -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile="${keyDir}/known_hosts"' -o GlobalKnownHostsFile=/dev/null`
          + ' -o ConnectTimeout=10 -o ServerAliveInterval=10'
        fetchEnv = { ...env, GIT_SSH_COMMAND: command, GIT_SSH_VARIANT: 'ssh' }
      }
      const args = ['fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', '--', remote.url, '+refs/heads/*:refs/heads/*']
      await git(args, { env: fetchEnv, timeout: limits.fetchMs })
      await writeFile(join(dir, 'orion-fetched'), '')
      // Gone before compaction, so a key dir never outlives the sweep's age limit while in use.
      if (keyDir) await rm(keyDir, { recursive: true, force: true })
      await boundCache()
    } catch (err) {
      if (keyDir) await rm(keyDir, { recursive: true, force: true }).catch(() => {})
      if (opened) await recover(opened.created).catch(() => {})
      throw err instanceof GitReadError ? err : new GitReadError(`git cache unavailable: ${(err as Error).message}`)
    } finally {
      if (keyDir) await rm(keyDir, { recursive: true, force: true })
    }
  }

  async function listFiles(ref: string, path: string): Promise<FileEntry[]> {
    assertPath(path)
    const out = await read(['ls-tree', '-r', '-z', '-l', '--full-tree', await commitOf(ref), '--', path])
    return out.toString().split('\0').filter(Boolean).flatMap(line => {
      const tab = line.indexOf('\t')
      const [mode, type, sha, size] = line.slice(0, tab).split(/ +/)
      return type === 'blob' ? [{ path: line.slice(tab + 1), mode, sha, size: Number(size) }] : []
    })
  }

  return {
    /**
     * Mirror the remote's branches. A call made while one is running for this dir shares it.
     * On failure the last good cache stays (the error says it is stale); a new or corrupt one
     * is removed. A readable sha is not proof that the commit is still on a branch.
     */
    fetch(): Promise<void> {
      const key = resolve(dir)
      let running = fetching.get(key)
      if (!running) {
        running = mirror().finally(() => fetching.delete(key))
        fetching.set(key, running)
      }
      return running
    },

    listFiles,

    /** A regular file's content and blob sha, or null when the ref has no such file. */
    async readFile(ref: string, path: string): Promise<{ sha: string; content: Buffer } | null> {
      const entry = (await listFiles(ref, path)).find(f => f.path === path)
      if (!entry) return null
      if (!entry.mode.startsWith('100')) throw new GitReadError(`not a regular file: ${shown(path)}`, 'invalid-input')
      if (entry.size > limits.blobBytes) {
        throw new GitReadError(`file too large: ${shown(path)} is ${entry.size} bytes (max ${limits.blobBytes})`, 'too-large')
      }
      return { sha: entry.sha, content: await read(['cat-file', 'blob', entry.sha]) }
    },

    /**
     * Newest first. `follow` tracks one file across renames and lists mainline (first-parent)
     * commits only, a merge standing for its branch. At most `limit` (capped at LIMITS.commits)
     * entries: a result of exactly that many may be cut off.
     */
    async history(ref: string, path: string, opts: { follow?: boolean; limit?: number } = {}): Promise<Commit[]> {
      assertPath(path)
      const limit = Math.min(Math.max(Math.trunc(opts.limit ?? limits.commits), 0), limits.commits)
      const out = await read(['log', `--max-count=${limit}`, '--raw', '--no-abbrev', '-z', '-M', '--diff-merges=first-parent',
        '--format=%H%x00%cI', ...(opts.follow ? ['--follow', '--first-parent'] : []), await commitOf(ref), '--', path])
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
