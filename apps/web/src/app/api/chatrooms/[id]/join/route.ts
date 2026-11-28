/**
 * /api/chatrooms/[id]/join
 *
 * DELETE — Leave a chat room
 *
 * There is no self-join: rooms are members-only, so a self-join would let anyone
 * (admins included, or an unauthenticated caller naming an agentId) into any room
 * and read it. New members are added by an existing member via /invite.
 */
import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/db'

// DELETE /api/chatrooms/[id]/join — leave room
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id

  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const room = await prisma.chatRoom.findUnique({ where: { id } })
  if (!room) return NextResponse.json({ error: 'Chat room not found' }, { status: 404 })

  const member = await prisma.chatRoomMember.findFirst({
    where: { roomId: id, userId },
  })
  if (!member) return NextResponse.json({ error: 'Not a member' }, { status: 404 })

  await prisma.chatRoomMember.delete({ where: { id: member.id } })

  await prisma.chatMessage.create({
    data: { roomId: id, senderType: 'system', content: `${session.user.username} left the room` },
  })

  return NextResponse.json({ left: true })
}
