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
afterEach(() => vi.unstubAllGlobals())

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

  it('reports the status without the response body or token', async () => {
    fake(() => reply({ message: 'echo SECRET' }, {}, 403))
    const err = await failure()
    expect(err).toBeInstanceOf(GitProviderHttpError)
    expect(err).toMatchObject({ status: 403, message: 'GitHub GET /repos/o/r/pulls → 403' })
  })

  it('hides network error details and rejects a response that is not a list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('bad URL http://u:SECRET@h')))
    expect((await failure()).message).toBe('GitHub GET /repos/o/r/pulls: request failed')
    fake(() => reply({ message: 'x' }))
    expect((await failure()).message).toBe('GitHub GET /repos/o/r/pulls: response is not a list')
  })

  it('refuses path traversal without calling the API', async () => {
    const { mock } = fake(() => reply([]))
    await expect(gitea.listCommits('..', 'r', 'main')).rejects.toThrow('Invalid repository path segment')
    expect(mock).not.toHaveBeenCalled()
  })

  it('says GitLab is not supported', async () => {
    const gitlab = new GitLabGitProvider({ url: 'https://gitlab.example.com', token: 'SECRET' })
    await expect(gitlab.listPRs()).rejects.toThrow(GitListUnsupportedError)
  })
})
