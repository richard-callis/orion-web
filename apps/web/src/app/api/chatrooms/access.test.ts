/**
 * Chat rooms are members-only, admins included: the read/act handlers under
 * /api/chatrooms/[id]/* go through requireRoomMember.
 * 401 without a session, 403 for a non-member (user or admin), success for a member.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { session, prisma, serviceAuth, compactRoom, subscribeToChatRoom, triggerRoomAgentReplies } = vi.hoisted(() => ({
  session: { current: null as null | { user: { id: string; role: string; username?: string } } },
  serviceAuth: { mode: 'none' as 'none' | 'gateway' },
  compactRoom: vi.fn(async () => {}),
  subscribeToChatRoom: vi.fn(async () => async () => {}),
  triggerRoomAgentReplies: vi.fn(async () => {}),
  prisma: {
    chatRoomMember: { findFirst: vi.fn(), delete: vi.fn(), create: vi.fn() },
    chatRoom: { findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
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
  requireServiceAuth: vi.fn(async () => {
    if (session.current) return session.current.user
    if (serviceAuth.mode === 'gateway') return null
    throw new Error('Unauthorized')
  }),
  isExecutorServiceCall: () => false,
}))
vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/lib/room-agents', () => ({ triggerRoomAgentReplies }))
vi.mock('@/lib/typing-state', () => ({ getTyping: () => [] }))
vi.mock('@/lib/chat-redis', () => ({ subscribeToChatRoom, publishChatMessage: vi.fn() }))
vi.mock('@/lib/compaction', () => ({ compactRoom }))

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
  ['DELETE join (leave)', () => join.DELETE(req('/join', 'DELETE'), ctx), 200],
]

/** Room contents must not be fetched (or streamed/compacted) before the gate says yes. */
const expectNothingRead = () => {
  expect(prisma.chatRoom.findUnique).not.toHaveBeenCalled()
  expect(prisma.chatMessage.findMany).not.toHaveBeenCalled()
  expect(prisma.roomGoal.findMany).not.toHaveBeenCalled()
  expect(compactRoom).not.toHaveBeenCalled()
  expect(subscribeToChatRoom).not.toHaveBeenCalled()
}

beforeEach(() => {
  for (const model of Object.values(prisma)) for (const fn of Object.values(model)) fn.mockReset()
  for (const fn of [compactRoom, subscribeToChatRoom, triggerRoomAgentReplies]) fn.mockClear()
  serviceAuth.mode = 'none'
  // Membership of this room only — a route checking the wrong id (e.g. a goalId) gets null.
  prisma.chatRoomMember.findFirst.mockImplementation(async ({ where }) =>
    where.roomId === ROOM && where.userId === 'member' ? { id: 'm1', userId: 'member', agentId: null } : null)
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
    expectNothingRead()
  })

  it('403 for a non-member user', async () => {
    session.current = { user: { id: 'outsider', role: 'user' } }
    expect((await call()).status).toBe(403)
    expectNothingRead()
  })

  it('403 for a non-member admin', async () => {
    session.current = { user: { id: 'admin-2', role: 'admin' } }
    expect((await call()).status).toBe(403)
    expectNothingRead()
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

describe('POST [id]/invite by a non-member', () => {
  it('403 (not 409) when naming an existing member', async () => {
    session.current = { user: { id: 'outsider', role: 'user' } }
    expect((await invite.POST(req('/invite', 'POST', { userId: 'member' }), ctx)).status).toBe(403)
  })

  it('403 (not 404) for a room that does not exist', async () => {
    session.current = { user: { id: 'outsider', role: 'user' } }
    prisma.chatRoom.findUnique.mockResolvedValue(null)
    expect((await invite.POST(req('/invite', 'POST', { userId: 'u9' }), ctx)).status).toBe(403)
  })
})

describe('PATCH/DELETE [id] (management)', () => {
  beforeEach(() => {
    prisma.chatRoom.findUnique.mockResolvedValue({
      id: ROOM, name: 'r', type: 'general', createdBy: 'member', members: [{ userId: 'member', role: 'lead' }],
      messages: [{ id: 'x1', content: 'secret' }],
    })
    prisma.chatRoom.update.mockResolvedValue({
      id: ROOM, name: 'renamed', description: null, type: 'general', updatedAt: new Date(),
      messages: [{ id: 'x1', content: 'secret' }],
    })
  })

  it('401 without a session', async () => {
    session.current = null
    expect((await room.PATCH(req('', 'PATCH', { name: 'renamed' }), ctx)).status).toBe(401)
    expect((await room.DELETE(req('', 'DELETE'), ctx)).status).toBe(401)
    expect(prisma.chatRoom.update).not.toHaveBeenCalled()
    expect(prisma.chatRoom.delete).not.toHaveBeenCalled()
  })

  it('PATCH returns room metadata only, never message contents', async () => {
    session.current = { user: { id: 'member', role: 'user' } }
    const res = await room.PATCH(req('', 'PATCH', { name: 'renamed' }), ctx)
    expect(res.status).toBe(200)
    expect(Object.keys(await res.json()).sort()).toEqual(['description', 'id', 'name', 'updatedAt'])
  })

  it('DELETE returns 204 with an empty body', async () => {
    session.current = { user: { id: 'member', role: 'user' } }
    const res = await room.DELETE(req('', 'DELETE'), ctx)
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')
  })
})

describe('GET stream after the member leaves', () => {
  it('closes an open stream on the next membership re-check', async () => {
    vi.useFakeTimers()
    try {
      session.current = { user: { id: 'member', role: 'user' } }
      const res = await stream.GET(req('/stream'), ctx)
      const reader = res.body!.getReader()
      expect((await reader.read()).done).toBe(false) // "connected"
      prisma.chatRoomMember.findFirst.mockResolvedValue(null) // kicked / left elsewhere
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await reader.read()).done).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('service and agent access', () => {
  it('a gateway-token service call can still post to a room', async () => {
    session.current = null
    serviceAuth.mode = 'gateway'
    const res = await messages.POST(req('/messages', 'POST', { content: 'notice' }), ctx)
    expect(res.status).toBe(201)
    expect(prisma.chatMessage.create.mock.calls[0][0].data.senderType).toBe('system')
  })

  it("a member's post still wakes the room's agent members", async () => {
    session.current = { user: { id: 'member', role: 'user' } }
    prisma.chatMessage.create.mockResolvedValue({ id: 'x2', senderType: 'human', content: 'hi', createdAt: new Date(), agent: null, user: null })
    expect((await messages.POST(req('/messages', 'POST', { content: 'hi' }), ctx)).status).toBe(201)
    expect(triggerRoomAgentReplies).toHaveBeenCalledWith(ROOM, 'hi')
  })
})

describe('POST [id]/join', () => {
  it('no longer exists — self-join would bypass membership', () => {
    expect('POST' in join).toBe(false)
    expect(typeof join.DELETE).toBe('function')
  })
})
