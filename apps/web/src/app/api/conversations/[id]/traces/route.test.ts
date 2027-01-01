/** A conversation trace is readable by the conversation's owner only. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ callerId: null as string | null, findTraces: vi.fn(async () => []) }))

vi.mock('@/lib/session-token', () => ({
  getSessionToken: async () => (h.callerId ? { sub: h.callerId } : null),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: async () => { throw new Error('Unauthorized') },
  // Accepts any logged-in caller, so a route that only checks login fails these tests with 200.
  requireServiceAuth: async () => {
    if (!h.callerId) throw new Error('Unauthorized')
    return { id: h.callerId, role: 'user' }
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findUnique: async () => ({ id: 'c1', metadata: { ownerId: 'owner' } }) },
    agentTrace: { findMany: h.findTraces },
  },
}))

import { GET } from './route'

const get = () =>
  GET(new NextRequest('http://example.com/api/conversations/c1/traces'), { params: Promise.resolve({ id: 'c1' }) })

beforeEach(() => { h.callerId = null; h.findTraces.mockClear() })

describe('GET /api/conversations/[id]/traces', () => {
  it.each([[null, 401], ['someone-else', 403]])('refuses caller %s with %i', async (callerId, status) => {
    h.callerId = callerId
    expect((await get()).status).toBe(status)
    expect(h.findTraces).not.toHaveBeenCalled()
  })

  it('returns the trace to the owner', async () => {
    h.callerId = 'owner'
    expect((await get()).status).toBe(200)
    expect(h.findTraces).toHaveBeenCalled()
  })
})
