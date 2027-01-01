/** PUT /api/agents/[id] — the edit form's nulls for a human agent without a role. */
import { describe, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({ agent: { findUnique: vi.fn(), update: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'u1', role: 'admin' }),
  requireAdmin: async () => ({ id: 'u1', role: 'admin' }),
  assertCanModify: async () => {},
}))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(), getClientIp: vi.fn(), getUserAgent: vi.fn() }))

import { PUT } from './route'

describe('PUT /api/agents/[id]', () => {
  it('clears the role and model settings, and keeps other metadata', async () => {
    db.agent.findUnique.mockResolvedValue({ createdBy: 'u1', metadata: { archived: true, contextConfig: { llm: 'x' } } })
    db.agent.update.mockResolvedValue({ id: 'a1' })
    const req = new NextRequest('http://x/api/agents/a1', { method: 'PUT', body: JSON.stringify({ type: 'human', role: null, description: 'Does things', metadata: null }) })

    const res = await PUT(req, { params: Promise.resolve({ id: 'a1' }) })

    expect(res.status).toBe(200)
    expect(db.agent.update.mock.calls[0][0].data).toEqual({ type: 'human', role: null, description: 'Does things', metadata: { archived: true } })
  })
})
