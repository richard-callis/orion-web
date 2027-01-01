/** POST /api/agents — the create form's description is written. */
import { describe, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({ agent: { create: vi.fn(async () => ({ id: 'a1' })) } }))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({ id: 'u1' }), requireAuth: async () => ({ id: 'u1' }), requireServiceAuth: async () => null }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => {}) }))

import { POST } from './route'

describe('POST /api/agents', () => {
  it('writes the description', async () => {
    const body = JSON.stringify({ name: 'Agent', type: 'human', description: 'Does things' })
    expect((await POST(new NextRequest('http://x/api/agents', { method: 'POST', body }))).status).toBe(201)
    expect(db.agent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ description: 'Does things' }) })
  })
})
