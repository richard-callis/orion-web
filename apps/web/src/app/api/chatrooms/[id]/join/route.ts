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
import { prisma } from '@/lib/db'
import { requireRoomMember } from '@/lib/room-access'

// DELETE /api/chatrooms/[id]/join — leave room
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  // Same session check as the rest of the room API (incl. header SSO users)
  const access = await requireRoomMember(id)
  if (access instanceof NextResponse) return access

  await prisma.chatRoomMember.delete({ where: { id: access.member.id } })

  await prisma.chatMessage.create({
    data: { roomId: id, senderType: 'system', content: `${access.username} left the room` },
  })

  return NextResponse.json({ left: true })
}
