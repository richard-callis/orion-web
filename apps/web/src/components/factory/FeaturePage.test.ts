/** Feature page: its states and wording. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any }))
vi.mock('swr', () => ({ default: () => h.swr }))

import { FeaturePage } from './FeaturePage'
import { ApiError } from '@/lib/api'

const render = () => renderToStaticMarkup(createElement(FeaturePage, { id: 'a', gitOrigin: 'https://git.example.com' }))
const text = () => render().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const stage = (state: string, over = {}) => ({ state, running: false, pending: false, ...over })
const file = (name: string, content: string | null, problem: string | null = null) => ({ path: `specs/001-x/${name}`, content, problem })
const load = (over: Record<string, unknown> = {}) => {
  h.swr.data = {
    title: 'Import from a link', status: 'draft', blockedReason: null, waitingForOwner: null, stages: { spec: stage('ready'), plan: null, tasks: null },
    slices: [], documents: { stage: 'spec', changed: false, files: [file('spec.md', 'Paste a link.')] }, documentsError: null, ...over,
  }
}

beforeEach(() => { h.swr = { data: undefined, error: undefined, mutate: vi.fn() } })

describe('FeaturePage', () => {
  it('shows loading, an unknown feature, and a failed load', () => {
    expect(render()).toContain('aria-label="Loading"')
    h.swr.error = new ApiError('boom', 500, null)
    expect(text()).toContain('Could not load the feature.')
    h.swr.error = new ApiError('Unknown', 404, null)
    expect(text()).toContain('Unknown feature')
  })

  it('says in plain words what is needed, marks the current step, and links back', () => {
    load({ waitingForOwner: { kind: 'approve', stage: 'spec', url: 'https://git.example.com/pr/1' } })
    expect(text()).toContain('The description waits for your approval.')
    expect(render()).toMatch(/aria-current="step".*?Description.*?Needs you/)
    expect(render()).toContain('href="/factory"')
    expect(render()).toContain('href="https://git.example.com/pr/1"')
    expect(text()).not.toMatch(/\b(specs?|repos?|stages?|slices?)\b/i)
    expect(render()).not.toMatch(/<(input|button|textarea)/)
  })

  it.each([
    [{ status: 'blocked', waitingForOwner: { kind: 'blocked' }, blockedReason: 'step S1 is blocked' }, 'Blocked: step S1 is blocked.'],
    [{ status: 'paused' }, 'Nothing new starts'],
    [{ status: 'done', slices: [{ state: 'merged' }] }, 'Every step is merged.'],
    [{ status: 'in progress', slices: [{ state: 'merged' }, { state: 'running' }] }, '1 of 2 steps done'],
    [{ documents: null, documentsError: "the project's files could not be read" }, 'The text cannot be shown'],
    [{ documents: { stage: 'plan', changed: false, files: [file('plan.md', null, 'missing'), file('research.md', null, 'not_shown')] } }, 'This file is missing. research.md This file is too long'],
  ])('state %#', (over, words) => {
    load(over)
    expect(text()).toContain(words)
    expect(text()).toContain('Import from a link')
  })
})
