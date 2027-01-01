/** Factory overview: loading, empty, error, waiting wording, links, and the Factory menu entries. Rendered server-side (no DOM env in this repo). */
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
  slices: { merged: 0, running: 0, total: 0 }, spendUsd: 0, prLinks: [], waitingForOwner: null, ...over,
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
      feature('f', { stages: { spec: 'approved', plan: 'running', tasks: null }, spendUsd: 3.5 }),
    )
    const shown = text(render())
    for (const words of ['5 things need you', 'Approve the description for Feature a', 'Approve the task list for Feature b',
      'Merge a pull request for Feature c', 'Feature d is blocked', 'Answer questions about Feature e',
      'writing code, 1 step', 'writing the plan', '1 of 3 steps done', '$3.50 spent']) expect(shown).toContain(words)
    expect(shown).not.toMatch(/\b(specs?|repos?|stages?|slices?)\b/i)
  })

  it('links only to stored pull requests on the configured git host, opened safely', () => {
    load(
      feature('a', { waitingForOwner: { kind: 'approve', stage: 'plan' }, prLinks: [{ from: 'docs', url: pr(1) }] }),
      feature('b', { waitingForOwner: { kind: 'merge', url: pr(2) } }),
      feature('c', { waitingForOwner: { kind: 'merge', url: 'https://other.example.com/pr/9' } }),
      feature('d', { waitingForOwner: { kind: 'merge', url: 'javascript:alert(1)' } }),
      feature('e', { waitingForOwner: { kind: 'blocked' }, prLinks: [{ from: 'docs', url: pr(4) }] }),
    )
    const html = render()
    expect([...html.matchAll(/href="([^"]*)"/g)].map(m => m[1])).toEqual([pr(1), pr(2)])
    expect(html).toContain('rel="noopener noreferrer"')
    expect(text(html)).toContain('Read the plan')
    expect(render({ gitOrigin: null })).not.toContain('href=')
  })
})

describe('Factory menu entry', () => {
  const menu = () => renderToStaticMarkup(createElement(Sidebar))

  it('shows admins the entry with the waiting count, and nobody else', () => {
    load(feature('a', { waitingForOwner: { kind: 'blocked' } }), feature('b'))
    expect(menu()).toMatch(/href="\/factory".*?bg-status-warning[^>]*>1</)
    h.role = 'user'
    expect(menu()).not.toContain('href="/factory"')
  })
})
