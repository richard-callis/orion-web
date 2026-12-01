import { describe, it, expect } from 'vitest'
import { planSavedLayout, engineProps, MAX_MISSING_FRACTION, PARTIAL_TICKS } from './graph-saved-layout'

const mk = (n: number, positioned: number) => Array.from({ length: n }, (_, i): any => (i < positioned ? { id: `n${i}`, x: i * 10, y: -i * 10 } : { id: `n${i}` }))

describe('planSavedLayout', () => {
  it('flag off: today\'s behaviour, nodes untouched', () => {
    const nodes = mk(5, 5)
    expect(planSavedLayout(nodes, [], false)).toEqual({ mode: 'live' })
    expect(nodes[2]).toMatchObject({ x: 20, y: -20 })
  })
  it('every node positioned: settled, positions kept, nothing pinned', () => {
    const nodes = mk(5, 5)
    expect(planSavedLayout(nodes, [], true)).toEqual({ mode: 'settled' })
    expect(nodes.every(n => n.fx === undefined)).toBe(true)
  })
  it('a few missing: placed beside a neighbour, the rest pinned for a short simulation', () => {
    const nodes = mk(10, 9)
    const plan = planSavedLayout(nodes, [{ source: 'n9', target: 'n3' }], true)
    expect(plan.mode).toBe('partial')
    expect(Math.hypot(nodes[9].x! - 30, nodes[9].y! + 30)).toBeCloseTo(12)
    if (plan.mode === 'partial') {
      expect(plan.pinned).toHaveLength(9)
      expect(nodes[3]).toMatchObject({ fx: 30, fy: -30 })
      expect(nodes[9].fx).toBeUndefined()
    }
  })
  it('an endpoint that force-graph already turned into a node object still finds its neighbour', () => {
    const nodes = mk(10, 9)
    planSavedLayout(nodes, [{ source: nodes[3], target: nodes[9] } as any], true)
    expect(Math.hypot(nodes[9].x! - 30, nodes[9].y! + 30)).toBeCloseTo(12)
  })
  it('too many missing (or none stored): falls back to live and drops the positions it had', () => {
    const nodes = mk(10, 10 - Math.ceil(10 * MAX_MISSING_FRACTION) - 1)
    expect(planSavedLayout(nodes, [], true)).toEqual({ mode: 'live' })
    expect(nodes.every(n => n.x === undefined)).toBe(true)
    expect(planSavedLayout(mk(4, 0), [], true)).toEqual({ mode: 'live' })
    expect(planSavedLayout([], [], true)).toEqual({ mode: 'live' })
  })
})

describe('planSavedLayout fallback boundary', () => {
  it('2 of 10 missing is still partial; 3 of 10 falls back to live', () => {
    expect(planSavedLayout(mk(10, 8), [], true).mode).toBe('partial')
    expect(planSavedLayout(mk(10, 7), [], true).mode).toBe('live')
  })
})

describe('engineProps', () => {
  it('live: today\'s engine settings, before and after load', () => {
    expect(engineProps({ mode: 'live' }, false)).toEqual({ cooldownTicks: 100, d3AlphaDecay: 0.0228 })
    expect(engineProps({ mode: 'live' }, true)).toEqual({ cooldownTicks: 100, d3AlphaDecay: 0.0228 })
  })
  it('settled: one quick tick on load, then today\'s settings so a drag reheats the graph as on main', () => {
    expect(engineProps({ mode: 'settled' }, false)).toEqual({ cooldownTicks: 1, d3AlphaDecay: 0.9 })
    expect(engineProps({ mode: 'settled' }, true)).toEqual({ cooldownTicks: 100, d3AlphaDecay: 0.0228 })
  })
  it('partial: a short run on load, then 100 ticks', () => {
    expect(engineProps({ mode: 'partial', pinned: [] }, false)).toEqual({ cooldownTicks: PARTIAL_TICKS, d3AlphaDecay: 1 - Math.pow(0.1, 1 / PARTIAL_TICKS) })
    expect(engineProps({ mode: 'partial', pinned: [] }, true)).toEqual({ cooldownTicks: 100, d3AlphaDecay: 0.0228 })
  })
})
