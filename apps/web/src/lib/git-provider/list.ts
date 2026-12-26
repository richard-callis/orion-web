/**
 * Paged, read-only list calls shared by Gitea and GitHub, whose REST shapes nearly match.
 * Titles, bodies and commit messages are untrusted: they are returned as data only.
 */
import { GitProviderHttpError } from './errors'
import type { GitPR } from './index'

export const MAX_LIST_PAGES = 10

export interface ListOptions {
  /** First page to read; pass a result's nextPage to continue */
  page?: number
  /** Pages to read in this call: 1 to MAX_LIST_PAGES (the default) */
  maxPages?: number
}
export interface SinceOptions extends ListOptions { since?: Date }
export interface ListResult<T> {
  /** Pages can overlap when the repo changes between reads: upsert by id */
  items: T[]
  /** Set when the page bound was reached with more to read: the list is incomplete */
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
export interface GitCommit {
  sha: string
  message: string
  author: string
  committedAt: string
  parents: string[]
  htmlUrl: string
}

export interface GitListMethods {
  /** All states, most recently updated first; `since` compares the update time */
  listPRs(owner: string, repo: string, opts?: SinceOptions): Promise<ListResult<GitPRSummary>>
  /** Newest first. `since` is the commit date, not the push time, so callers should overlap it */
  listCommits(owner: string, repo: string, branch: string, opts?: SinceOptions): Promise<ListResult<GitCommit>>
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

export class RestGitLists implements GitListMethods {
  constructor(private readonly cfg: ListConfig) {}

  async listPRs(owner: string, repo: string, opts: SinceOptions = {}) {
    const since = opts.since?.getTime()
    return this.list<RawPR, GitPRSummary>(`${repoPath(owner, repo)}/pulls`, { state: 'all', ...this.cfg.prSort }, opts, p => {
      // GitHub's list has merged_at but no `merged` flag
      const merged = p.merged || !!p.merged_at
      return {
        number: p.number, title: p.title, body: p.body ?? '',
        state: merged ? 'merged' : p.state, merged, mergedAt: p.merged_at ?? undefined,
        htmlUrl: this.web(p.html_url), headBranch: p.head.ref, baseBranch: p.base.ref,
        author: p.user?.login ?? '', headSha: p.head.sha,
        // On an unmerged PR this is only a test merge
        mergeCommitSha: (merged && p.merge_commit_sha) || undefined,
        createdAt: p.created_at, updatedAt: p.updated_at, closedAt: p.closed_at ?? undefined,
      }
    }, p => since !== undefined && Date.parse(p.updated_at) < since)
  }

  async listCommits(owner: string, repo: string, branch: string, opts: SinceOptions = {}) {
    const query: Record<string, string> = { sha: branch }
    if (opts.since) query.since = opts.since.toISOString()
    return this.list<RawCommit, GitCommit>(`${repoPath(owner, repo)}/commits`, query, opts, c => this.commit(c))
  }

  async listPRCommits(owner: string, repo: string, prNumber: number, opts: ListOptions = {}) {
    return this.list<RawCommit, GitCommit>(`${repoPath(owner, repo)}/pulls/${prNumber}/commits`, {}, opts, c => this.commit(c))
  }

  private commit(c: RawCommit): GitCommit {
    return {
      sha: c.sha, message: c.commit.message, author: c.author?.login ?? c.commit.author?.name ?? '',
      committedAt: c.commit.committer?.date ?? '', parents: (c.parents ?? []).map(p => p.sha),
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
    const label = `${this.cfg.name} GET ${path}`
    let res: Response
    try {
      res = await fetch(`${this.cfg.api}${path}?${new URLSearchParams(query)}`, {
        headers: this.cfg.headers,
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new Error(`${label}: request failed`) // the cause can quote the configured URL
    }
    // The body stays out of errors: it is untrusted and may echo the request
    if (!res.ok) throw new GitProviderHttpError(`${label} → ${res.status}`, res.status)
    const rows: unknown = await res.json().catch(() => null)
    if (!Array.isArray(rows)) throw new Error(`${label}: response is not a list`)
    // Link is read, never followed, so the token only goes to the configured host
    return { rows: rows as R[], hasNext: res.headers.get('link')?.includes('rel="next"') ?? false }
  }
}

/** Owner and repo can come from dispatcher data: "." and ".." would change the API path. */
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
  head: { ref: string; sha: string }; base: { ref: string }; user: User
  created_at: string; updated_at: string; closed_at?: string | null
}
interface RawCommit {
  sha: string; html_url: string; author: User; parents?: Array<{ sha: string }>
  commit: { message: string; author?: { name: string }; committer?: { date: string } }
}
