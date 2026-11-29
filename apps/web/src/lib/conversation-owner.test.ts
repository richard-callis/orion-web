/**
 * assertConversationOwner — only the owner reads or writes a conversation;
 * admins get no bypass (legacy rows without an owner stay admin-only).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const { token, admin, prisma } = vi.hoisted(() => ({
  token: { current: null as null | { sub: string } },
  admin: { current: false },
  prisma: { conversation: { findUnique: vi.fn() } },
}))
vi.mock('./session-token', () => ({ getSessionToken: vi.fn(async () => token.current) }))
vi.mock('./auth', () => ({
  requireAdmin: vi.fn(async () => { if (!admin.current) throw new Error('Unauthorized'); return { id: token.current?.sub } }),
}))
vi.mock('./db', () => ({ prisma }))

import { assertConversationOwner } from './conversation-owner'

const check = async () => {
  const res = await assertConversationOwner(new NextRequest('http://x/api/chat/conversations/c1'), 'c1')
  return res instanceof NextResponse ? res.status : 200
}

beforeEach(() => {
  token.current = null
  admin.current = false
  prisma.conversation.findUnique.mockReset().mockResolvedValue({ id: 'c1', metadata: { ownerId: 'owner' } })
})

describe('assertConversationOwner', () => {
  it('lets the owner in', async () => {
    token.current = { sub: 'owner' }
    expect(await check()).toBe(200)
  })

  it('403 for another user', async () => {
    token.current = { sub: 'other' }
    expect(await check()).toBe(403)
  })

  it('403 for an admin who is not the owner', async () => {
    token.current = { sub: 'admin-2' }
    admin.current = true
    expect(await check()).toBe(403)
  })

  it('401 without a session', async () => {
    expect(await check()).toBe(401)
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled()
  })

  it('keeps legacy rows without an owner admin-only', async () => {
    prisma.conversation.findUnique.mockResolvedValue({ id: 'c1', metadata: null })
    token.current = { sub: 'u1' }
    expect(await check()).toBe(403)
    admin.current = true
    expect(await check()).toBe(200)
  })
})
