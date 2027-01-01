/**
 * System rooms are members-only like every room, so active admins are seeded as
 * real members (no admin bypass) — and then see them in their own room list.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

type Member = { roomId: string; userId?: string | null; agentId?: string | null; role: string }

const { db, prisma, user } = vi.hoisted(() => {
  const db = {
    rooms: [] as Array<{ id: string; featureId: string; name: string; type?: string; createdBy?: string; metadata?: Record<string, unknown> | null; messages?: Array<{ senderType: string }> }>,
    features: [] as Array<{ id: string; title: string }>,
    settings: new Map<string, string>(),
    members: [] as Member[],
    users: [] as Array<{ id: string; role: string; active: boolean }>,
  }
  let seq = 0
  const id = (p: string) => `${p}-${++seq}`
  const prisma = {
    epic: { findFirst: vi.fn(async () => (db.features.length ? { id: 'epic-1' } : null)), create: vi.fn(async () => ({ id: 'epic-1' })) },
    feature: {
      findFirst: vi.fn(async ({ where }: any) => db.features.find(f => f.title === where.title) ?? null),
      create: vi.fn(async ({ data }: any) => { const f = { id: id('feat'), plan: 'x', ...data }; db.features.push(f); return f }),
      findUnique: vi.fn(async ({ where }: any) => ({ title: `Feature ${where.id}` })),
      update: vi.fn(),
    },
    chatRoom: {
      findFirst: vi.fn(async ({ where }: any) => db.rooms.find(r => r.featureId === where.featureId) ?? null),
      create: vi.fn(async ({ data }: any) => { const r = { id: id('room'), ...data }; db.rooms.push(r); return r }),
      findUnique: vi.fn(async ({ where }: any) => db.rooms.find(r => r.featureId === where.featureId) ?? null),
      findMany: vi.fn(async ({ where }: any) => db.rooms
        .filter(r => !where.featureId || r.featureId === where.featureId)
        .filter(r => !where.metadata || r.metadata?.[where.metadata.path[0]] === where.metadata.equals)
        .filter(r => !where.OR || where.OR.some((c: any) =>
          typeof c.createdBy === 'string' ? r.createdBy === c.createdBy
            : c.createdBy.in ? c.createdBy.in.includes(r.createdBy)
            : !c.createdBy.notIn.includes(r.createdBy)
              && !(r.messages ?? []).some(m => m.senderType === c.messages.none.senderType)))
        .filter(r => (!where.members ? true : where.members.none
          ? r.type === where.type && !db.members.some(m => m.roomId === r.id && m.userId)
          : db.members.some(m => m.roomId === r.id && m.userId === where.members.some.userId)))
        .map(r => ({ ...r, messages: [], members: [] }))),
      update: vi.fn(async ({ where, data }: any) => { const r = db.rooms.find(x => x.id === where.id)!; Object.assign(r, data); return r }),
    },
    task: { findUnique: vi.fn(async () => ({ feature: { id: 'feat-w' } })) },
    agentMessage: { create: vi.fn(async () => ({})) },
    systemSetting: {
      upsert: vi.fn(async ({ where, create }: any) => { db.settings.set(where.key, create.value) }),
      findUnique: vi.fn(async ({ where }: any) => (db.settings.has(where.key) ? { key: where.key, value: db.settings.get(where.key) } : null)),
      findMany: vi.fn(async ({ where }: any) =>
        [...db.settings].filter(([k]) => where.key.in.includes(k)).map(([key, value]) => ({ key, value }))),
      create: vi.fn(),
    },
    agent: { findMany: vi.fn(async ({ where }: any) => [{ id: 'warden', name: 'Warden' }, { id: 'agent-1', name: 'Agent 1' }, { id: 'mentor', name: 'Mentor' }]
      .filter(a => !where?.name || where.name.in.includes(a.name))) },
    user: {
      findMany: vi.fn(async ({ where }: any) =>
        db.users.filter(u => !where || (u.role === where.role && u.active === where.active)).map(u => ({ id: u.id }))),
    },
    chatRoomMember: {
      upsert: vi.fn(async ({ where, create }: any) => {
        const key = where.roomId_userId ?? where.roomId_agentId
        const exists = db.members.some(m => m.roomId === key.roomId
          && (key.userId ? m.userId === key.userId : m.agentId === key.agentId))
        if (!exists) db.members.push(create)
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        db.members = db.members.filter(m => !(m.userId === where.userId && where.roomId.in.includes(m.roomId)))
      }),
    },
  }
  return { db, prisma, user: { current: null as null | { id: string; role: string } } }
})

vi.mock('./db', () => ({ prisma }))
vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('next-auth', () => ({ getServerSession: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  authOptions: {}, getCurrentUser: vi.fn(async () => user.current), requireServiceAuth: vi.fn(async () => user.current),
}))
vi.mock('@/lib/seed-system-agents', () => ({ getPlannerAgentId: vi.fn(), getEnvironmentSMEAgentId: vi.fn() }))
vi.mock('@/lib/room-agents', () => ({ triggerRoomAgentReplies: vi.fn() }))

import { ensureSystemEpic, syncSystemRoomMembership } from './seed-system-epic'
import { GET } from '@/app/api/chatrooms/route'
import { GET as getTaskChat } from '@/app/api/tasks/[id]/chat/route'
import { findOrCreateFeatureRoom } from '@/worker/db-helpers'

const executionRoom = () => db.settings.get('system.room.execution')!
const isMember = (roomId: string, userId: string) => db.members.some(m => m.roomId === roomId && m.userId === userId)

beforeEach(() => {
  db.rooms = []
  db.features = []
  db.settings.clear()
  db.members = []
  db.users = [
    { id: 'admin-1', role: 'admin', active: true },
    { id: 'admin-off', role: 'admin', active: false },
    { id: 'user-1', role: 'user', active: true },
  ]
  user.current = null
})

describe('ensureSystemEpic — admin membership of system rooms', () => {
  it('makes every active admin a member of system.room.execution (and no one else)', async () => {
    await ensureSystemEpic()
    expect(isMember(executionRoom(), 'admin-1')).toBe(true)
    expect(isMember(executionRoom(), 'admin-off')).toBe(false)
    expect(isMember(executionRoom(), 'user-1')).toBe(false)
  })

  it('makes Mentor a member of the operations room, where it posts its proposals', async () => {
    await ensureSystemEpic()
    const roomId = db.settings.get('system.room.operations')!
    expect(db.members.some(m => m.roomId === roomId && m.agentId === 'mentor')).toBe(true)
  })

  it('is idempotent across restarts', async () => {
    await ensureSystemEpic()
    const count = db.members.length
    await ensureSystemEpic()
    expect(db.members.length).toBe(count)
  })

  it('then lists the execution room for that admin in GET /api/chatrooms', async () => {
    await ensureSystemEpic()
    user.current = { id: 'admin-1', role: 'admin' }
    const { rooms } = await (await GET(new NextRequest('http://x/api/chatrooms'))).json()
    expect(rooms.map((r: { id: string }) => r.id)).toContain(executionRoom())
    user.current = { id: 'user-1', role: 'user' }
    expect((await (await GET(new NextRequest('http://x/api/chatrooms'))).json()).rooms).toEqual([])
  })
})

describe('syncSystemRoomMembership', () => {
  it('adds a newly promoted admin and removes a demoted one', async () => {
    await ensureSystemEpic()
    await syncSystemRoomMembership('user-1', true)
    expect(isMember(executionRoom(), 'user-1')).toBe(true)
    await syncSystemRoomMembership('user-1', false)
    expect(db.members.some(m => m.userId === 'user-1')).toBe(false)
    expect(isMember(executionRoom(), 'admin-1')).toBe(true)
  })

  it('adds a new admin to, and removes a demoted one from, an adminManaged feature room', async () => {
    const roomId = (await findOrCreateFeatureRoom('feat-w', 'agent-1'))!
    db.users.push({ id: 'admin-new', role: 'admin', active: true })
    await syncSystemRoomMembership('admin-new', true)
    expect(isMember(roomId, 'admin-new')).toBe(true)
    await syncSystemRoomMembership('admin-new', false)
    expect(isMember(roomId, 'admin-new')).toBe(false)
    expect(isMember(roomId, 'admin-1')).toBe(true)
  })
})

describe('feature rooms with no human member', () => {
  const taskChatRooms = async (who: { id: string; role: string }) => {
    user.current = who
    const res = await getTaskChat(new NextRequest('http://x/api/tasks/t1/chat'), { params: Promise.resolve({ id: 't1' }) })
    return (await res.json()).rooms.map((r: { id: string }) => r.id)
  }

  it('a worker-created feature room appears in GET /api/tasks/[id]/chat for an active admin only', async () => {
    const roomId = await findOrCreateFeatureRoom('feat-w', 'agent-1')
    expect(await taskChatRooms({ id: 'admin-1', role: 'admin' })).toEqual([roomId])
    expect(await taskChatRooms({ id: 'admin-off', role: 'admin' })).toEqual([])
    expect(await taskChatRooms({ id: 'user-1', role: 'user' })).toEqual([])
  })

  it('ensureSystemEpic backfills admins into agent-only feature rooms, not into rooms with a human member', async () => {
    db.rooms.push(
      { id: 'orphan', featureId: 'f-a', name: 'A', type: 'feature', createdBy: 'agent-1' },
      { id: 'owned', featureId: 'f-b', name: 'B', type: 'feature', createdBy: 'user-1' },
    )
    db.members.push({ roomId: 'orphan', agentId: 'agent-1', role: 'member' }, { roomId: 'owned', userId: 'user-1', role: 'lead' })
    await ensureSystemEpic()
    expect(isMember('orphan', 'admin-1')).toBe(true)
    expect(isMember('orphan', 'admin-off')).toBe(false)
    expect(isMember('owned', 'admin-1')).toBe(false)
    expect(db.rooms.find(r => r.id === 'orphan')!.metadata).toEqual({ adminManaged: true })
  })

  it('does not give admins a user-created feature room that its creator left', async () => {
    db.rooms.push({ id: 'left', featureId: 'f-c', name: 'C', type: 'feature', createdBy: 'user-1' })
    db.members.push({ roomId: 'left', agentId: 'agent-1', role: 'member' })
    await ensureSystemEpic()
    expect(db.members.some(m => m.roomId === 'left' && m.userId)).toBe(false)
  })

  it('backfills a room created by a deleted agent, not one by a deleted user with a human message', async () => {
    db.rooms.push(
      { id: 'gone-agent', featureId: 'f-d', name: 'D', type: 'feature', createdBy: 'deleted-agent', messages: [{ senderType: 'agent' }] },
      { id: 'gone-user', featureId: 'f-e', name: 'E', type: 'feature', createdBy: 'deleted-user', messages: [{ senderType: 'human' }] },
    )
    await ensureSystemEpic()
    expect(isMember('gone-agent', 'admin-1')).toBe(true)
    expect(db.rooms.find(r => r.id === 'gone-agent')!.metadata).toEqual({ adminManaged: true })
    expect(db.members.some(m => m.roomId === 'gone-user' && m.userId)).toBe(false)
  })

  it('backfills an adminManaged room only once, so an admin who left stays out', async () => {
    db.rooms.push({ id: 'orphan', featureId: 'f-a', name: 'A', type: 'feature', createdBy: 'agent-1' })
    await ensureSystemEpic()
    db.members = db.members.filter(m => !(m.roomId === 'orphan' && m.userId === 'admin-1'))
    await ensureSystemEpic()
    expect(isMember('orphan', 'admin-1')).toBe(false)
  })
})
