/** The Feature page's decisions. No DOM env in this repo: call the hook with minimal state and fire its handlers. */
import { it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { ApiError } from '@/lib/api'
import type { FeatureDetail } from '@/hooks/useFeatures'

const h = vi.hoisted(() => ({ slot: 0, state: [] as any[], apiFetch: vi.fn(), mutate: vi.fn() }))
vi.mock('react', async original => ({
  ...(await original<object>()), useRef: (current: unknown) => h.state[h.slot++] ??= { current },
  useState: (initial: unknown) => {
    const i = h.slot++; if (!(i in h.state)) h.state[i] = typeof initial === 'function' ? initial() : initial
    return [h.state[i], (next: unknown) => { h.state[i] = next }]
  },
}))
vi.mock('@/lib/api', async original => ({ ...(await original<object>()), apiFetch: h.apiFetch }))

import { useFeatureActions as actions } from './useFeatureActions' // aliased: its hooks are stubbed above
let f: FeatureDetail
const file = (sha: string | null, problem: 'missing' | 'not_shown' | null = null) => ({ path: 'specs/001-x/spec.md', sha, content: 'x', problem })
const ready = () => ({ state: 'ready', running: false, pending: false, prUrl: null })
const load = (over: Partial<NonNullable<FeatureDetail['documents']>> = {}) => {
  const documents = { stage: 'spec' as const, changed: false, files: [file('a1')], questions: [], errors: [], ...over }, stages = { spec: ready(), plan: ready(), tasks: ready() }
  f = { title: 'T', repo: 'acme/app', spendUsd: null, capUsd: 20, status: 'draft', blockedReason: null, waitingForOwner: { kind: 'approve', stage: documents.stage }, slices: [], documentsError: null, stages, documents }
}
const ask = (...q: string[]) => load({ questions: q.map(question => ({ line: 1, question })) }), pend = () => { f.stages.spec!.pending = true }
type El = ReactElement<Record<string, any>>
const all = (node: ReactNode): El[] => Array.isArray(node) ? node.flatMap(all) : node && typeof node === 'object' && 'props' in node ? [node as El, ...all((node as El).props.children)] : []
const words = (node: ReactNode): string => Array.isArray(node) ? node.map(words).join('')
  : node && typeof node === 'object' && 'props' in node ? ` ${words((node as El).props.children)} ` : typeof node === 'string' || typeof node === 'number' ? String(node) : ''
const pass = () => { h.slot = 0; return actions('a', f, h.mutate) }
const tree = () => { pass(); const { questions, decide } = pass(); return [questions, decide] }
const text = () => words(tree()), of = (type: string) => all(tree()).filter(el => el.type === type)
const button = (name: string) => of('button').find(el => words(el).trim().startsWith(name))!
const click = (name: string) => button(name).props.onClick(), shut = (name: string) => button(name).props.disabled
const type = (n: number, value: string) => of('textarea')[n].props.onChange({ target: { value } })
const answerScreens = () => of('input')[1].props.onChange(), askToShorten = () => { click('Ask for changes'); type(0, 'shorter') }
const posted = () => h.apiFetch.mock.lastCall![0].replace('/api/specs/a/stages/', ''), sent = () => h.apiFetch.mock.lastCall![1].body

beforeEach(() => { h.state = []; h.mutate.mockReset(); h.apiFetch.mockReset().mockResolvedValue({ ok: true }); load() })
it.each<[string, () => void]>([
  ['Opens when the question is answered', () => ask('q')], ['The text has mistakes', () => load({ errors: ['x'] })],
  ['A file is missing or not shown', () => load({ files: [file(null, 'missing')] })], ['Opens when Orion has updated', pend],
  ['A file is missing or not shown', () => load({ files: [file('a1', 'not_shown')] })], ['its open questions cannot be checked', () => load({ stage: 'plan', questions: null })],
])('stays closed and says: %s %#', (reason, arrange) => {
  arrange(); expect(shut('Approve')).toBe(true); expect(text()).toContain(reason)
})

it('asks about screens without an answer chosen, then sends the shas shown', async () => {
  expect(of('input').map(el => el.props.checked)).toEqual([false, false]); expect(shut('Approve')).toBe(true)
  answerScreens(); await click('Approve')
  expect([posted(), sent()]).toEqual(['spec/approve', { shas: { 'specs/001-x/spec.md': 'a1' }, uiChange: false }])
  expect(text()).toContain('Recorded: your approval of the description. Orion passes this on.')
  answerScreens(); expect(shut('Approve')).toBe(true) // the refresh brought nothing new: closed, whatever is chosen
  load({ stage: 'plan', files: [file('b2')] })
  expect(text()).not.toMatch(/files changed|Recorded/) // the next step's text is new, and the note was about the last
  expect(shut('Approve the plan')).toBe(false)
  load({ stage: 'plan', files: [file('c3')] }); expect(text()).toContain('files changed') // but a later edit of it is
})

it('says when the files changed and asks again', async () => {
  answerScreens(); h.apiFetch.mockRejectedValueOnce(new ApiError('the files differ: a; reload (409)', 409, null)); await click('Approve'); load({ files: [file('b2')] }); expect(shut('Approve')).toBe(true)
  expect(text()).toContain('The files changed since you started reading.'); expect(text()).toContain('Nothing was recorded')
  click('I have read the new text'); expect(text()).not.toContain('Nothing was recorded'); expect(shut('Approve')).toBe(true) // screens are asked again
  answerScreens(); await click('Approve'); expect(sent().shas).toEqual({ 'specs/001-x/spec.md': 'b2' })
})

it('sends only what was answered, and keeps typed text over an error and a refresh', async () => {
  ask('how long?', 'how many?'); expect(shut('Send answers')).toBe(true)
  type(1, 'three'); h.apiFetch.mockRejectedValueOnce(new ApiError('no', 503, null))
  await click('Send answers'); ask('how long?')
  expect(of('textarea').map(el => el.props.value)).toEqual(['', 'three'])
  expect(text()).toContain('not asked in the text shown now')
  f.documents = null; expect(text()).toContain('The questions cannot be shown right now. Your answers are kept.')
  ask('how long?', 'how many?'); const going = click('Send answers'); expect(shut('Approve')).toBe(true); await going
  expect([posted(), sent()]).toEqual(['spec/request-changes', { answers: [{ question: 'how many?', answer: 'three' }] }])
  expect(text()).toContain('Recorded: 1 answer. Orion passes this on. The description then comes back to you with the questions still open.')
  pend(); expect(of('textarea')).toEqual([]) // no empty fields that look like lost answers
  expect(text()).toContain('Your answers are recorded')
})

it.each<[string, () => void, number?]>([
  ['What you sent is recorded', pend], ['paused, blocked, dropped or replaced', () => { f.status = 'paused' }],
  ['Building has started', () => { f.slices = [{ key: 'S1', title: 'One', state: 'running', running: true, dependsOn: [], prUrl: null }] }], ['Send at most 10 answers at a time.', () => {}, 11],
])('holds the answers and says: %s', (reason, arrange, count = 1) => {
  ask(...Array.from({ length: count }, (_, i) => `q${i}`)); for (let i = 0; i < count; i++) type(i, 'x')
  arrange(); expect(shut('Send answers')).toBe(true); expect(text()).toContain(reason); expect(text()).not.toContain('Your answers are recorded')
})

it.each([
  [400, 'x', 'did not accept what was sent'], [401, 'x', 'Your sign-in has ended'], [403, 'x', 'in another tab (with your second factor)'],
  [404, 'x', 'no longer exists'], [503, 'x', 'cannot be read right now'], [500, 'x', 'did not confirm this'],
  [409, 'the spec stage is requested', 'Orion already has a request open for the description. Check the page, then try again.'],
  [409, 'the tasks stage is running', 'request open for the task list.'], [409, 'the plan stage already has a pending action', 'request open for the plan.'],
  [409, 'the spec is abandoned', 'the feature is dropped. Check the page.'], [409, 'the spec is superseded', 'the feature is replaced. Check the page.'],
  [409, 'work has started on a slice', 'work has started on a step. Check the page.'], [409, 'the files differ: a; reload', 'The files changed since'],
  [409, 'no feature directory is recorded for this spec yet', 'nothing has been written yet.'],
])('says %i (%s) in plain words and keeps the text', async (status, message, expected) => {
  askToShorten(); const focus = vi.fn(); of('h2')[0].props.ref.current = { focus }; h.apiFetch.mockRejectedValueOnce(new ApiError(`${message} (${status})`, status, null))
  await click('Send to Orion'); expect(text()).toContain(expected); expect(text()).not.toMatch(/reload/i)
  expect(of('textarea')[0].props.value).toBe('shorter'); expect(focus).toHaveBeenCalled(); load({ stage: 'plan' }); expect(text()).not.toContain(expected)
})

it('posts a change only to the step it was written about', async () => {
  askToShorten(); click('Cancel'); f.status = 'paused'; expect(words(tree()[1])).toBe(''); load({ stage: 'plan' }); click('Ask for changes')
  expect(text()).toContain('What should change in the description?')
  expect(text()).toContain('You wrote this about the description, which is no longer the text shown.'); expect(shut('Send to Orion')).toBe(true)
  f.documents = null; expect(shut('Send to Orion')).toBe(true); expect(button('Cancel')).toBeUndefined()
  expect(text()).toContain('The text cannot be shown right now. Your text is kept.')
  load(); await click('Send to Orion')
  expect(posted()).toBe('spec/request-changes')
})

it('says it is sending, sends once on a double click, and keeps the focus on the page', async () => {
  const focus = vi.fn()
  askToShorten(); click('Cancel'); button('Ask for changes').props.ref({ focus }) // Cancel gives the focus back to it
  click('Ask for changes'); of('h2')[0].props.ref.current = { focus }
  const send = button('Send to Orion').props.onClick
  const both = Promise.all([send(), send()])
  expect(text()).toContain('Sending...'); expect(button('Send to Orion').props['aria-disabled']).toBe(true)
  await both
  expect(h.apiFetch).toHaveBeenCalledTimes(1); expect(sent()).toEqual({ comment: 'shorter' })
  expect(text()).toContain('Recorded: the changes you asked for.')
  expect(focus).toHaveBeenCalledTimes(2) // the button after Cancel, the heading after sending
})
