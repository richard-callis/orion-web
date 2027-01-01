import { describe, expect, it } from 'vitest'
import { parseClarifications } from './parse'
import { mayStart, nextSlices, type PlannedSlice, type SliceFacts } from './slice-planner'
import type { SliceState, SpecFacts } from './status'

const approved = (stale?: string): SpecFacts['stages'] =>
  (['spec', 'plan', 'tasks'] as const).map(stage => ({ stage, state: stage === stale ? 'stale' : 'approved' }))
const spec: SliceFacts['spec'] = {
  stages: approved(), clarifications: parseClarifications('# Spec'), docsPrMerged: true,
  abandoned: false, superseded: false, paused: false, blocked: false,
}

const slice = (key: string, over: Partial<PlannedSlice> = {}): PlannedSlice =>
  ({ key, dependsOn: [], parallel: false, paths: [`src/${key}.ts`], estimateAdded: 100, state: 'waiting', spentUsd: 0, ...over })
const p = (key: string, over: Partial<PlannedSlice> = {}) => slice(key, { parallel: true, ...over })

const dispatcher = { configured: true, paused: false, open: 0, max_open: 5, last_24h: 0, max_per_day: 20, usd_last_24h: 0, max_usd_per_day: 100 }
const limits = { maxSlices: 2, maxAddedLines: 300, perSliceUsd: 5, perSpecUsd: 20, pauseAtPct: 80 }
const plan = (slices: PlannedSlice[], over: Partial<SliceFacts> = {}) =>
  nextSlices({ spec, featureDir: '003-example', slices, stagesSpentUsd: 0, dispatcher, limits, ...over })
const reasons = (result: ReturnType<typeof plan>) => Object.fromEntries(result.waiting.map(w => [w.key, w.reason]))

describe('mayStart', () => {
  const start = (over: Partial<SpecFacts> = {}, state: SliceState = 'waiting') => mayStart({ ...spec, slices: [{ state }], ...over })

  it('lets a tasked spec start, and one in progress go on', () => {
    expect(start()).toEqual({ ok: true })
    expect(start({}, 'running')).toEqual({ ok: true })
  })

  it.each<[Partial<SpecFacts>, SliceState, string]>([
    [{ paused: true }, 'running', 'the spec is paused'],
    [{ blocked: true }, 'waiting', 'the spec is blocked'],
    [{}, 'blocked', 'the spec is blocked'],
    [{ abandoned: true }, 'waiting', 'the spec is abandoned'],
    [{ superseded: true }, 'waiting', 'the spec is superseded'],
    [{ docsPrMerged: false }, 'waiting', 'the docs PR is not merged'],
    [{ stages: approved('spec') }, 'running', 'the spec stage is stale, not approved'],
    [{ stages: approved('tasks') }, 'running', 'the tasks stage is stale, not approved'],
    [{ stages: [] }, 'waiting', 'the spec stage is missing, not approved'],
    [{ clarifications: parseClarifications('[NEEDS CLARIFICATION]'), docsPrMerged: false }, 'waiting', 'spec.md has open questions or cannot be read'],
    [{}, 'merged', 'the spec is done'],
  ])('refuses %o with a %s slice', (over, state, reason) => {
    expect(start(over, state)).toEqual({ ok: false, reason })
  })
})

describe('nextSlices', () => {
  const merged = slice('S1', { state: 'merged' })
  const own = ['tasks.md', 'spec.md', 'plan.md'].map(f => `specs/003-example/${f}`)

  it.each<[string, PlannedSlice[], string[]]>([
    ['nothing before its dependency merged', [slice('S1', { state: 'in_review' }), slice('S2', { dependsOn: ['S1'] })], []],
    ['a dependency that was only skipped does not count', [slice('S1', { state: 'skipped' }), slice('S2', { dependsOn: ['S1'] })], []],
    ['the next one once it merged', [merged, slice('S2', { dependsOn: ['S1'] })], ['S2']],
    ['in dependency order, then by number', [slice('S10'), slice('S2'), slice('S1', { dependsOn: ['S2'] })], ['S2']],
    ['one at a time', [slice('S1'), slice('S2')], ['S1']],
    ['none beside a running slice without [P]', [slice('S1', { state: 'running' }), p('S2')], []],
    ['no slice without [P] beside a [P] one', [p('S1'), slice('S2')], ['S1']],
    ['[P] slices together', [p('S1'), p('S2')], ['S1', 'S2']],
    ['up to maxSlices', [p('S1', { state: 'requested' }), p('S2'), p('S3')], ['S2']],
    ['[P] only among the same dependencies', [merged, p('S2', { dependsOn: ['S1'] }), p('S3')], ['S3']],
    ['not on an equal path', [p('S1', { paths: ['a/b.ts'] }), p('S2', { paths: ['a/b.ts'] })], ['S1']],
    ['not under a directory of the other', [p('S1', { paths: ['a'] }), p('S2', { paths: ['a/b.ts'] })], ['S1']],
    ['not over a file of the other', [p('S1', { paths: ['a/b.ts'] }), p('S2', { paths: ['a'] })], ['S1']],
    ['a shared name prefix is not overlap', [p('S1', { paths: ['a/b'] }), p('S2', { paths: ['a/bc.ts'] })], ['S1', 'S2']],
    ['the spec files are not overlap', [p('S1', { paths: [...own, 'a.ts'] }), p('S2', { paths: [...own, 'b.ts'] })], ['S1', 'S2']],
    ['no paths, no parallel run', [p('S1'), p('S2', { paths: [] })], ['S1']],
    ['a ready slice', [slice('S1', { state: 'ready' })], ['S1']],
    ['no slice without [P] beside one in review', [p('S1', { state: 'in_review' }), slice('S2')], []],
    ['[P] whatever the order of the dependencies',
      [merged, slice('S2', { state: 'merged' }), p('S3', { dependsOn: ['S1', 'S2'] }), p('S4', { dependsOn: ['S2', 'S1'] })], ['S3', 'S4']],
    ...['specs/003-example/contracts/a.md', 'docs/plan.md'].map((f): [string, PlannedSlice[], string[]] =>
      [`one of two sharing ${f}`, [p('S1', { paths: [f] }), p('S2', { paths: [f] })], ['S1']]),
  ])('sends %s', (_, slices, send) => {
    const result = plan(slices)
    expect(result.send).toEqual(send)
    // Every other unfinished slice has a reason.
    const unfinished = slices.filter(s => s.state !== 'merged' && s.state !== 'skipped' && !send.includes(s.key))
    expect(Object.keys(reasons(result)).sort()).toEqual(unfinished.map(s => s.key).sort())
  })

  it('compares a slice with every active one', () => {
    const three = { limits: { ...limits, maxSlices: 3 } }
    const running = (key: string, over: Partial<PlannedSlice> = {}) => p(key, { state: 'running', ...over })
    expect(plan([running('S1'), running('S2'), p('S3', { paths: ['src/S2.ts'] })], three).send).toEqual([])
    expect(plan([running('S1'), running('S2', { parallel: false }), p('S3')], three).send).toEqual([])
  })

  it('says why each slice waits', () => {
    const slices = [p('S1', { state: 'running', paths: ['a'] }), p('S2', { paths: ['a/x'] }), slice('S3'), slice('S4', { dependsOn: ['S1', 'S3'] })]
    expect(reasons(plan(slices))).toEqual({
      S1: 'already running', S2: 'paths overlap with S1', S3: 'runs one at a time, after S1', S4: 'waits for S1, S3 to merge',
    })
    expect(reasons(plan([p('S1'), p('S2')], { limits: { ...limits, maxSlices: 1 } }))).toEqual({ S2: 'the limit of slices at once (1) is reached' })
    const why = (...list: PlannedSlice[]) => reasons(plan(list)).S2
    const running = p('S1', { state: 'running' })
    expect(why(slice('S1', { state: 'skipped' }), slice('S2', { dependsOn: ['S1'] }))).toBe('depends on S1, which was skipped')
    expect(why(slice('S1', { state: 'running' }), p('S2'))).toBe('S1 runs alone')
    expect(why(running, slice('S2'))).toBe('runs one at a time, after S1')
    expect(why(slice('S3', { state: 'merged' }), running, p('S2', { dependsOn: ['S3'] }))).toBe('not parallel with S1: different dependencies')
    expect(why(running, p('S2', { paths: [] }))).toBe('no declared paths, so it cannot run beside S1')
    expect(why(p('S1', { state: 'running', paths: [] }), p('S2'))).toBe('S1 has no declared paths')
  })

  it('keeps what is in flight apart from why the rest waits', () => {
    const inReview = slice('S1', { state: 'in_review' })
    expect(reasons(plan([inReview, slice('S2')], { spec: { ...spec, paused: true } }))).toEqual({ S1: 'already in review', S2: 'the spec is paused' })
    expect(reasons(plan([slice('S1', { state: 'running' }), slice('S2', { estimateAdded: 301 })]))).toEqual({ S1: 'already running', S2: 'split S2' })
    expect(reasons(plan([slice('S1', { state: 'blocked' }), slice('S2')]))).toEqual({ S1: 'already blocked', S2: 'the spec is blocked' })
  })

  it.each<[Partial<NonNullable<SliceFacts['dispatcher']>> | null, string[], string]>([
    [null, [], 'the dispatcher limits are not known'],
    [{ max_open: undefined }, [], 'the dispatcher limits are not known'],
    [{ open: NaN }, [], 'the dispatcher limits are not known'],
    [{ open: -1 }, [], 'the dispatcher limits are not known'],
    [{ paused: undefined }, [], 'the dispatcher limits are not known'],
    [{ configured: false }, [], 'the dispatcher is not configured'],
    [{ paused: true }, [], 'the dispatcher is paused'],
    [{ open: 5 }, [], "the dispatcher's open limit is reached"],
    [{ open: 4 }, ['S1'], "the dispatcher's open limit is reached"],
    [{ last_24h: 20 }, [], "the dispatcher's daily request limit is reached"],
    [{ last_24h: 19 }, ['S1'], "the dispatcher's daily request limit is reached"],
    [{ usd_last_24h: 100 }, [], "the dispatcher's daily cost limit is reached"],
    [{ usd_last_24h: 80 }, [], "at or over 80% of the dispatcher's daily cost limit"],
  ])('keeps to the dispatcher limits: %o', (over, send, reason) => {
    const result = plan([p('S1'), p('S2')], { dispatcher: over && { ...dispatcher, ...over } })
    expect(result.send).toEqual(send)
    expect(result.waiting.at(-1)?.reason).toBe(reason)
  })

  it('still sends just under the pause percentage', () => {
    expect(plan([slice('S1')], { dispatcher: { ...dispatcher, usd_last_24h: 79.9 } }).send).toEqual(['S1'])
  })

  it('pauses at the configured percentage', () => {
    const atHalf = { limits: { ...limits, pauseAtPct: 50 }, dispatcher: { ...dispatcher, usd_last_24h: 50 } }
    expect(plan([slice('S1')], atHalf).send).toEqual([])
  })

  it('applies the limit of slices to the first one', () => {
    expect(plan([slice('S1')], { limits: { ...limits, maxSlices: 0 } }).send).toEqual([])
  })

  const unknownLimits = Object.keys(limits).map((name): [string, Partial<SliceFacts>, PlannedSlice, string] =>
    [name, { limits: { ...limits, [name]: undefined } }, slice('S1'), 'the factory limits are not known'])
  it.each<[string, Partial<SliceFacts>, PlannedSlice, string]>([
    ...unknownLimits,
    ['stage cost', { stagesSpentUsd: NaN }, slice('S1'), 'the cost so far is not known'],
    ['slice cost', {}, slice('S1', { spentUsd: NaN }), 'the cost so far is not known'],
    ['estimate', {}, slice('S1', { estimateAdded: NaN }), 'no estimate for S1'],
    ['estimate (column default)', {}, slice('S1', { estimateAdded: 0 }), 'no estimate for S1'],
  ])('holds, without a stop, on an unknown %s', (_, over, s, reason) => {
    expect(plan([s], over)).toEqual({ send: [], waiting: [{ key: 'S1', reason }], stop: null })
  })

  it.each<[string, PlannedSlice[], number, NonNullable<ReturnType<typeof plan>['stop']>]>([
    ['an unknown dependency', [slice('S1'), slice('S2', { dependsOn: ['S9'] })], 0,
      { action: 'block', reason: 'unknown dependency: S2 on S9', slices: ['S2'] }],
    ['a cycle', [slice('S1', { dependsOn: ['S2'] }), slice('S2', { dependsOn: ['S1'] }), slice('S3')], 0,
      { action: 'block', reason: 'dependency cycle blocks S1, S2', slices: ['S1', 'S2'] }],
    ['a self-dependency', [slice('S1', { dependsOn: ['S1'] })], 0, { action: 'block', reason: 'dependency cycle blocks S1', slices: ['S1'] }],
    ['having no slices', [], 0, { action: 'back_to_tasks', reason: 'the spec has no slices', slices: [] }],
    ['a slice over its cap', [slice('S1', { state: 'running', spentUsd: 5.01 }), slice('S2')], 0,
      { action: 'block', reason: 'S1 over the per-slice cap of $5', slices: ['S1'] }],
    ['a spec over its cap, stages and merged slices counted', [slice('S1', { state: 'merged', spentUsd: 9 }), slice('S2')], 12,
      { action: 'block', reason: 'the spec is over its cap of $20', slices: [] }],
    ['a slice over the line limit', [slice('S1'), slice('S2', { estimateAdded: 301 })], 0,
      { action: 'back_to_tasks', reason: 'split S2', slices: ['S2'] }],
  ])('stops the spec on %s', (_, slices, stagesSpentUsd, stop) => {
    expect(plan(slices, { stagesSpentUsd })).toMatchObject({ send: [], stop })
  })

  it('holds the line limit against unstarted slices only', () => {
    const big = (key: string, state: SliceState) => slice(key, { state, estimateAdded: 301 })
    expect(plan([big('S1', 'merged'), big('S2', 'running')]).stop).toBeNull()
  })

  it('allows exactly the line limit and the caps', () => {
    expect(plan([slice('S1', { estimateAdded: 300, spentUsd: 5 })], { stagesSpentUsd: 15 }).send).toEqual(['S1'])
  })
})
