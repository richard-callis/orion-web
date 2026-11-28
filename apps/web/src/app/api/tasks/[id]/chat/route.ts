/**
 * /api/tasks/[id]/chat
 *
 * GET — Returns the task's feature rooms the caller is a member of, with all their
 *       messages and members.
 */
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireServiceAuth } from '@/lib/auth'

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // B3 fix: route had no auth — any caller could read any task's chat room contents
  let caller: Awaited<ReturnType<typeof requireServiceAuth>>
  try { caller = await requireServiceAuth(req) } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const task = await prisma.task.findUnique({
    where: { id: (await params).id },
    select: { feature: { select: { id: true } } },
  })

  const featureId = task?.feature?.id
  if (!featureId) return NextResponse.json({ rooms: [] })

  const rooms = await prisma.chatRoom.findMany({
    // A user sees only the feature rooms they are a member of (was: every room's
    // messages and members, admins and users alike). A service call (gateway token;
    // caller === null) has no user identity and keeps its existing access.
    where: caller ? { featureId, members: { some: { userId: caller.id } } } : { featureId },
    orderBy: { createdAt: 'asc' },
    include: {
      messages: {
        orderBy: { createdAt: 'asc' },
        include: {
          agent: { select: { id: true, name: true, type: true } },
          user: { select: { id: true, username: true, name: true } },
        },
      },
      members: {
        include: {
          agent: { select: { id: true, name: true } },
          user: { select: { id: true, username: true, name: true } },
        },
      },
    },
  })

  const formatted = (rooms as any[]).map(room => ({
    id: room.id,
    name: room.name,
    type: room.type,
    messages: room.messages.map((msg: any) => ({
      id: msg.id,
      senderType: msg.senderType,
      content: msg.content,
      attachments: msg.attachments,
      sender: msg.agent
        ? { type: 'agent' as const, id: msg.agent.id, name: msg.agent.name }
        : msg.user
          ? { type: 'user' as const, id: msg.user.id, name: msg.user.name || msg.user.username }
          : { type: 'system' as const, id: null, name: 'system' },
      createdAt: msg.createdAt.toISOString(),
    })),
    members: (room.members as any[]).map((m: any) => ({
      agentId: m.agentId,
      userId: m.userId,
      agent: m.agent ? { id: m.agent.id, name: m.agent.name } : null,
      user: m.user ? { id: m.user.id, name: m.user.name || m.user.username } : null,
    })),
  }))

  return NextResponse.json({ rooms: formatted })
}
