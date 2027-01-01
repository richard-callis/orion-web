/** Factory overview: loading, empty, error, waiting wording, links, and the Factory menu entry. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any, role: 'admin' }))
vi.mock('swr', () => ({ default: (key: string | null) => (key === '/api/specs' ? h.swr : {}) }))
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { role: h.role } } }) }))
vi.mock('next/navigation', () => ({ usePathname: () => '/factory' }))
vi.mock('@/hooks/usePendingTools', () => ({ usePendingTools: () => ({ count: 0 }) }))
vi.mock('@/hooks/useSecurityAlerts', () => ({ useUnackAlertCount: () => 0 }))

import { FactoryOverview } from './FactoryOverview'
import { Sidebar } from '@/components/layout/Sidebar'

const render = (over: Partial<ComponentProps<typeof FactoryOverview>> = {}) =>
  renderToStaticMarkup(createElement(FactoryOverview, { factoryOff: false, gitOrigin: 'https://git.example.com', ...over }))
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const feature = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `Feature ${id}`, repo: 'example/app', status: 'in progress', stages: { spec: 'approved', plan: 'approved', tasks: 'approved' },
  runningStage: null, slices: { merged: 0, running: 0, total: 0 }, spendUsd: 0, prLinks: [], waitingForOwner: null, ...over,
})
const load = (...specs: ReturnType<typeof feature>[]) => { h.swr.data = { specs, total: specs.length } }
const pr = (n: number) => `https://git.example.com/pr/${n}`

beforeEach(() => { h.role = 'admin'; h.swr = { data: undefined, error: undefined, isLoading: false, mutate: vi.fn() } })

describe('FactoryOverview', () => {
  it('shows skeleton rows while loading', () => {
    h.swr.isLoading = true
    expect(render()).toContain('skeleton-row')
  })

  it('says nothing is being built, and that the factory is off only when it is', () => {
    load()
    expect(render()).toContain('Nothing is being built yet')
    expect(render()).not.toContain('The factory is off')
    expect(render({ factoryOff: true })).toContain('The factory is off.')
  })

  it('offers Try again on error and keeps the last data', () => {
    h.swr.error = new Error('boom')
    expect(render()).toContain('Could not load the factory.')
    load(feature('a'))
    const html = render()
    expect(html).toContain('Try again')
    expect(html).toContain('showing the last data')
    expect(html).toContain('Feature a')
  })

  it('asks in plain words, never in factory jargon', () => {
    load(feature('a'))
    expect(text(render())).toMatch(/Nothing needs you.*Nothing is running right now/)
    load(
      feature('a', { waitingForOwner: { kind: 'approve', stage: 'spec' } }),
      feature('b', { waitingForOwner: { kind: 'approve', stage: 'tasks' } }),
      feature('c', { waitingForOwner: { kind: 'merge', url: pr(3) } }),
      feature('d', { waitingForOwner: { kind: 'blocked' } }),
      feature('e', { waitingForOwner: { kind: 'answer_questions' }, slices: { merged: 1, running: 1, total: 3 } }),
      feature('f', { stages: { spec: 'approved', plan: 'running', tasks: null }, runningStage: 'plan', spendUsd: 3.5 }),
    )
    const shown = text(render())
    for (const words of ['5 things need you', 'Approve the description for Feature a', 'Approve the task list for Feature b',
      'Merge a pull request for Feature c', 'Feature d is blocked', 'Answer questions about Feature e',
      'writing code, 1 step', 'writing the plan', '1 of 3 steps done', '$3.50 spent', 'something is stuck until you look at it']) expect(shown).toContain(words)
    expect(shown).not.toMatch(/\b(specs?|repos?|stages?|slices?)\b/i)
  })

  it('links only to stored pull requests on the configured git host, opened safely', () => {
    load(
      feature('a', { waitingForOwner: { kind: 'approve', stage: 'plan', url: pr(1) } }),
      feature('b', { waitingForOwner: { kind: 'merge', url: pr(2) } }),
      feature('c', { waitingForOwner: { kind: 'merge', url: 'https://other.example.com/pr/9' } }),
      feature('d', { waitingForOwner: { kind: 'merge', url: 'javascript:alert(1)' } }),
      feature('e', { waitingForOwner: { kind: 'blocked' }, prLinks: [{ from: 'docs', url: pr(4) }] }),
      feature('f', { waitingForOwner: { kind: 'blocked', url: pr(6) }, slices: { merged: 0, running: 0, total: 2 } }),
    )
    const html = render()
    const links = [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1])
    expect(links.filter(l => !l.startsWith('/'))).toEqual([pr(1), pr(2), pr(6)])
    // Each needs-you item and each row opens its feature.
    for (const id of 'abcdef') expect(links.filter(l => l === `/factory/${id}`)).toHaveLength(2)
    expect([...html.matchAll(/aria-label="([^"]*new tab[^"]*)"/g)].map(m => m[1])).toEqual([
      'Read the plan: Feature a (opens in a new tab)',
      'Open pull request: Feature b (opens in a new tab)',
      'Open pull request: Feature f (opens in a new tab)',
    ])
    expect(html).toContain('rel="noopener noreferrer"')
    expect(text(html)).toContain('Read the plan')
    expect(text(html)).toContain('this pull request is ready to merge')
    expect(text(html)).toContain('something is stuck until you look at it')
    expect(render({ gitOrigin: null })).not.toContain('href="http')
  })

  /** The text of each feature row's status badge. */
  const badges = (html: string) => [...html.matchAll(/<span class="[^"]*justify-self-end[^"]*">([^<]*)<\/span>/g)].map(m => m[1])

  it('labels each feature in plain words: waiting, then unreadable, then paused, then running', () => {
    const invalid = { spec: 'approved', plan: 'invalid', tasks: null }
    const busy = { slices: { merged: 0, running: 1, total: 2 } }
    load(
      feature('a', { waitingForOwner: { kind: 'blocked' }, stages: invalid }),
      feature('b', { stages: invalid, status: 'paused', ...busy }),
      feature('c', { status: 'paused', ...busy }),
      feature('d', busy),
      feature('e', { status: 'requested' }),
      feature('f', { status: 'draft' }),
      feature('g', { status: 'clarified' }),
      feature('h', { status: 'planned' }),
      feature('i', { status: 'tasked' }),
      feature('j'),
      feature('k', { status: 'something new' }),
    )
    const html = render()
    expect(badges(html)).toEqual(['Needs you', 'Error', 'Paused', 'Running', 'Requested', 'Being planned', 'Being planned', 'Being planned', 'Ready to build', 'In progress', 'Open'])
    expect(html).toMatch(/<span class="[^"]*text-red-400[^"]*">Error</)
    // A paused feature's step that is still finishing stays listed as running.
    expect(text(html)).toContain('Running now 3')
  })

  it('draws one block per step, says when there are none or no cost, and how many are not shown', () => {
    load(feature('a', { slices: { merged: 1, running: 1, total: 3 } }), feature('b', { spendUsd: null }))
    h.swr.data.total = 3
    const html = render()
    const blocks = [...html.matchAll(/<span class="(flex-1 h-1\.5[^"]*)"/g)].map(m => m[1].match(/bg-[\w-]+/)![0])
    expect(blocks).toEqual(['bg-done', 'bg-accent', 'bg-border-visible'])
    expect(text(html)).toContain('No steps yet')
    expect(text(html)).toContain('No cost recorded')
    expect(text(html)).toContain('Showing 2 of 3 features')
  })
})

describe('Factory menu entry', () => {
  const menu = () => renderToStaticMarkup(createElement(Sidebar))

  it('shows admins the entry with the waiting count, and nobody else', () => {
    load(feature('a', { waitingForOwner: { kind: 'blocked' } }), feature('b'))
    expect(menu()).toMatch(/href="\/factory".*?bg-status-warning[^>]*>1</)
    expect([...menu().matchAll(/href="([^"]*)"/g)].map(m => m[1]).join(' ')).toContain('/agents /factory /security')
    h.role = 'user'
    expect(menu()).not.toContain('href="/factory"')
  })
})
