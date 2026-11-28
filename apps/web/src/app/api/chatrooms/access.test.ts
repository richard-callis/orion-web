/**
 * Chat rooms are members-only, admins included: every /api/chatrooms/[id]/*
 * handler that reads or acts on a room goes through requireRoomMember.
 * 401 without a session, 403 for a non-member (user or admin), success for a member.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { session, prisma } = vi.hoisted(() => ({
  session: { current: null as null | { user: { id: string; role: string } } },
  prisma: {
    chatRoomMember: { findFirst: vi.fn(), delete: vi.fn(), create: vi.fn() },
    chatRoom: { findUnique: vi.fn(), update: vi.fn() },
    chatMessage: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
    roomGoal: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    user: { findMany: vi.fn(), findUnique: vi.fn() },
    agent: { findMany: vi.fn(), findUnique: vi.fn() },
  },
}))

vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => session.current) }))
vi.mock('@/lib/auth', () => ({
  authOptions: {},
  getCurrentUser: vi.fn(async () => session.current?.user ?? null),
  requireServiceAuth: vi.fn(async () => { throw new Error('Unauthorized') }),
  isExecutorServiceCall: () => false,
}))
vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/lib/room-agents', () => ({ triggerRoomAgentReplies: vi.fn(async () => {}) }))
vi.mock('@/lib/typing-state', () => ({ getTyping: () => [] }))
vi.mock('@/lib/chat-redis', () => ({ subscribeToChatRoom: vi.fn(async () => async () => {}), publishChatMessage: vi.fn() }))
vi.mock('@/lib/compaction', () => ({ compactRoom: vi.fn(async () => {}) }))

import * as room from './[id]/route'
import * as messages from './[id]/messages/route'
import * as stream from './[id]/stream/route'
import * as typing from './[id]/typing/route'
import * as members from './[id]/members/route'
import * as goals from './[id]/goals/route'
import * as goal from './[id]/goals/[goalId]/route'
import * as compact from './[id]/compact/route'
import * as invite from './[id]/invite/route'
import * as join from './[id]/join/route'

const ROOM = 'room-1'
const req = (path: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://x/api/chatrooms/${ROOM}${path}`, {
    method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  })
const ctx = { params: Promise.resolve({ id: ROOM, goalId: 'g1' }) }

const endpoints: Array<[string, () => Promise<Response>, number]> = [
  ['GET [id]', () => room.GET(req(''), ctx), 200],
  ['GET messages', () => messages.GET(req('/messages'), ctx), 200],
  ['GET stream', () => stream.GET(req('/stream'), ctx), 200],
  ['GET typing', () => typing.GET(req('/typing'), ctx), 200],
  ['GET members', () => members.GET(req('/members'), ctx), 200],
  ['DELETE members', () => members.DELETE(req('/members?agentId=a1', 'DELETE'), ctx), 200],
  ['GET goals', () => goals.GET(req('/goals'), ctx), 200],
  ['POST goals', () => goals.POST(req('/goals', 'POST', { text: 'ship it' }), ctx), 201],
  ['PATCH goals/[goalId]', () => goal.PATCH(req('/goals/g1', 'PATCH', { status: 'completed' }), ctx), 200],
  ['POST compact', () => compact.POST(req('/compact', 'POST'), ctx), 200],
  ['POST invite', () => invite.POST(req('/invite', 'POST', { userId: 'u9' }), ctx), 200],
]

beforeEach(() => {
  for (const model of Object.values(prisma)) for (const fn of Object.values(model)) fn.mockReset()
  prisma.chatRoomMember.findFirst.mockImplementation(async ({ where }) =>
    where.userId === 'member' ? { userId: 'member', agentId: null } : null)
  prisma.chatRoom.findUnique.mockResolvedValue({
    id: ROOM, name: 'r', type: 'general', createdAt: new Date(), updatedAt: new Date(), metadata: null,
    members: [{ id: 'm1', userId: 'member', agentId: null }, { id: 'm2', userId: null, agentId: 'a1' }],
    messages: [{ id: 'x1', senderType: 'human', content: 'secret', createdAt: new Date(), agent: null, user: null }],
  })
  prisma.chatMessage.findMany.mockResolvedValue([])
  prisma.chatMessage.count.mockResolvedValue(1)
  prisma.chatMessage.create.mockResolvedValue({ id: 'x2', content: 'c', createdAt: new Date() })
  prisma.roomGoal.findMany.mockResolvedValue([])
  prisma.roomGoal.findUnique.mockResolvedValue({ id: 'g1', roomId: ROOM })
  prisma.roomGoal.create.mockResolvedValue({ id: 'g1' })
  prisma.user.findMany.mockResolvedValue([])
  prisma.agent.findMany.mockResolvedValue([])
})

describe.each(endpoints)('%s', (_name, call, okStatus) => {
  it('401 without a session', async () => {
    session.current = null
    expect((await call()).status).toBe(401)
  })

  it('403 for a non-member user', async () => {
    session.current = { user: { id: 'outsider', role: 'user' } }
    expect((await call()).status).toBe(403)
  })

  it('403 for a non-member admin', async () => {
    session.current = { user: { id: 'admin-2', role: 'admin' } }
    const res = await call()
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).not.toContain('secret')
  })

  it('succeeds for a member', async () => {
    session.current = { user: { id: 'member', role: 'user' } }
    expect((await call()).status).toBe(okStatus)
  })
})

describe('GET [id] for a member', () => {
  it('returns the room messages', async () => {
    session.current = { user: { id: 'member', role: 'user' } }
    const body = await (await room.GET(req(''), ctx)).json()
    expect(body.messages[0].content).toBe('secret')
  })
})

describe('POST [id]/join', () => {
  it('no longer exists — self-join would bypass membership', () => {
    expect('POST' in join).toBe(false)
    expect(typeof join.DELETE).toBe('function')
  })
})
