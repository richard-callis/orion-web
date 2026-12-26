/**
 * SK-W6a. Real git on temporary repos. The SSH tests put recording `git` and `ssh` shims
 * on PATH; `ssh` serves the fixture with git-upload-pack instead of connecting.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { generateSshDeployKey } from '@/lib/git-provider/scoped-credentials'
import { assertSlug, gitReader, GitReadError, LIMITS } from './git-reader'

// Each test starts dozens of git processes: the 5 s default is too short on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let root: string, repo: string, renameSha: string
/** Fixture git with a clean env: no GIT_DIR from a hook, no developer config such as commit signing. */
const gitIn = (dir: string) => (...args: string[]) => execFileSync(
  'git', ['-C', dir, '-c', 'user.email=dev@example.com', '-c', 'user.name=dev', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } as unknown as NodeJS.ProcessEnv },
).trim()
const git = (...args: string[]) => gitIn(repo)(...args)
const write = (path: string, text: string, dir = repo) => {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), text)
}
const commit = (message: string, dir = repo) => {
  gitIn(dir)('add', '-A')
  gitIn(dir)('commit', '-qm', message)
  return gitIn(dir)('rev-parse', 'HEAD')
}
const newRepo = (name: string) => {
  const dir = join(root, name)
  mkdirSync(dir)
  gitIn(dir)('init', '-q', '-b', 'main')
  return dir
}
const body = Array.from({ length: 20 }, (_, i) => `requirement ${i}`).join('\n') + '\n'

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'spec-reader-test-'))
  repo = newRepo('repo')
  write('specs/001-old/spec.md', body)
  write('specs/[id]/notes.md', 'literal brackets\n')
  commit('one')
  git('mv', 'specs/001-old', 'specs/001-new')
  renameSha = commit('rename')
  write('specs/001-new/spec.md', body + 'one more\n')
  write('specs/001-new/big.md', 'x'.repeat(LIMITS.blobBytes + 1))
  commit('edit')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const reader = async (url = repo, cache = 'cache', overrides: Partial<typeof LIMITS> = {}) => {
  const r = gitReader(join(root, cache), { url }, overrides)
  await r.fetch()
  return r
}

describe('gitReader', () => {
  it('lists files and reads content with git blob shas', async () => {
    const r = await reader()
    const sha = git('rev-parse', 'HEAD:specs/001-new/spec.md')
    expect((await r.listFiles('main', 'specs')).map(f => f.path))
      .toEqual(['specs/001-new/big.md', 'specs/001-new/spec.md', 'specs/[id]/notes.md'])
    const file = await r.readFile('main', 'specs/001-new/spec.md')
    expect(file).toMatchObject({ sha })
    expect(file!.content.toString()).toBe(body + 'one more\n')
    expect((await r.readFile(renameSha, 'specs/001-new/spec.md'))!.sha).not.toBe(sha)
    expect(await r.readFile('main', 'specs/001-old/spec.md')).toBeNull()
    await expect(r.readFile('main', 'specs/001-new/big.md')).rejects.toMatchObject({
      code: 'too-large',
      message: `file too large: "specs/001-new/big.md" is ${LIMITS.blobBytes + 1} bytes (max ${LIMITS.blobBytes})`,
    })
  })

  it('follows a moved file through its history', async () => {
    const r = await reader()
    const history = await r.history('main', 'specs/001-new/spec.md', { follow: true })
    expect(history.map(c => c.changes[0].status)).toEqual(['M', 'R', 'A'])
    expect(history[1]).toMatchObject({ sha: renameSha, changes: [{ from: 'specs/001-old/spec.md', path: 'specs/001-new/spec.md' }] })
    expect(history[0].changes[0].blobSha).toBe(git('rev-parse', 'HEAD:specs/001-new/spec.md'))
    expect(await r.history('main', 'specs', { limit: 1 })).toHaveLength(1)
    expect(await r.history('main', 'specs', { limit: 0 })).toEqual([])
  })

  it('follows a rename that landed through a merge commit', async () => {
    const dir = newRepo('merged'), g = gitIn(dir)
    write('specs/old/spec.md', body, dir)
    const added = commit('A', dir)
    g('checkout', '-qb', 'b')
    g('mv', 'specs/old', 'specs/new')
    commit('B', dir)
    write('specs/new/spec.md', body + 'C\n', dir)
    commit('C', dir)
    g('checkout', '-q', 'main')
    g('merge', '-q', '--no-ff', '-m', 'M', 'b')
    const merge = g('rev-parse', 'HEAD')
    write('specs/new/spec.md', body + 'C\nD\n', dir)
    const last = commit('D', dir)
    const history = await (await reader(dir, 'merged-cache')).history('main', 'specs/new/spec.md', { follow: true })
    expect(history.map(c => [c.sha, c.changes[0].status])).toEqual([[last, 'M'], [merge, 'R'], [added, 'A']])
    expect(history[1].changes[0]).toMatchObject({ from: 'specs/old/spec.md', blobSha: expect.any(String) })
  })

  it('reports deletions, refuses symlinks, and reads branch names with + # @', async () => {
    const dir = newRepo('odd'), g = gitIn(dir)
    write('gone.md', 'x\n', dir)
    symlinkSync('/etc/passwd', join(dir, 'link.md'))
    commit('add', dir)
    g('rm', '-q', 'gone.md')
    commit('delete', dir)
    for (const branch of ['feat/a+b', 'fix/#12', 'u@x']) g('branch', branch)
    const r = await reader(dir, 'odd-cache')
    expect((await r.history('main', 'gone.md'))[0].changes).toEqual([{ status: 'D', path: 'gone.md', blobSha: null }])
    await expect(r.readFile('main', 'link.md')).rejects.toThrow('not a regular file: "link.md"')
    for (const branch of ['feat/a+b', 'fix/#12', 'u@x']) expect(await r.listFiles(branch, 'link.md')).toHaveLength(1)
  })

  it('refuses hostile refs and paths, and treats pathspec magic literally', async () => {
    const r = await reader()
    for (const ref of ['--upload-pack=x', '-h', 'main..x', 'main~1', 'main^', 'main:specs', 'a b', '@{-1}', 'main@{1}', 'x.lock', '']) {
      await expect(r.listFiles(ref, 'specs'), ref).rejects.toThrow(`invalid ref: ${JSON.stringify(ref)}`)
    }
    for (const path of ['--output=/tmp/x', '-p', '../x', '/etc/passwd', 'a//b', ':(top)x', 'a\nb', 'a\0b', '']) {
      await expect(r.history('main', path), path).rejects.toThrow(`invalid path: ${JSON.stringify(path)}`)
    }
    expect(await r.history('main', 'specs/*')).toEqual([])
    for (const slug of ['-o/x', 'o/..', 'o/x/y', 'o x/y', 'o/x;id', 'ssh://h/x']) {
      expect(() => assertSlug(slug), slug).toThrow('invalid repo name')
    }
  })

  it('says why a read or fetch failed', async () => {
    const r = await reader()
    for (const ref of ['nope', 'f'.repeat(40)]) {
      await expect(r.listFiles(ref, 'specs')).rejects.toMatchObject({ code: 'ref-not-found', message: `branch or commit not found: "${ref}"` })
    }
    const empty = await reader(newRepo('empty'), 'empty-cache')
    await expect(empty.listFiles('main', 'specs')).rejects.toMatchObject({ code: 'ref-not-found' })
    await expect(gitReader(join(root, 'never'), { url: repo }).listFiles('main', 'specs')).rejects.toMatchObject({ code: 'not-fetched' })
    await expect(reader(repo, 'cache', { outputBytes: 10 })).rejects.toMatchObject({ code: 'too-large' })
    mkdirSync(join(root, 'premade'))
    const premade = gitReader(join(root, 'premade'), { url: join(root, 'no-remote') })
    await expect(premade.fetch()).rejects.toThrow('git fetch failed')
    await expect(premade.listFiles('main', 'specs')).rejects.toMatchObject({ code: 'not-fetched' })
    writeFileSync(join(root, 'a-file'), '')
    const blocked = await reader(repo, 'a-file/cache').catch((e: unknown) => e)
    expect(blocked).toBeInstanceOf(GitReadError)
    expect((blocked as Error).message).toContain('git cache unavailable')
    vi.stubEnv('PATH', '/nonexistent')
    await expect(reader(repo, 'no-git')).rejects.toThrow('git init failed: git is not installed')
    expect(existsSync(join(root, 'no-git'))).toBe(false)
  })

  it('allows only the protocol the remote calls for', async () => {
    const ssh = { privateKey: 'unused', knownHosts: 'example.com ssh-ed25519 AAAA\n' }
    await expect(gitReader(join(root, 'proto'), { url: repo, ssh }).fetch()).rejects.toThrow("transport 'file' not allowed")
    await expect(reader('ssh://git@example.com/o/repo.git', 'proto')).rejects.toThrow("transport 'ssh' not allowed")
  })

  it('keeps the last good cache when a fetch fails, but not a new or corrupt one', async () => {
    const dir = newRepo('flaky')
    write('a.md', 'a\n', dir)
    commit('a', dir)
    const r = await reader(dir, 'flaky-cache')
    writeFileSync(join(root, 'flaky-cache', 'refs', 'heads', 'main'), '')
    await expect(r.fetch()).rejects.toThrow('git fetch failed')
    await r.fetch()
    expect((await r.readFile('main', 'a.md'))!.content.toString()).toBe('a\n')

    const lock = join(root, 'flaky-cache', 'refs', 'heads', 'main.lock')
    writeFileSync(lock, '')
    const partial = join(root, 'flaky-cache', 'objects', 'pack', 'tmp_pack_x')
    mkdirSync(join(partial, '..'), { recursive: true })
    writeFileSync(partial, '')
    renameSync(dir, `${dir}-away`)
    await expect(r.fetch()).rejects.toThrow('git fetch failed')
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(partial)).toBe(false)
    expect((await r.readFile('main', 'a.md'))!.content.toString()).toBe('a\n')

    writeFileSync(join(root, 'flaky-cache', 'HEAD'), 'garbage')
    await expect(r.fetch()).rejects.toThrow(GitReadError)
    expect(existsSync(join(root, 'flaky-cache'))).toBe(false)
    await expect(reader(dir, 'new-cache')).rejects.toThrow('git fetch failed')
    expect(existsSync(join(root, 'new-cache'))).toBe(false)
  })

  it('rebuilds the cache after a failed object read', async () => {
    const dir = newRepo('damaged')
    write('a.md', 'a\n', dir)
    commit('a', dir)
    const r = await reader(dir, 'damaged-cache')
    const sha = gitIn(dir)('rev-parse', 'HEAD:a.md')
    const object = join(root, 'damaged-cache', 'objects', sha.slice(0, 2), sha.slice(2))
    chmodSync(object, 0o600)
    writeFileSync(object, '')
    await expect(r.readFile('main', 'a.md')).rejects.toThrow(GitReadError)
    await r.fetch()
    expect((await r.readFile('main', 'a.md'))!.content.toString()).toBe('a\n')
  })

  it('reports a damaged branch tip as a damaged cache, not a deleted branch', async () => {
    const dir = newRepo('bad-tip')
    write('a.md', 'a\n', dir)
    const sha = commit('a', dir)
    const r = await reader(dir, 'bad-tip-cache')
    rmSync(join(root, 'bad-tip-cache', 'objects', sha.slice(0, 2), sha.slice(2)))
    for (let i = 0; i < 2; i++) await expect(r.readFile('main', 'a.md')).rejects.toMatchObject({ code: 'git-failed' })
    await r.fetch()
    expect(await r.readFile('main', 'a.md')).not.toBeNull()
    writeFileSync(join(root, 'bad-tip-cache', 'refs', 'heads', 'main'), '')
    await expect(r.readFile('main', 'a.md')).rejects.toMatchObject({ code: 'git-failed' })
    await r.fetch()
    expect(await r.readFile('main', 'a.md')).not.toBeNull()
  })

  it('prunes branches and dropped commits, and bounds the cache size', async () => {
    const dir = newRepo('pruned'), g = gitIn(dir)
    write('a.md', 'a\n', dir)
    commit('a', dir)
    g('checkout', '-qb', 'temp')
    write('b.md', 'b\n', dir)
    const dropped = commit('b', dir)
    const r = await reader(dir, 'pruned-cache', { gcLooseObjects: 0, gcPacks: 0 })
    expect(await r.listFiles(dropped, 'b.md')).toHaveLength(1)
    g('checkout', '-q', 'main')
    g('branch', '-qD', 'temp')
    await r.fetch()
    for (const ref of ['temp', dropped]) await expect(r.listFiles(ref, 'b.md')).rejects.toMatchObject({ code: 'ref-not-found' })

    await expect(reader(dir, 'pruned-cache', { cacheBytes: 0 })).rejects.toMatchObject({ code: 'too-large' })
    expect(existsSync(join(root, 'pruned-cache'))).toBe(false)
  })

  it('shares one fetch between concurrent callers of a dir', async () => {
    const a = gitReader(join(root, 'shared'), { url: repo }).fetch()
    const b = gitReader(join(root, 'shared'), { url: repo }).fetch()
    expect(b).toBe(a)
    await a
    const next = gitReader(join(root, 'shared'), { url: repo }).fetch()
    expect(next).not.toBe(a)
    await next
  })
})

describe('the deploy key', () => {
  const url = 'ssh://git@example.com/o/repo.git'
  const knownHosts = 'example.com ssh-ed25519 AAAA\n'

  /** `git` and `ssh` shims on PATH that log argv and env; `ssh` then runs `script`. */
  const shims = (name: string, script: string) => {
    const bin = join(root, `${name}-bin`), log = join(root, `${name}.log`)
    // A space in the temp dir: ssh must still find the pinned known_hosts.
    const tmp = join(root, `${name} tmp`)
    mkdirSync(bin)
    mkdirSync(tmp)
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const record = `#!/bin/sh\n{ printf '%s\\n' "$0 $*"; env; } >> '${log}'\n`
    writeFileSync(join(bin, 'git'), `${record}exec '${realGit}' "$@"\n`)
    writeFileSync(join(bin, 'ssh'), record + script.replaceAll('REAL_GIT', `'${realGit}'`))
    for (const f of ['git', 'ssh']) chmodSync(join(bin, f), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    vi.stubEnv('TMPDIR', tmp)
    return { log, tmp }
  }

  it('reaches ssh only as a short-lived 0600 file: never argv, env, errors or logs', async () => {
    const seen = join(root, 'seen.log'), pinned = join(root, 'pinned')
    // $4 is the key file: note its mode, path and first line, copy known_hosts, then act as the remote.
    const { log, tmp } = shims('leak', `{ ls -l "$4" | cut -c1-10; echo "$4"; head -1 "$4"; } > '${seen}'\n`
      + `for a in "$@"; do case "$a" in UserKnownHostsFile=*) f=\${a#*=\\"}; cp "\${f%\\"}" '${pinned}';; esac; done\n`
      + `[ -f '${root}/deny' ] && { echo 'Permission denied' >&2; exit 255; }\nexec REAL_GIT upload-pack '${repo}'\n`)
    const stale = join(tmp, 'orion-ssh-stale'), live = join(tmp, 'orion-ssh-live')
    mkdirSync(stale)
    mkdirSync(live)
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(stale, old, old)
    vi.stubEnv('ORION_CANARY', 'canary-value')
    const logs = (['log', 'warn', 'error'] as const).map(m => vi.spyOn(console, m))
    const { privateKey } = generateSshDeployKey('test')
    const r = gitReader(join(root, 'ssh-cache'), { url, ssh: { privateKey, knownHosts } })

    await r.fetch()
    expect(await r.readFile('main', 'specs/001-new/spec.md')).not.toBeNull()
    expect([existsSync(stale), existsSync(live)]).toEqual([false, true])
    writeFileSync(join(root, 'deny'), '')
    const error = await r.fetch().then(() => null, (e: Error) => e)
    expect(error!.message).toContain('Permission denied')
    expect(await r.readFile('main', 'specs/001-new/spec.md')).not.toBeNull()

    const calls = readFileSync(log, 'utf8')
    const [mode, keyPath, header] = readFileSync(seen, 'utf8').split('\n')
    expect([mode, header]).toEqual(['-rw-------', '-----BEGIN OPENSSH PRIVATE KEY-----'])
    expect(existsSync(keyPath)).toBe(false)
    const keyDir = join(keyPath, '..')
    expect(calls).toContain(`-F /dev/null -i ${keyDir}/key -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes`
      + ` -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${keyDir}/known_hosts" -o GlobalKnownHostsFile=/dev/null`
      + ' -o ConnectTimeout=10 -o ServerAliveInterval=10 -o SendEnv=GIT_PROTOCOL git@example.com')
    expect(readFileSync(pinned, 'utf8')).toBe(knownHosts)
    expect(calls).toContain('GIT_ALLOW_PROTOCOL=ssh')
    expect(calls).not.toContain('canary-value')
    const secret = privateKey.split('\n').slice(2, -2)
    expect(secret.length).toBeGreaterThan(2)
    for (const text of [calls, String(error), JSON.stringify(logs.flatMap(s => s.mock.calls))]) {
      for (const line of secret) expect(text).not.toContain(line)
      expect(text).not.toContain('PRIVATE KEY')
    }
  })

  it('refuses a remote with no pinned host key before writing the key', async () => {
    const { log } = shims('blank', 'exit 1\n')
    const r = gitReader(join(root, 'blank-cache'), { url, ssh: { privateKey: 'unused', knownHosts: ' \n' } })
    await expect(r.fetch()).rejects.toMatchObject({ code: 'invalid-input', message: 'no pinned host key for this remote' })
    expect(existsSync(log)).toBe(false)
  })

  it('kills ssh along with git when a fetch times out', async () => {
    const pidFile = join(root, 'ssh.pid')
    shims('hang', `echo $$ > '${pidFile}'\nexec sleep 30\n`)
    const r = gitReader(join(root, 'hang-cache'), { url, ssh: { privateKey: 'unused', knownHosts } }, { fetchMs: 1000 })
    await expect(r.fetch()).rejects.toMatchObject({ code: 'timeout', message: 'git fetch failed: timed out' })
    const pid = readFileSync(pidFile, 'utf8').trim()
    // Gone, or a zombie not yet reaped by init.
    const running = () => {
      try { return !execFileSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).startsWith('Z') } catch { return false }
    }
    await vi.waitFor(() => expect(running()).toBe(false))
  })
})
