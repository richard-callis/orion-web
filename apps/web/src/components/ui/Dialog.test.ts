import { describe, it, expect, vi } from 'vitest'

// No DOM env in this repo: call the component with inert hooks and drive its backdrop handler.
vi.mock('react', async original => ({ ...(await original<object>()), useRef: (v: unknown) => ({ current: v }), useEffect: () => {} }))

import { Dialog } from './Dialog'

describe('Dialog backdrop', () => {
  it('closes on a press outside the panel only, and stops that press from moving focus', () => {
    const onClose = vi.fn()
    const { onMouseDown } = Dialog({ onClose, children: null }).props
    const backdrop = {}
    const press = (target: object) => {
      const e = { target, currentTarget: backdrop, preventDefault: vi.fn() }
      onMouseDown(e)
      return e.preventDefault
    }
    expect(press({})).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(press(backdrop)).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
