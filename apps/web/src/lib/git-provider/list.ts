/**
 * Paged, read-only list calls shared by Gitea and GitHub, whose REST shapes nearly match.
 * Titles, bodies, messages and review text are untrusted: they are returned as data only.
 */
import { GitProviderHttpError } from './errors'
import type { GitPR } from './index'

export const MAX_LIST_PAGES = 10

export interface ListOptions {
  /** First page to read; pass a result's nextPage to continue */
  page?: number
  /** Pages to read in this call: 1 to MAX_LIST_PAGES (the default).
   *  An error discards the pages read in this call; use 1 to save progress after each page. */
  maxPages?: number
}
export interface SinceOptions extends ListOptions { since?: Date }
export interface ListResult<T> {
  /** Pages can overlap or skip a row that changes between reads: upsert by id, and start the next `since` from before this read began */
  items: T[]
  /** Set when the page bound was reached and more may follow: pass it as `page` to go on. The next page can be empty (Gitea reviews) */
  nextPage?: number
}

export interface GitPRSummary extends GitPR {
  author: string
  headSha: string
  mergeCommitSha?: string
  createdAt: string
  updatedAt: string
  closedAt?: string
}
export interface GitReview {
  id: number
  author: string
  state: 'approved' | 'changes_requested' | 'commented' | 'dismissed'
  body: string
  commitSha: string
  submittedAt: string
}
export interface GitCommitStatus {
  id: number
  context: string
  state: string // pending | success | failure | error; Gitea also warning, skipped
  description: string
  targetUrl: string
  createdAt: string
  updatedAt: string
}
export interface GitCommit {
  sha: string
  message: string
  author: string
  committedAt?: string
  parents: string[]
  htmlUrl: string
}

export interface GitListMethods {
  /** All states, most recently updated first; `since` compares the update time. A new commit status does not count as an update.
   *  Gitea answers 404 for a missing repo, and also for one that is empty, a mirror, archived (newer versions) or has pull requests off or unreadable; check the repo before treating it as gone. */
  listPRs(owner: string, repo: string, opts?: SinceOptions): Promise<ListResult<GitPRSummary>>
  /** Submitted reviews. Neither API can filter them by time */
  listReviews(owner: string, repo: string, prNumber: number, opts?: ListOptions): Promise<ListResult<GitReview>>
  /** Commit statuses only (not GitHub check runs). Neither API can filter them by time */
  listCommitStatuses(owner: string, repo: string, sha: string, opts?: ListOptions): Promise<ListResult<GitCommitStatus>>
  /** Newest first. `since` is the committer date, not the push time, and one old-dated commit can hide newer ones below it.
   *  To find every push, omit `since` and page until a sha you already stored. Gitea before 1.25 ignores `since` and returns everything. */
  listCommits(owner: string, repo: string, branch: string, opts?: SinceOptions): Promise<ListResult<GitCommit>>
  /** Order differs by provider. GitHub lists at most 250 commits and does not set nextPage beyond that */
  listPRCommits(owner: string, repo: string, prNumber: number, opts?: ListOptions): Promise<ListResult<GitCommit>>
}

interface ListConfig {
  name: 'Gitea' | 'GitHub'
  api: string
  headers: Record<string, string>
  size: Record<string, string>
  prSort: Record<string, string>
  /** Rewrites web links, for a Gitea reached over an internal hostname */
  link?: (url: string) => string
}

const REVIEW_STATES: Record<string, GitReview['state']> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested', // GitHub
  REQUEST_CHANGES: 'changes_requested',   // Gitea
  COMMENTED: 'commented',                 // GitHub
  COMMENT: 'commented',                   // Gitea
  DISMISSED: 'dismissed',
}

export class RestGitLists implements GitListMethods {
  constructor(private readonly cfg: ListConfig) {}

  async listPRs(owner: string, repo: string, opts: SinceOptions = {}) {
    const since = opts.since && Math.floor(opts.since.getTime() / 1000) * 1000 // updated_at has whole seconds
    return this.list<RawPR, GitPRSummary>(`${repoPath(owner, repo)}/pulls`, { state: 'all', ...this.cfg.prSort }, opts, p => {
      // GitHub's list has merged_at but no `merged` flag
      const merged = p.merged || !!p.merged_at
      return {
        number: p.number, title: p.title, body: p.body ?? '',
        state: merged ? 'merged' : p.state, merged, mergedAt: p.merged_at ?? undefined,
        htmlUrl: this.web(p.html_url), baseBranch: p.base.ref,
        // Gitea replaces ref with refs/pull/N/head once the branch is deleted; label keeps the name
        headBranch: p.head.ref.startsWith('refs/pull/') && p.head.label ? p.head.label : p.head.ref,
        author: p.user?.login ?? '', headSha: p.head.sha,
        // On an unmerged PR this is only a test merge
        mergeCommitSha: (merged && p.merge_commit_sha) || undefined,
        createdAt: p.created_at, updatedAt: p.updated_at, closedAt: p.closed_at ?? undefined,
      }
    }, p => since !== undefined && Date.parse(p.updated_at) < since)
  }

  async listReviews(owner: string, repo: string, prNumber: number, opts: ListOptions = {}) {
    return this.list<RawReview, GitReview>(`${repoPath(owner, repo)}/pulls/${prNumber}/reviews`, {}, opts, r => {
      // Drafts and review requests are not reviews
      const state = REVIEW_STATES[r.state]
      if (!state) return null
      return {
        id: r.id, author: r.user?.login ?? '', state: r.dismissed ? 'dismissed' : state,
        body: r.body ?? '', commitSha: r.commit_id ?? '', submittedAt: r.submitted_at,
      }
    })
  }

  async listCommitStatuses(owner: string, repo: string, sha: string, opts: ListOptions = {}) {
    const path = `${repoPath(owner, repo)}/commits/${segment(sha)}/statuses`
    return this.list<RawStatus, GitCommitStatus>(path, {}, opts, s => ({
      id: s.id, context: s.context, state: s.state ?? s.status ?? '', description: s.description ?? '',
      targetUrl: s.target_url ?? '', createdAt: s.created_at, updatedAt: s.updated_at,
    }))
  }

  async listCommits(owner: string, repo: string, branch: string, opts: SinceOptions = {}) {
    const query: Record<string, string> = { sha: `refs/heads/${branch}` }
    if (opts.since) query.since = opts.since.toISOString()
    return this.list<RawCommit, GitCommit>(`${repoPath(owner, repo)}/commits`, query, opts, c => this.commit(c))
      .catch((e: unknown) => {
        if (e instanceof GitProviderHttpError && e.status === 409) return { items: [] } // empty repository
        throw e
      })
  }

  async listPRCommits(owner: string, repo: string, prNumber: number, opts: ListOptions = {}) {
    return this.list<RawCommit, GitCommit>(`${repoPath(owner, repo)}/pulls/${prNumber}/commits`, {}, opts, c => this.commit(c))
  }

  private commit(c: RawCommit): GitCommit {
    return {
      sha: c.sha, message: c.commit.message, author: c.author?.login ?? c.commit.author?.name ?? '',
      committedAt: c.commit.committer?.date, parents: (c.parents ?? []).map(p => p.sha),
      htmlUrl: this.web(c.html_url),
    }
  }

  private web(url: string): string {
    return this.cfg.link?.(url) ?? url
  }

  private async list<R, T>(
    path: string,
    query: Record<string, string>,
    opts: ListOptions,
    map: (raw: R) => T | null,
    isOld?: (raw: R) => boolean,
  ): Promise<ListResult<T>> {
    if (!Number.isInteger(opts.page ?? 1) || !Number.isInteger(opts.maxPages ?? 1)) {
      throw new Error('page and maxPages must be integers')
    }
    let page = Math.max(1, opts.page ?? 1)
    const end = page + Math.max(1, Math.min(opts.maxPages ?? MAX_LIST_PAGES, MAX_LIST_PAGES))
    const items: T[] = []
    for (; page < end; page++) {
      const { rows, hasNext } = await this.getPage<R>(path, { ...query, ...this.cfg.size, page: String(page) })
      for (const raw of rows) {
        if (isOld?.(raw)) return { items } // sorted newest first, so the rest is older too
        const item = map(raw)
        if (item) items.push(item)
      }
      if (!hasNext) return { items }
    }
    return { items, nextPage: page }
  }

  private async getPage<R>(path: string, query: Record<string, string>): Promise<{ rows: R[]; hasNext: boolean }> {
    const label = `${this.cfg.name} GET ${path} (page ${query.page}${query.sha ? `, ${query.sha}` : ''})`
    // Never the message: it can quote the configured URL
    const failed = (e: unknown) => {
      const { name, cause } = e as { name?: string; cause?: { code?: unknown } }
      const why = name === 'TimeoutError' ? 'timed out' : typeof cause?.code === 'string' ? cause.code : 'request failed'
      return new Error(`${label}: ${why}`)
    }
    let res: Response
    try {
      res = await fetch(`${this.cfg.api}${path}?${new URLSearchParams(query)}`, {
        headers: this.cfg.headers,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (e) {
      throw failed(e)
    }
    // The body stays out of errors: it is untrusted and may echo the request
    if (!res.ok) throw new GitProviderHttpError(`${label} → ${res.status}`, res.status, retryAt(res.headers))
    const text = await res.text().catch((e: unknown) => { throw failed(e) })
    let rows: unknown
    try {
      rows = JSON.parse(text)
    } catch {
      rows = null
    }
    if (!Array.isArray(rows)) throw new Error(`${label}: response is not a list`)
    // Link is read, never followed, so the token only goes to the configured host.
    // Gitea sends no Link for reviews, only the total.
    const link = res.headers.get('link')
    const hasNext = link
      ? link.includes('rel="next"')
      : rows.length > 0 && Number(query.page) * rows.length < Number(res.headers.get('x-total-count'))
    return { rows: rows as R[], hasNext }
  }
}

/** When a rate limit lifts, if the response says */
function retryAt(headers: Headers): Date | undefined {
  const after = headers.get('retry-after')
  const reset = headers.get('x-ratelimit-remaining') === '0' ? headers.get('x-ratelimit-reset') : null
  const ms = after
    ? (/^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after))
    : reset ? Number(reset) * 1000 : NaN
  return Number.isFinite(ms) ? new Date(ms) : undefined
}

/** Owner, repo and sha can come from dispatcher data: "." and ".." would change the API path. */
function segment(value: string): string {
  if (!value || value === '.' || value === '..') throw new Error('Invalid repository path segment')
  return encodeURIComponent(value)
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${segment(owner)}/${segment(repo)}`
}

type User = { login: string } | null
interface RawPR {
  number: number; title: string; body: string | null; state: 'open' | 'closed'; html_url: string
  merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null
  head: { ref: string; label?: string; sha: string }; base: { ref: string }; user: User
  created_at: string; updated_at: string; closed_at?: string | null
}
interface RawReview {
  id: number; user: User; state: string; dismissed?: boolean; body: string | null
  commit_id: string | null; submitted_at: string
}
interface RawStatus {
  id: number; context: string; state?: string; status?: string // Gitea calls it `status`
  description: string | null; target_url: string | null; created_at: string; updated_at: string
}
interface RawCommit {
  sha: string; html_url: string; author: User; parents?: Array<{ sha: string }>
  commit: { message: string; author?: { name: string }; committer?: { date: string } }
}
