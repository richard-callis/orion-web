/**
 * /api/chatrooms/[id]/goals
 *
 * GET  — Return all goals for the room ordered by createdAt desc
 * POST — Create a new active goal (abandons any existing active goal first)
 */
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRoomMember } from '@/lib/room-access'

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  // Members only (was: no auth at all)
  const access = await requireRoomMember(id)
  if (access instanceof NextResponse) return access

  const goals = await prisma.roomGoal.findMany({
    where: { roomId: id },
    orderBy: { createdAt: 'desc' },
  })

  return NextResponse.json({ goals })
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const access = await requireRoomMember(id)
  if (access instanceof NextResponse) return access
  const userId = access.userId

  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) return NextResponse.json({ error: 'text is required' }, { status: 400 })

  // Abandon any existing active goal
  await prisma.roomGoal.updateMany({
    where: { roomId: id, status: 'active' },
    data: { status: 'abandoned', completedAt: new Date() },
  })

  // Create new goal
  const goal = await prisma.roomGoal.create({
    data: {
      roomId: id,
      text,
      status: 'active',
      setBy: userId,
    },
  })

  // Post system message and store its ID on the goal
  const msg = await prisma.chatMessage.create({
    data: { roomId: id, senderType: 'system', content: `🎯 Goal set: ${text}` },
  })

  const goalWithMsg = await prisma.roomGoal.update({
    where: { id: goal.id },
    data: { startMessageId: msg.id },
  })

  // Publish via Redis SSE so UI updates in real-time
  try {
    const { publishChatMessage } = await import('@/lib/chat-redis')
    await publishChatMessage(id, {
      id: msg.id,
      senderType: 'system',
      content: msg.content,
      attachments: null,
      sender: { type: 'system', id: null, name: 'System' },
      createdAt: msg.createdAt.toISOString(),
    })
  } catch { /* redis optional */ }

  return NextResponse.json({ goal: goalWithMsg }, { status: 201 })
}
