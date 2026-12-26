/**
 * SK-W6a. Real git on temporary repos. The key test puts recording `git` and `ssh` shims
 * on PATH; `ssh` serves the fixture with git-upload-pack instead of connecting.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { generateSshDeployKey } from '@/lib/git-provider/scoped-credentials'
import { assertSlug, gitReader, LIMITS } from './git-reader'

let root: string, repo: string, renameSha: string
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
const write = (path: string, text: string) => {
  mkdirSync(join(repo, path, '..'), { recursive: true })
  writeFileSync(join(repo, path), text)
}
const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD') }
const body = Array.from({ length: 20 }, (_, i) => `requirement ${i}`).join('\n') + '\n'

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'spec-reader-test-'))
  repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  git('config', 'user.email', 'dev@example.com')
  git('config', 'user.name', 'dev')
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

const reader = async () => {
  const r = gitReader(join(root, 'cache'), { url: repo })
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
    await expect(r.readFile('main', 'specs/001-new/big.md')).rejects.toThrow('file too large')
  })

  it('follows a moved file through its history', async () => {
    const history = await (await reader()).history('main', 'specs/001-new/spec.md', { follow: true })
    expect(history.map(c => c.changes[0].status)).toEqual(['M', 'R', 'A'])
    expect(history[1]).toMatchObject({ sha: renameSha, changes: [{ from: 'specs/001-old/spec.md', path: 'specs/001-new/spec.md' }] })
    expect(history[0].changes[0].blobSha).toBe(git('rev-parse', 'HEAD:specs/001-new/spec.md'))
    expect(await (await reader()).history('main', 'specs', { limit: 1 })).toHaveLength(1)
  })

  it('refuses hostile refs and paths, and treats pathspec magic literally', async () => {
    const r = await reader()
    for (const ref of ['--upload-pack=x', '-h', 'main..x', 'main~1', 'main^', 'main:specs', 'a b', '@{-1}', 'x.lock', '']) {
      await expect(r.listFiles(ref, 'specs'), ref).rejects.toThrow('invalid ref')
    }
    for (const path of ['--output=/tmp/x', '-p', '../x', '/etc/passwd', 'a//b', ':(top)x', 'a\nb', 'a\0b', '']) {
      await expect(r.history('main', path), path).rejects.toThrow('invalid path')
    }
    expect(await r.listFiles('main', 'specs/*')).toEqual([])
    for (const slug of ['-o/x', 'o/..', 'o/x/y', 'o x/y', 'o/x;id', 'ssh://h/x']) {
      expect(() => assertSlug(slug), slug).toThrow('invalid repo name')
    }
  })
})

describe('the deploy key', () => {
  it('reaches ssh only as a short-lived 0600 file: never argv, env, errors or logs', async () => {
    const bin = join(root, 'bin'), log = join(root, 'calls.log'), seen = join(root, 'seen.log')
    mkdirSync(bin)
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const record = `#!/bin/sh\n{ printf '%s\\n' "$0 $*"; env; } >> '${log}'\n`
    writeFileSync(join(bin, 'git'), `${record}exec '${realGit}' "$@"\n`)
    // $4 is the key file: note its mode, path and first line, then act as the remote.
    writeFileSync(join(bin, 'ssh'), `${record}stat -c '%a %n' "$4" > '${seen}'\nhead -1 "$4" >> '${seen}'\n`
      + `[ -f '${root}/deny' ] && { echo 'Permission denied' >&2; exit 255; }\nexec '${realGit}' upload-pack '${repo}'\n`)
    for (const f of ['git', 'ssh']) chmodSync(join(bin, f), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    const logs = (['log', 'warn', 'error'] as const).map(m => vi.spyOn(console, m))
    const { privateKey } = generateSshDeployKey('test')
    const r = gitReader(join(root, 'ssh-cache'), {
      url: 'ssh://git@example.com/o/repo.git', ssh: { privateKey, knownHosts: 'example.com ssh-ed25519 AAAA\n' },
    })
    try {
      await r.fetch()
      expect(await r.readFile('main', 'specs/001-new/spec.md')).not.toBeNull()
      writeFileSync(join(root, 'deny'), '')
      const error = await r.fetch().then(() => null, (e: Error) => e)
      expect(error!.message).toContain('Permission denied')

      const calls = readFileSync(log, 'utf8')
      expect(calls).toContain('StrictHostKeyChecking=yes')
      expect(calls).toContain('git@example.com')
      const [stat, header] = readFileSync(seen, 'utf8').split('\n')
      const [mode, keyPath] = stat.split(' ')
      expect([mode, header]).toEqual(['600', '-----BEGIN OPENSSH PRIVATE KEY-----'])
      expect(existsSync(keyPath)).toBe(false)
      for (const text of [calls, String(error), JSON.stringify(logs.flatMap(s => s.mock.calls))]) {
        expect(text).not.toContain(privateKey.split('\n')[1])
        expect(text).not.toContain('PRIVATE KEY')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
