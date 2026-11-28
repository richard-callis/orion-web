/**
 * GET /api/tasks/[id]/chat — a user sees only the feature rooms they belong to
 * (admins included); a gateway-token service call keeps its access.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { requireServiceAuth, prisma } = vi.hoisted(() => ({
  requireServiceAuth: vi.fn(),
  prisma: { task: { findUnique: vi.fn() }, chatRoom: { findMany: vi.fn() } },
}))
vi.mock('@/lib/auth', () => ({ requireServiceAuth }))
vi.mock('@/lib/db', () => ({ prisma }))

import { GET } from './route'

const call = () => GET(new NextRequest('http://x/api/tasks/t1/chat'), { params: Promise.resolve({ id: 't1' }) })
const whereOf = () => prisma.chatRoom.findMany.mock.calls[0][0].where

beforeEach(() => {
  prisma.task.findUnique.mockReset().mockResolvedValue({ feature: { id: 'f1' } })
  prisma.chatRoom.findMany.mockReset().mockResolvedValue([])
  requireServiceAuth.mockReset()
})

describe('GET /api/tasks/[id]/chat', () => {
  it('rejects unauthenticated callers', async () => {
    requireServiceAuth.mockRejectedValue(new Error('Unauthorized'))
    await expect(call()).rejects.toMatchObject({ status: 401 })
    expect(prisma.chatRoom.findMany).not.toHaveBeenCalled()
  })

  it.each(['user', 'admin'])('scopes a %s to their own feature rooms', async (role) => {
    requireServiceAuth.mockResolvedValue({ id: 'u1', role })
    expect((await call()).status).toBe(200)
    expect(whereOf()).toEqual({ featureId: 'f1', members: { some: { userId: 'u1' } } })
  })

  it('keeps gateway-token service access', async () => {
    requireServiceAuth.mockResolvedValue(null)
    await call()
    expect(whereOf()).toEqual({ featureId: 'f1' })
  })
})
