/** Feature page: its states and wording. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any }))
vi.mock('swr', () => ({ default: () => h.swr }))

import { FeaturePage, PlainOnError } from './FeaturePage'
import { SafeMarkdown } from './SafeMarkdown'
import { ApiError } from '@/lib/api'

const render = () => renderToStaticMarkup(createElement(FeaturePage, { id: 'a', gitOrigin: 'https://git.example.com' }))
const text = () => render().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const stage = (state: string, over = {}) => ({ state, running: false, pending: false, ...over })
const file = (name: string, content: string | null, problem: string | null = null) => ({ path: `specs/001-x/${name}`, content, problem })
const docs = (over: Record<string, unknown> = {}) => ({ stage: 'spec', changed: false, files: [file('spec.md', 'Paste a link.')], questions: [], errors: [], ...over })
const approved = { spec: stage('approved'), plan: stage('approved'), tasks: stage('approved') }
const slice = (state: string, running = false, over = {}) => ({ key: state, title: state, state, running, dependsOn: [], prUrl: null, ...over })
const load = (over: Record<string, unknown> = {}) => {
  h.swr.data = {
    title: 'Import from a link', status: 'draft', blockedReason: null, waitingForOwner: null, stages: { spec: stage('ready'), plan: null, tasks: null },
    slices: [], repo: 'acme/app', spendUsd: null, capUsd: 20, documents: docs(), documentsError: null, ...over,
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
    expect(render()).toMatch(/<h1[^>]*>Unknown feature/)
  })

  it('links back while loading and after a failed load', () => {
    expect(render()).toContain('href="/factory"')
    h.swr.error = new ApiError('boom', 500, null)
    expect(render()).toContain('href="/factory"')
  })

  it('says in plain words what is needed, marks the current step, and links back', () => {
    load({ waitingForOwner: { kind: 'approve', stage: 'spec', url: 'https://git.example.com/pr/1' } })
    expect(text()).toContain('The description waits for your approval.')
    expect(render()).toMatch(/aria-current="step".*?Description.*?Needs you/)
    expect(render()).toContain('href="/factory"')
    expect(render()).toContain('href="https://git.example.com/pr/1"')
    expect(render()).toContain('(opens in a new tab)')
    expect(text()).toContain('Paste a link.')
    expect(text()).not.toMatch(/\b(specs?|repos?|stages?|slices?)\b/i)
  })

  it.each([null, 0])('says an unknown cost (%s) is unknown, never zero', spendUsd => {
    load({ spendUsd })
    expect(text()).toContain('No cost recorded. The limit for this feature is $20.')
    expect(text()).toContain('Project acme/app Pull requests None yet.')
    expect(text()).not.toContain('$0')
  })

  it.each([
    [1.1, '$1.10 of the $20 limit', null, 'bg-accent'],
    [20, '$20.00 of the $20 limit', 'The limit is reached.', 'bg-status-warning'],
    [25, '$25.00 of the $20 limit', 'Over the limit.', 'bg-status-error'],
    [0.004, 'less than $0.01 of the $20 limit', null, 'bg-accent'],
    [19.996, '$20.00 of the $20 limit', 'The limit is reached.', 'bg-status-warning'],
    [20.000000000000014, '$20.00 of the $20 limit', 'The limit is reached.', 'bg-status-warning'],
  ])('shows a cost of %s against the limit', (spendUsd, words, state, colour) => {
    load({ spendUsd })
    expect(text()).toContain(words)
    expect(text().match(/The limit is reached\.|Over the limit\./)?.[0] ?? null).toBe(state)
    expect(render()).toContain(`h-2 rounded-lg ${colour}`)
  })

  it('says there are no steps once the build is reached, and not before', () => {
    load()
    expect(text()).not.toContain('Build steps')
    load({ status: 'tasked', stages: approved, documents: docs({ stage: 'tasks' }) })
    expect(text()).toContain('Build steps No steps yet.')
    expect(render()).not.toMatch(/<(ol|ul)><\/(ol|ul)>/)
    load({ status: 'planned', stages: approved, documents: null })
    expect(text()).not.toContain('Build steps')
  })

  it('leaves merged steps out of what a step waits for, and calls one with nothing left ready', () => {
    const step = (key: string, state: string, title: string, ...dependsOn: string[]) => slice(state, false, { key, title, dependsOn })
    load({ slices: [step('S1', 'merged', 'Read'), step('S2', 'skipped', 'Save'), step('S3', 'waiting', 'Show', 'S1', 'S2', 'S8', 'S9'), step('S4', 'waiting', 'Share', 'S1')] })
    expect(text()).toContain('Show Waits for Save (skipped) and a step that is not listed Waiting Share Ready')
  })

  const url = 'https://git.example.com/pr/1', point = '[NEEDS CLARIFICATION: how long?]'
  it.each([
    ['running', true, {}, 'Running', 'bg-run-bg'],
    ['merged', false, {}, 'Done', 'text-done'],
    ['blocked', false, { waitingForOwner: { kind: 'blocked' } }, 'Blocked', 'bg-needs-chip'],
    ['blocked', false, { status: 'abandoned' }, 'Blocked', 'text-text-muted'],
    ['in_review', false, { waitingForOwner: { kind: 'merge', url } }, 'Needs you', 'bg-needs-chip'],
  ])('shows a %s step (running: %s) with its chip %#', (state, running, over, words, tone) => {
    load({ slices: [slice(state, running, { prUrl: url })], ...over })
    const chip = render().match(/<span class="([^"]*)">([^<]*)<\/span><\/li>/)!
    expect([chip[2], chip[1]]).toEqual([words, expect.stringContaining(tone)])
  })

  it('lists the pull requests of the documents before those of the steps, each once', () => {
    const stages = { spec: stage('approved', { prUrl: url }), plan: stage('approved', { prUrl: url }), tasks: stage('approved', { prUrl: `${url}0` }) }
    load({ status: 'planned', stages })
    expect(text()).toContain('Pull requests Description Task list')
    load({ stages, slices: [slice('in_review', false, { title: 'Save it', prUrl: `${url}1` })] })
    expect(text()).toContain('Pull requests Description Task list Save it')
  })

  it('names what a step waits for by title, and the blocked step too', () => {
    load({
      status: 'in progress', stages: approved, blockedReason: 'step S4 is blocked', waitingForOwner: { kind: 'blocked' },
      slices: [
        slice('running', true, { key: 'S1', title: 'Read a page' }), slice('ready', false, { key: 'S2', title: 'Save a recipe' }),
        slice('waiting', false, { key: 'S3', title: 'Show it', dependsOn: ['S1', 'S2'] }), slice('blocked', false, { key: 'S4', title: 'Share it' }),
      ],
    })
    expect(text()).toContain('Read a page Running Save a recipe Ready Show it Waits for Read a page and Save a recipe Waiting Share it Blocked')
    expect(text()).toContain('Blocked: step “Share it” is blocked.')
    expect(text()).not.toMatch(/\bS[1-4]\b/)
  })

  it('links the pull requests of the git host and shows any other address as text', () => {
    const pr = (title: string, prUrl: string) => slice('in_review', false, { key: title, title, prUrl })
    load({ slices: [pr('Safe', 'https://git.example.com/pr/2'), pr('Foreign', 'https://other.example.com/pr/3'), pr('Script', 'javascript:alert(1)')] })
    expect(render()).toMatch(/href="https:\/\/git\.example\.com\/pr\/2" target="_blank" rel="noopener noreferrer"/)
    expect(render()).not.toMatch(/href="(https:\/\/other|javascript)/)
    expect(text()).toContain('Foreign: https://other.example.com/pr/3')
    expect(text()).toContain('Script: javascript:alert(1)')
  })

  it('counts the open questions under the step and links each marked point to its field', () => {
    load({ documents: docs({
      files: [file('spec.md', 'A [NEEDS CLARIFICATION: how `long`?] and [NEEDS CLARIFICATION: how many?]')],
      questions: [{ line: 1, question: 'how `long`?' }, { line: 1, question: 'how many?' }],
    }) })
    expect(text()).toContain('Description 2 questions open')
    expect(render()).toMatch(/<mark>Not decided: how <code>long<\/code>\? <a href="#answer-0"[^>]*>Question 1<\/a><\/mark>/)
    expect(render()).toContain('href="#answer-1"')
    expect(render()).toContain('id="answer-1"')
  })

  const asking = (content: string) => docs({ files: [file('spec.md', content)], questions: [{ line: 1, question: 'how long?' }] })
  it.each([[{ status: 'paused' }, 'Description Paused'], [{ stages: { spec: stage('ready', { pending: true }), plan: null, tasks: null } }, 'Description Waiting']])('counts no question and links no point while nothing can be answered %#', (over, step) => {
    load({ documents: asking(point), ...over })
    expect(text()).toContain(step)
    expect(text()).not.toContain('question open')
    expect(render()).not.toContain('href="#answer-')
  })

  it('puts no question link inside a link', () => {
    load({ documents: asking(`[*see ${point}*](${url})`) })
    expect(render()).toContain('<mark>Not decided: how long?</mark></em></a>')
    load({ documents: asking(`[*see ${point}*](https://other.example.com/x)`) }); expect(render()).toContain('href="#answer-0"')
  })

  it('moves the focus to the field, and keeps the same mark and link components between renders', () => {
    const seen: any[] = [], focus = vi.fn(), getElementById = vi.fn(() => ({ focus }))
    const Twice = () => {
      const [again, setAgain] = useState(false)
      seen.push((SafeMarkdown({ text: '', gitOrigin: null, asks: ['other', 'how long?'] }).props.children as any).props.components)
      return again ? null : (setAgain(true), null)
    }
    renderToStaticMarkup(createElement(Twice)); expect(seen[1]).toBe(seen[0])
    vi.stubGlobal('document', { getElementById })
    const [, link] = seen[0].mark({ children: 'Not decided: how long?', node: { properties: {} } }).props.children[1].props.children
    link.props.onClick({ preventDefault: vi.fn() }); vi.unstubAllGlobals()
    expect([getElementById.mock.calls, focus.mock.calls.length]).toEqual([[['answer-1']], 1])
  })

  it('never links a foreign pull request address', () => {
    load({ waitingForOwner: { kind: 'merge', url: 'https://other.example.com/pr/1' } })
    expect(render()).not.toContain('other.example.com')
  })

  const questions = { documents: docs({ questions: [{ line: 1, question: 'how long?' }] }) }
  it('puts the open questions before the text and the decision after it', () => {
    load(questions)
    expect(render()).toMatch(/<textarea.*Paste a link\..*>Decide</s)
  })
  const planChanged = { documents: docs({ stage: 'plan', changed: true }), stages: approved }
  const ANSWER = 'Answer the open questions in the description before you approve.'
  const [NEEDS, RUN, DONE, FAILED, MUTED] = ['bg-needs-chip', 'bg-run-bg', 'text-done', 'text-red-400', 'text-text-muted']
  it.each([
    [{ status: 'done' }, 'Every step is merged.', null, DONE],
    [{ status: 'done', slices: [slice('merged'), slice('skipped')] }, 'Every step is merged or skipped.', null, DONE],
    [{ status: 'paused' }, 'Nothing new starts', 'Description', MUTED],
    [{ status: 'abandoned' }, 'This feature was dropped.', 'Description', MUTED],
    [{ status: 'superseded' }, 'A newer feature replaced this one.', 'Description', MUTED],
    [{ waitingForOwner: { kind: 'answer_questions', stage: 'spec' } }, ANSWER, 'Description', NEEDS],
    [{ waitingForOwner: { kind: 'approve', stage: 'spec' }, ...questions }, ANSWER, 'Description', NEEDS],
    [{ documents: docs({ changed: true, questions: [{ line: 1, question: 'q' }] }) }, ANSWER, 'Description', NEEDS],
    [{ waitingForOwner: { kind: 'approve', stage: 'plan' }, ...planChanged }, 'The plan waits for your approval. It changed after it was approved.', 'Plan', NEEDS],
    [{ status: 'tasked', ...planChanged }, 'The plan changed after it was approved and waits for your approval.', 'Plan', NEEDS],
    [{ status: 'planned', waitingForOwner: { kind: 'merge' }, ...planChanged }, 'The plan changed after it was approved', 'Plan', NEEDS],
    [{ status: 'in progress', slices: [slice('running', true)], waitingForOwner: { kind: 'approve', stage: 'plan' } }, 'The plan waits for your approval.', 'Plan', NEEDS],
    [{ status: 'planned', waitingForOwner: { kind: 'merge' } }, 'A pull request is ready for you to merge.', 'Description', NEEDS],
    [{ stages: { spec: stage('approved'), plan: stage('invalid'), tasks: null }, documents: docs({ stage: 'plan' }) }, 'Orion could not use the plan', 'Plan', FAILED],
    [{ stages: { spec: stage('ready', { pending: true }), plan: null, tasks: null } }, 'Your changes to the description are recorded and not sent yet.', 'Description', MUTED],
    [{ stages: { spec: stage('approved'), plan: stage('running', { running: true }), tasks: null }, documents: docs({ stage: 'plan' }) }, 'Orion is writing the plan.', 'Plan', RUN],
    [{ status: 'in progress', slices: [slice('merged'), slice('running', true), slice('skipped')] }, '1 of 2 steps done', 'Build', RUN],
    [{ status: 'in progress', slices: [slice('merged'), slice('ready')] }, '1 of 2 steps done', 'Build', MUTED],
    [{ status: 'tasked', slices: [slice('skipped'), slice('ready')] }, 'No step has started yet.', 'Build', MUTED],
    [{ status: 'requested', stages: { spec: null, plan: null, tasks: null }, documents: null }, 'Orion has not started writing the description yet.', 'Description', MUTED],
    [{ status: 'requested', stages: { spec: stage('running'), plan: null, tasks: null }, documents: null }, 'Orion has started on the description; it is not ready for you yet.', 'Description', MUTED],
    [{ status: 'clarified', stages: { spec: stage('approved'), plan: null, tasks: null }, documents: docs({ stage: 'plan' }) }, 'the plan is not approved yet', 'Plan', MUTED],
  ])('line, step and colour %#', (over, words, step, tone) => {
    load(over)
    expect(text()).toContain(words)
    expect(render().match(/aria-current="step".*?font-medium text-text-primary">([^<]+)</)?.[1] ?? null).toBe(step)
    expect(render().match(/<span class="([^"]*)">[^<]*<\/span><h1/)![1]).toContain(tone)
  })

  it('keeps what was reached after a step that waits for a new approval', () => {
    load({ status: 'in progress', stages: approved, slices: [slice('merged'), slice('running', true)], waitingForOwner: { kind: 'approve', stage: 'plan' } })
    expect(text()).toContain('Task list Done 4 Build 1 of 2 steps done 5 Done Not started')
    expect(text()).toContain('Build steps')
  })

  it.each([
    [{ status: 'blocked', waitingForOwner: { kind: 'blocked' }, blockedReason: 'step S1 is blocked' }, 'Blocked: step S1 is blocked.'],
    [{ status: 'paused' }, 'Nothing new starts'],
    [{ documents: null, documentsError: "the project's files could not be read" }, 'The text cannot be shown'],
    [{ stages: approved, documents: docs({ stage: 'plan', files: [file('plan.md', null, 'missing'), file('research.md', null, 'not_shown')] }) }, 'This file is missing. research.md This file cannot be shown here.'],
    [{ documents: docs({ stage: 'plan', files: [file('plan.md', null, 'missing')] }) }, 'The plan Not written yet.'],
    [{ stages: { ...approved, plan: stage('requested') }, documents: docs({ stage: 'plan', files: [file('plan.md', null, 'missing')] }) }, 'The plan Not written yet.'],
    [{ documents: docs({ files: [file('spec.md', ' \n')] }) }, 'The description This file is empty.'],
    [{ documents: docs({ errors: ['line 3: Slice S1: depends: must be slice keys'] }) }, 'line 3: Step S1: depends: must be step keys'],
    [{ documents: docs({ errors: ['entry 1 is not a plain repo-relative file path'] }) }, 'entry 1 is not a plain project-relative file path'],
  ])('state %#', (over, words) => {
    load(over)
    expect(text()).toContain(words)
    expect(text()).toContain('Import from a link')
  })

  it.each(['- ', '> ', '1. '])('shows a file nested too deep with %j as it is', marker => {
    load({ documents: docs({ files: [file('spec.md', `${marker.repeat(100)}a`)] }) })
    expect(render()).toContain('<pre')
    load({ documents: docs({ files: [file('spec.md', `${marker.repeat(20)}a\n\n${'-'.repeat(200)}`)] }) })
    expect(render()).not.toContain('<pre')
  })

  it.each([
    ['over several lines', Array.from({ length: 3 }, (_, i) => ' '.repeat(i * 198) + '- '.repeat(99) + 'a').join('\n')],
    ['after a byte order mark', `\uFEFF${'- '.repeat(100)}a`],
  ])('shows a file nested too deep %s as it is', (_, content) => {
    load({ documents: docs({ files: [file('spec.md', content)] }) })
    expect(render()).toContain('<pre')
  })

  it.each([
    ['nested links', '['.repeat(5000) + 'a' + '](b)'.repeat(5000)],
    ['thousands of small tables', '| h |\n| - |\n| x |\n\n'.repeat(5000)],
    ['a very long run of dashes', '-'.repeat(200000) + 'x'],
    ['deeply nested emphasis', '*'.repeat(12000) + 'a' + '*'.repeat(12000)],
    ['a quote that runs on for thousands of lines', '>'.repeat(99) + 'a\n' + 'b\n'.repeat(12000)],
    ['emphasis that opens and closes thousands of times', '*a '.repeat(2450) + 'b* '.repeat(2450)],
    ['an address that ends in thousands of marks', 'http://a.example.com/' + '!'.repeat(24000) + 'x'],
    ['one table row of thousands of cells', '| a |\n| - |\n' + '|a'.repeat(24000)],
    ['thousands of unclosed comments', 'x <!--'.repeat(8000)],
    ['thousands of unclosed links', '[a '.repeat(8000)],
    ['thousands of character codes', '&amp;a! '.repeat(8000)],
  ])('shows a file with %s as it is', (_, content) => {
    load({ documents: docs({ files: [file('spec.md', content)] }) })
    expect(render()).toContain('<pre class="whitespace-pre-wrap')
  })

  it('renders a file with a deeply indented line that opens no quote or list', () => {
    load({ documents: docs({ files: [file('spec.md', '# T\n\n```\n' + ' '.repeat(100) + 'x\n```')] }) })
    expect(render()).toContain('<h3')
  })

  it('shows the file as it is once rendering it has thrown', () => {
    const boundary = new PlainOnError({ plain: 'as it is', children: 'rendered' })
    expect(boundary.render()).toBe('rendered')
    boundary.state = PlainOnError.getDerivedStateFromError()
    expect(boundary.render()).toBe('as it is')
  })
})
