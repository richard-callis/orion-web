import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ authError: null as string | null, request: vi.fn(async () => {}) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.authError) throw new Error(h.authError) }) }))
vi.mock('@/lib/graph-layout', () => ({ requestGraphLayout: h.request }))

import { POST } from './route'

beforeEach(() => { h.authError = null; h.request.mockClear() })

describe('POST /api/notes/graph-layout', () => {
  it('a caller who is not an admin gets 401 and nothing is requested', async () => {
    h.authError = 'Unauthorized'
    expect((await POST()).status).toBe(401)
    expect(h.request).not.toHaveBeenCalled()
  })
  it('an admin without MFA gets 403', async () => {
    h.authError = 'MFA verification required'
    expect((await POST()).status).toBe(403)
    expect(h.request).not.toHaveBeenCalled()
  })
  it('an admin gets 200 and the recompute is requested without the debounce', async () => {
    const res = await POST()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, queued: true })
    expect(h.request).toHaveBeenCalledWith(true)
  })
})
