/** The Feature page's decisions. No DOM env in this repo: call the hook with minimal state and fire its handlers. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { ApiError } from '@/lib/api'
import type { FeatureDetail } from '@/hooks/useFeatures'

const h = vi.hoisted(() => ({ slot: 0, state: [] as any[], apiFetch: vi.fn(), mutate: vi.fn() }))
vi.mock('react', async original => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const i = h.slot++
    if (!(i in h.state)) h.state[i] = typeof initial === 'function' ? initial() : initial
    return [h.state[i], (next: unknown) => { h.state[i] = next }]
  },
  useRef: (current: unknown) => h.state[h.slot++] ??= { current },
}))
vi.mock('@/lib/api', async original => ({ ...(await original<object>()), apiFetch: h.apiFetch }))

import { useFeatureActions as actions } from './useFeatureActions' // aliased: its hooks are stubbed above
let f: FeatureDetail
const file = (sha: string | null, problem: 'missing' | 'not_shown' | null = null) => ({ path: 'specs/001-x/spec.md', sha, content: 'x', problem })
const load = (documents: Partial<NonNullable<FeatureDetail['documents']>> = {}) => {
  f = {
    title: 'T', status: 'draft', blockedReason: null, waitingForOwner: { kind: 'approve', stage: 'spec' }, slices: [], documentsError: null,
    stages: { spec: { state: 'ready', running: false, pending: false }, plan: null, tasks: null },
    documents: { stage: 'spec', changed: false, files: [file('a1')], questions: [], errors: [], ...documents },
  }
}
const ask = (...q: string[]) => load({ questions: q.map(question => ({ line: 1, question })) })
type El = ReactElement<Record<string, any>>
const all = (node: ReactNode): El[] => Array.isArray(node) ? node.flatMap(all)
  : node && typeof node === 'object' && 'props' in node ? [node as El, ...all((node as El).props.children)] : []
const words = (node: ReactNode): string => Array.isArray(node) ? node.map(words).join('')
  : node && typeof node === 'object' && 'props' in node ? ` ${words((node as El).props.children)} ` : typeof node === 'string' || typeof node === 'number' ? String(node) : ''
const pass = () => { h.slot = 0; return actions('a', f, h.mutate) }
const tree = () => { pass(); const { questions, decide } = pass(); return [questions, decide] }
const of = (type: string) => all(tree()).filter(el => el.type === type)
const button = (name: string) => of('button').find(el => words(el).trim().startsWith(name))!
const click = (name: string) => button(name).props.onClick()
const type = (n: number, value: string) => of('textarea')[n].props.onChange({ target: { value } })
const answerScreens = () => of('input')[1].props.onChange()
const sent = () => h.apiFetch.mock.lastCall![1].body
const askToShorten = () => { click('Ask for changes'); type(0, 'shorter') }

beforeEach(() => {
  Object.assign(h, { state: [] })
  h.apiFetch.mockReset().mockResolvedValue({ ok: true })
  h.mutate.mockReset()
  load()
})
describe('approve', () => {
  it('stays closed while a question is open', () => {
    ask('how long?')
    expect(button('Approve the description').props.disabled).toBe(true)
    expect(words(tree())).toContain('Opens when the question is answered')
  })

  it('asks about screens without an answer chosen, then sends the shas shown', async () => {
    expect(of('input').map(el => el.props.checked)).toEqual([false, false])
    expect(button('Approve').props.disabled).toBe(true)
    answerScreens()
    await click('Approve')
    expect(h.apiFetch.mock.lastCall![0]).toBe('/api/specs/a/stages/spec/approve')
    expect(sent()).toEqual({ shas: { 'specs/001-x/spec.md': 'a1' }, uiChange: false })
    expect(words(tree())).toContain('Recorded: your approval of the description. Orion passes this on.')
  })

  it('says when the files changed and asks again', async () => {
    tree()
    answerScreens()
    load({ files: [file('b2')] })
    expect(button('Approve').props.disabled).toBe(true)
    expect(words(tree())).toContain('The files changed since you started reading.')
    click('I have read the new text')
    expect(button('Approve').props.disabled).toBe(true) // screens are asked again
    answerScreens()
    await click('Approve')
    expect(sent().shas).toEqual({ 'specs/001-x/spec.md': 'b2' })
  })

  it.each([[file(null, 'missing')], [file('a1', 'not_shown')]])('stays closed on a file not shown in full %#', bad => {
    load({ files: [bad] })
    tree()
    answerScreens()
    expect(button('Approve').props.disabled).toBe(true)
  })
})

describe('answers and changes', () => {
  it('sends only what was answered, and keeps typed text over an error and a refresh', async () => {
    ask('how long?', 'how many?')
    expect(button('Send answers').props.disabled).toBe(true)
    type(1, 'three')
    h.apiFetch.mockRejectedValueOnce(new ApiError('no', 503, null))
    await click('Send answers')
    ask('how long?')
    expect(of('textarea').map(el => el.props.value)).toEqual(['', 'three'])
    expect(words(tree())).toContain('not asked in the text shown now')
    ask('how long?', 'how many?')
    await click('Send answers')
    expect(sent()).toEqual({ answers: [{ question: 'how many?', answer: 'three' }] })
    expect(words(tree())).toContain('Recorded: 1 answer. Orion passes this on.')
    expect(of('textarea').map(el => el.props.value)).toEqual(['', ''])
  })

  it.each([
    [400, 'x', 'did not accept what was sent'],
    [401, 'x', 'Your sign-in has ended'],
    [403, 'x', 'Sign in again with your second factor'],
    [404, 'x', 'no longer exists'],
    [409, 'the spec stage is requested (409)', 'Nothing was recorded: the description is requested. Check'],
    [409, 'the files differ from the ones shown: a; reload (409)', 'The files changed since this page showed them.'],
    [503, 'x', 'cannot be read right now'],
    [500, 'x', 'did not confirm this'],
  ])('says %i (%s) in plain words and keeps the text', async (status, message, expected) => {
    askToShorten()
    h.apiFetch.mockRejectedValueOnce(new ApiError(message, status, null))
    await click('Send to Orion')
    expect(words(tree())).toContain(expected)
    expect(of('textarea')[0].props.value).toBe('shorter')
  })

  it('sends a change request once on a double click', async () => {
    askToShorten()
    const send = button('Send to Orion').props.onClick
    await Promise.all([send(), send()])
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    expect(h.apiFetch.mock.lastCall![0]).toBe('/api/specs/a/stages/spec/request-changes')
    expect(sent()).toEqual({ comment: 'shorter' })
    expect(words(tree())).toContain('Recorded: the changes you asked for.')
  })
})
