/** Opening and closing the More sheet. No DOM env in this repo: call BottomNav with minimal hooks and drive its handlers. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

const h = vi.hoisted(() => ({
  path: '/tasks',
  slot: 0,
  state: [] as unknown[],
  deps: [] as unknown[][],
  effects: [] as (() => void)[],
}))
vi.mock('react', async original => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const i = h.slot++
    if (!(i in h.state)) h.state[i] = initial
    return [h.state[i], (next: unknown) => { h.state[i] = next }]
  },
  useEffect: (effect: () => void, deps: unknown[]) => {
    const i = h.slot++
    if (h.deps[i] && deps.every((d, n) => d === h.deps[i][n])) return
    h.deps[i] = deps
    h.effects.push(effect)
  },
}))
vi.mock('./menu-state', () => ({
  useMenu: () => ({ pathname: h.path, isAdmin: true, loading: false, counts: {} }),
  CountBadge: () => null,
}))

import { BottomNav, MenuSheet } from './BottomNav'

let widen: () => void
beforeEach(() => {
  Object.assign(h, { path: '/tasks', state: [], deps: [], effects: [] })
  const mq = { matches: false, addEventListener: (_: string, f: () => void) => { widen = () => { mq.matches = true; f() } }, removeEventListener: () => {} }
  vi.stubGlobal('matchMedia', () => mq)
})

const pass = () => { h.slot = 0; return (BottomNav().props.children as unknown[]).flat() as ReactElement<Record<string, any>>[] }
/** Render, run the effects that are due, and render what they left. */
const render = () => { pass(); h.effects.splice(0).forEach(f => f()); return pass() }
const sheet = () => render().find(el => el && el.type === MenuSheet)
const openSheet = () => render().find(el => el && el.type === 'button')!.props.onClick({ currentTarget: { focus: () => {} } })

describe('More sheet', () => {
  it('opens from More and closes when the sheet asks', () => {
    expect(sheet()).toBeUndefined()
    openSheet()
    expect(sheet()).toBeDefined()
    sheet()!.props.onClose()
    expect(sheet()).toBeUndefined()
  })

  it('closes on navigation, and stays closed back on the page it was opened on', () => {
    openSheet()
    expect(sheet()).toBeDefined()
    h.path = '/agents'
    expect(sheet()).toBeUndefined()
    h.path = '/tasks'
    expect(sheet()).toBeUndefined()
  })

  it('closes when the window widens to the desktop layout', () => {
    openSheet()
    expect(sheet()).toBeDefined()
    widen()
    expect(sheet()).toBeUndefined()
  })
})
