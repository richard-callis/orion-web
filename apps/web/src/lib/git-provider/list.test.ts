import { describe, it, expect, vi, afterEach } from 'vitest'
import { GiteaGitProvider } from './gitea-provider'
import { GitHubGitProvider } from './github-provider'
import { GitLabGitProvider } from './gitlab-provider'
import { GitListUnsupportedError, GitProviderHttpError } from './errors'
import { MAX_LIST_PAGES } from './list'

const gitea = new GiteaGitProvider({ url: 'http://gitea:3000', publicUrl: 'https://git.example.com', token: 'SECRET' })
const github = new GitHubGitProvider({ token: 'SECRET' })

const NEXT = { link: '<http://elsewhere.example.com/?page=9>; rel="next"' }
const reply = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  new Response(JSON.stringify(body), { status, headers })

function fake(responder: (url: URL) => Response) {
  const mock = vi.fn(async (url: string, _init?: RequestInit) => responder(new URL(url)))
  vi.stubGlobal('fetch', mock)
  return { mock, urls: () => mock.mock.calls.map(c => new URL(c[0])) }
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const pr = (number: number, updated_at: string, extra: object = {}) => ({
  number, updated_at, created_at: updated_at, title: `pr ${number}`, body: null, state: 'closed',
  html_url: `http://gitea:3000/o/r/pulls/${number}`, head: { ref: 'b', sha: 'abc' }, base: { ref: 'main' },
  user: { login: 'bot' }, merge_commit_sha: 'mmm', ...extra,
})
const commit = (sha: string) => ({
  sha, html_url: '', author: null, parents: [{ sha: 'p' }],
  commit: { message: 'm', author: { name: 'Dev' }, committer: { date: '2026-01-01T00:00:00Z' } },
})

describe('pagination', () => {
  it('counts pages itself and sends the token only as a header to the configured host', async () => {
    const { mock, urls } = fake(u => u.searchParams.get('page') === '1' ? reply([commit('a')], NEXT) : reply([commit('b')]))
    const res = await gitea.listCommits('o', 'r', 'main')
    expect(res.items.map(c => c.sha)).toEqual(['a', 'b'])
    expect(res.items[0]).toMatchObject({ author: 'Dev', parents: ['p'], committedAt: '2026-01-01T00:00:00Z' })
    expect(res.nextPage).toBeUndefined()
    expect(urls().map(u => [u.host, u.pathname, u.searchParams.get('page')])).toEqual([
      ['gitea:3000', '/api/v1/repos/o/r/commits', '1'],
      ['gitea:3000', '/api/v1/repos/o/r/commits', '2'],
    ])
    expect(urls().join()).not.toContain('SECRET')
    expect(mock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'token SECRET' })
  })

  it('stops at the page bound and resumes from nextPage', async () => {
    const { mock } = fake(() => reply([commit('a')], NEXT))
    expect((await github.listPRCommits('o', 'r', 1, { maxPages: 2 })).nextPage).toBe(3)
    expect((await github.listPRCommits('o', 'r', 1, { page: 3, maxPages: 999 })).nextPage).toBe(3 + MAX_LIST_PAGES)
    expect(mock).toHaveBeenCalledTimes(2 + MAX_LIST_PAGES)
  })

  it('uses the total where Gitea sends no Link, and normalizes reviews', async () => {
    const review = (id: number, state: string, extra = {}) =>
      ({ id, state, user: null, body: 'text', commit_id: 'c', submitted_at: 't', ...extra })
    const pages = [
      [review(1, 'APPROVED', { dismissed: true }), review(2, 'REQUEST_CHANGES')],
      [review(3, 'PENDING'), review(4, 'COMMENT')],
    ]
    const { mock } = fake(u => reply(pages[Number(u.searchParams.get('page')) - 1], { 'x-total-count': '4' }))
    const res = await gitea.listReviews('o', 'r', 1)
    expect(res.items.map(r => [r.id, r.state])).toEqual([[1, 'dismissed'], [2, 'changes_requested'], [4, 'commented']])
    expect(mock).toHaveBeenCalledTimes(2)
  })

  it('stops on a last page that still has a Link header', async () => {
    const { mock } = fake(() => reply([commit('a')], { link: '<http://x.example.com/?page=1>; rel="first"', 'x-total-count': '999' }))
    expect((await github.listPRCommits('o', 'r', 1)).nextPage).toBeUndefined()
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('stops at an empty page even if the total says more', async () => {
    const approved = { id: 1, state: 'APPROVED', user: null, body: '', commit_id: 'c', submitted_at: 't' }
    const { mock } = fake(u => reply(
      Array(Math.max(0, 3 - Number(u.searchParams.get('page')))).fill(approved), { 'x-total-count': '3' }))
    const res = await gitea.listReviews('o', 'r', 1)
    expect(res.items).toHaveLength(3)
    expect(res.nextPage).toBeUndefined()
    expect(mock).toHaveBeenCalledTimes(3)
  })

  it('raises page and maxPages to at least 1', async () => {
    const { urls } = fake(() => reply([commit('a')], NEXT))
    expect((await github.listPRCommits('o', 'r', 1, { page: 0, maxPages: 0 })).nextPage).toBe(2)
    expect(urls().map(u => u.searchParams.get('page'))).toEqual(['1'])
  })

  it.each([{ page: NaN }, { maxPages: NaN }, { page: 1.5 }])('rejects %o', async opts => {
    const { mock } = fake(() => reply([]))
    await expect(github.listPRs('o', 'r', opts)).rejects.toThrow('page and maxPages must be integers')
    expect(mock).not.toHaveBeenCalled()
  })
})

describe('requests', () => {
  const since = new Date('2026-03-01T00:00:00Z')
  const giteaSize = { limit: '50', stat: 'false', verification: 'false', files: 'false', page: '1' }
  const githubSize = { per_page: '100', page: '1' }

  it.each([
    ['Gitea', gitea, '/api/v1', giteaSize, { sort: 'recentupdate' }, 'token SECRET'],
    ['GitHub', github, '', githubSize, { sort: 'updated', direction: 'desc' }, 'Bearer SECRET'],
  ])('%s: path, query, token header and timeout of every method', async (_, provider, root, size, sort, auth) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const { mock, urls } = fake(() => reply([]))
    await provider.listPRs('o', 'r')
    await provider.listReviews('o', 'r', 7)
    await provider.listCommitStatuses('o', 'r', 'abc')
    await provider.listCommits('o', 'r', 'main', { since })
    await provider.listPRCommits('o', 'r', 7)
    const base = `${root}/repos/o/r`
    expect(urls().map(u => [u.pathname, Object.fromEntries(u.searchParams)])).toEqual([
      [`${base}/pulls`, { state: 'all', ...sort, ...size }],
      [`${base}/pulls/7/reviews`, size],
      [`${base}/commits/abc/statuses`, size],
      [`${base}/commits`, { sha: 'refs/heads/main', since: since.toISOString(), ...size }],
      [`${base}/pulls/7/commits`, size],
    ])
    for (const [, init] of mock.mock.calls) {
      expect(init?.headers).toMatchObject({ Authorization: auth })
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
    expect(timeout.mock.calls).toEqual(Array(5).fill([30_000]))
  })

  it('encodes owner and repo', async () => {
    const { urls } = fake(() => reply([]))
    await github.listPRs('a/b?c', 'd#e')
    expect(urls()[0].pathname).toBe('/repos/a%2Fb%3Fc/d%23e/pulls')
  })
})

describe('mapping', () => {
  const providers = [['Gitea', gitea, 'https://git.example.com'], ['GitHub', github, 'http://gitea:3000']] as const

  it.each(providers)('%s: every field of each type', async (_, provider, web) => {
    fake(() => reply([{
      number: 5, title: 'T', body: 'B', state: 'closed', html_url: 'http://gitea:3000/x', merged: true,
      merged_at: 'm', merge_commit_sha: 'mc', head: { ref: 'feat', sha: 'h' }, base: { ref: 'main' },
      user: null, created_at: 'c', updated_at: 'u', closed_at: 'x',
    }]))
    expect((await provider.listPRs('o', 'r')).items).toEqual([{
      number: 5, title: 'T', body: 'B', state: 'merged', merged: true, mergedAt: 'm', htmlUrl: `${web}/x`,
      headBranch: 'feat', baseBranch: 'main', author: '', headSha: 'h', mergeCommitSha: 'mc',
      createdAt: 'c', updatedAt: 'u', closedAt: 'x',
    }])

    fake(() => reply([{ id: 1, user: null, state: 'APPROVED', body: null, commit_id: null, submitted_at: 's' }]))
    expect((await provider.listReviews('o', 'r', 5)).items).toEqual(
      [{ id: 1, author: '', state: 'approved', body: '', commitSha: '', submittedAt: 's' }])

    fake(() => reply([{ id: 2, context: 'ci', description: 'd', target_url: 't', status: 'success', created_at: 'c', updated_at: 'u' }]))
    expect((await provider.listCommitStatuses('o', 'r', 'h')).items).toEqual(
      [{ id: 2, context: 'ci', state: 'success', description: 'd', targetUrl: 't', createdAt: 'c', updatedAt: 'u' }])

    fake(() => reply([
      { sha: 's', html_url: 'http://gitea:3000/y', author: { login: 'bot' }, parents: [{ sha: 'p' }], commit: { message: 'msg', committer: { date: 'd' } } },
      { sha: 't', html_url: '', author: null, commit: { message: 'msg' } },
    ]))
    expect((await provider.listPRCommits('o', 'r', 5)).items).toStrictEqual([
      { sha: 's', message: 'msg', author: 'bot', committedAt: 'd', parents: ['p'], htmlUrl: `${web}/y` },
      { sha: 't', message: 'msg', author: '', committedAt: undefined, parents: [], htmlUrl: '' },
    ])
  })

  it('maps the GitHub review states and drops drafts', async () => {
    fake(() => reply(['CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].map(
      (state, id) => ({ id, state, user: null, body: '', commit_id: 'c', submitted_at: 't' }))))
    const res = await github.listReviews('o', 'r', 1)
    expect(res.items.map(r => r.state)).toEqual(['changes_requested', 'commented', 'dismissed'])
  })

  it('keeps the branch name of a pull request whose branch was deleted', async () => {
    fake(() => reply([pr(1, '2026-01-01T00:00:00Z', { head: { ref: 'refs/pull/1/head', label: 'feat/x', sha: 'abc' } })]))
    expect((await gitea.listPRs('o', 'r')).items[0].headBranch).toBe('feat/x')
  })

  it('keeps the host in Gitea links when the public URL is empty', async () => {
    fake(() => reply([pr(1, '2026-01-01T00:00:00Z')]))
    const bare = new GiteaGitProvider({ url: 'http://gitea:3000', publicUrl: '', token: 'SECRET' })
    expect((await bare.listPRs('o', 'r')).items[0].htmlUrl).toBe('http://gitea:3000/o/r/pulls/1')
  })
})

describe('since', () => {
  it('stops at the first pull request updated before it', async () => {
    const { mock, urls } = fake(() => reply([
      pr(3, '2026-03-02T00:00:00Z', { merged_at: '2026-03-02T00:00:00Z' }), // no `merged` flag, as GitHub lists
      pr(2, '2026-03-01T00:00:00Z'),
      pr(1, '2026-02-01T00:00:00Z'),
    ], NEXT))
    const res = await github.listPRs('o', 'r', { since: new Date('2026-03-01T00:00:00Z') })
    expect(res).toMatchObject({ items: [
      { number: 3, state: 'merged', merged: true, mergeCommitSha: 'mmm', body: '' },
      { number: 2, state: 'closed', merged: false, mergeCommitSha: undefined, headSha: 'abc' },
    ] })
    expect(res.nextPage).toBeUndefined()
    expect(mock).toHaveBeenCalledTimes(1)
    expect(Object.fromEntries(urls()[0].searchParams)).toMatchObject({ state: 'all', sort: 'updated', direction: 'desc' })
  })

  it('compares whole seconds, as updated_at has no more', async () => {
    fake(() => reply([pr(2, '2026-03-01T00:00:05Z'), pr(1, '2026-03-01T00:00:04Z')]))
    const res = await gitea.listPRs('o', 'r', { since: new Date('2026-03-01T00:00:05.300Z') })
    expect(res.items.map(p => p.number)).toEqual([2])
  })

  it('passes it to the commit API, and rewrites Gitea links to the public URL', async () => {
    const { urls } = fake(u => reply(u.pathname.endsWith('/pulls') ? [pr(1, '2026-01-01T00:00:00Z')] : []))
    await gitea.listCommits('o', 'r', 'main', { since: new Date('2026-03-01T00:00:00Z') })
    const res = await gitea.listPRs('o', 'r')
    expect(urls()[0].searchParams.get('since')).toBe('2026-03-01T00:00:00.000Z')
    expect(res.items[0].htmlUrl).toBe('https://git.example.com/o/r/pulls/1')
  })
})

describe('commit statuses', () => {
  it.each([[gitea, { status: 'success' }], [github, { state: 'success' }]])('reads the state (%#)', async (provider, field) => {
    fake(() => reply([{ id: 1, context: 'ci', description: null, target_url: null, ...field }]))
    const res = await provider.listCommitStatuses('o', 'r', 'abc')
    expect(res.items).toMatchObject([{ context: 'ci', state: 'success', description: '' }])
  })
})

describe('errors', () => {
  const failure = () => github.listPRs('o', 'r').then(() => { throw new Error('resolved') }, (e: Error) => e)
  const label = 'GitHub GET /repos/o/r/pulls (page 1)'
  const network = (code: string) => Object.assign(new TypeError('bad URL http://u:SECRET@h'), { cause: { code } })

  it('reports the status without the response body or token', async () => {
    fake(() => reply({ message: 'echo SECRET' }, {}, 403))
    const err = await failure()
    expect(err).toBeInstanceOf(GitProviderHttpError)
    expect(err).toMatchObject({ status: 403, message: `${label} → 403`, retryAt: undefined })
  })

  it('ignores the rate limit reset while requests remain', async () => {
    fake(() => reply({}, { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': '2000' }, 403))
    expect(await failure()).toMatchObject({ status: 403, retryAt: undefined })
  })

  it.each([
    [429, { 'retry-after': '60' }, 1_060_000],
    [429, { 'retry-after': 'Thu, 01 Jan 1970 00:30:00 GMT' }, 1_800_000],
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '2000' }, 2_000_000],
  ])('says when a %i rate limit lifts (%#)', async (status, headers: Record<string, string>, at) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    fake(() => reply({}, headers, status))
    expect(await failure()).toMatchObject({ status, retryAt: new Date(at) })
  })

  it('returns an empty list for an empty repository, and names the branch on other failures', async () => {
    fake(() => reply({ message: 'Git Repository is empty.' }, {}, 409))
    expect(await gitea.listCommits('o', 'r', 'main')).toEqual({ items: [] })
    fake(() => reply({}, {}, 404))
    await expect(gitea.listCommits('o', 'r', 'gone')).rejects.toMatchObject(
      { status: 404, message: 'Gitea GET /repos/o/r/commits (page 1, refs/heads/gone) → 404' })
  })

  it.each([
    [new DOMException('x', 'TimeoutError'), 'timed out'],
    [network('ECONNREFUSED'), 'ECONNREFUSED'],
    [new TypeError('bad URL http://u:SECRET@h'), 'request failed'],
  ])('says why a request failed without quoting it (%#)', async (cause, why) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(cause))
    expect((await failure()).message).toBe(`${label}: ${why}`)
  })

  it('tells a body cut off mid-read from one that is not a list', async () => {
    fake(() => new Response(new ReadableStream({ start: c => c.error(network('UND_ERR_SOCKET')) })))
    expect((await failure()).message).toBe(`${label}: UND_ERR_SOCKET`)
    for (const body of ['{"message":"x"}', '<html>']) {
      fake(() => new Response(body))
      expect((await failure()).message).toBe(`${label}: response is not a list`)
    }
  })

  it('refuses path traversal without calling the API', async () => {
    const { mock } = fake(() => reply([]))
    await expect(gitea.listCommits('..', 'r', 'main')).rejects.toThrow('Invalid repository path segment')
    expect(mock).not.toHaveBeenCalled()
  })

  it.each(['listPRs', 'listReviews', 'listCommitStatuses', 'listCommits', 'listPRCommits'] as const)(
    'says GitLab does not support %s', async method => {
      const gitlab = new GitLabGitProvider({ url: 'https://gitlab.example.com', token: 'SECRET' })
      await expect(gitlab[method]()).rejects.toThrow(GitListUnsupportedError)
    })
})
