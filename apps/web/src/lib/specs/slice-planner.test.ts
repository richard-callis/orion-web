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

const dispatcher = { paused: false, open: 0, max_open: 5, last_24h: 0, max_per_day: 20, usd_last_24h: 0, max_usd_per_day: 100 }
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
    [{ docsPrMerged: false }, 'waiting', 'the spec is planned'],
    [{ stages: approved('spec') }, 'running', 'the spec is draft, not tasked'],
    [{ stages: approved('tasks') }, 'running', 'the spec is planned, not tasked'],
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
  ])('sends %s', (_, slices, send) => {
    const result = plan(slices)
    expect(result.send).toEqual(send)
    // Every other unfinished slice has a reason.
    const unfinished = slices.filter(s => s.state !== 'merged' && s.state !== 'skipped' && !send.includes(s.key))
    expect(Object.keys(reasons(result)).sort()).toEqual(unfinished.map(s => s.key).sort())
  })

  it('says why each slice waits', () => {
    const slices = [p('S1', { state: 'running', paths: ['a'] }), p('S2', { paths: ['a/x'] }), slice('S3'), slice('S4', { dependsOn: ['S1', 'S3'] })]
    expect(reasons(plan(slices))).toEqual({
      S1: 'already running', S2: 'paths overlap with S1', S3: 'runs one at a time, after S1', S4: 'waits for S1, S3 to merge',
    })
    expect(reasons(plan([p('S1'), p('S2')], { limits: { ...limits, maxSlices: 1 } }))).toEqual({ S2: 'the limit of slices at once (1) is reached' })
    expect(reasons(plan([slice('S1')], { spec: { ...spec, paused: true } }))).toEqual({ S1: 'the spec is paused' })
  })

  it.each<[Partial<NonNullable<SliceFacts['dispatcher']>> | null, string[], string]>([
    [null, [], 'the dispatcher limits are not known'],
    [{ max_open: undefined }, [], 'the dispatcher limits are not known'],
    [{ paused: true }, [], 'the dispatcher is paused'],
    [{ open: 5 }, [], "the dispatcher's open limit is reached"],
    [{ open: 4 }, ['S1'], "the dispatcher's open limit is reached"],
    [{ last_24h: 20 }, [], "the dispatcher's daily limit is reached"],
    [{ last_24h: 19 }, ['S1'], "the dispatcher's daily limit is reached"],
    [{ usd_last_24h: 100 }, [], "the dispatcher's daily cost limit is reached"],
    [{ usd_last_24h: 80 }, [], 'paused at 80% of the daily cost limit'],
  ])('keeps to the dispatcher limits: %o', (over, send, reason) => {
    const result = plan([p('S1'), p('S2')], { dispatcher: over && { ...dispatcher, ...over } })
    expect(result.send).toEqual(send)
    expect(result.waiting.at(-1)?.reason).toBe(reason)
  })

  it('still sends just under the pause percentage', () => {
    expect(plan([slice('S1')], { dispatcher: { ...dispatcher, usd_last_24h: 79.9 } }).send).toEqual(['S1'])
  })

  it.each<[string, PlannedSlice[], number, NonNullable<ReturnType<typeof plan>['stop']>]>([
    ['an unknown dependency', [slice('S1'), slice('S2', { dependsOn: ['S9'] })], 0,
      { action: 'block', reason: 'unknown dependency in S2', slices: ['S2'] }],
    ['a cycle', [slice('S1', { dependsOn: ['S2'] }), slice('S2', { dependsOn: ['S1'] }), slice('S3')], 0,
      { action: 'block', reason: 'dependency cycle at S2', slices: ['S2'] }],
    ['a self-dependency', [slice('S1', { dependsOn: ['S1'] })], 0, { action: 'block', reason: 'dependency cycle at S1', slices: ['S1'] }],
    ['a slice over its cap', [slice('S1', { state: 'running', spentUsd: 5.01 }), slice('S2')], 0,
      { action: 'block', reason: 'S1 over the per-slice cap of $5', slices: ['S1'] }],
    ['a spec over its cap, stages and merged slices counted', [slice('S1', { state: 'merged', spentUsd: 9 }), slice('S2')], 12,
      { action: 'block', reason: 'the spec is over its cap of $20', slices: [] }],
    ['a slice over the line limit', [slice('S1'), slice('S2', { estimateAdded: 301 })], 0,
      { action: 'back_to_tasks', reason: 'split S2', slices: ['S2'] }],
  ])('stops the spec on %s', (_, slices, stagesSpentUsd, stop) => {
    expect(plan(slices, { stagesSpentUsd })).toMatchObject({ send: [], stop })
  })

  it('allows exactly the line limit and the caps', () => {
    expect(plan([slice('S1', { estimateAdded: 300, spentUsd: 5 })], { stagesSpentUsd: 15 }).send).toEqual(['S1'])
  })
})
