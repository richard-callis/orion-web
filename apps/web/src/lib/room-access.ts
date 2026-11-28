import { NextResponse } from 'next/server'
import { getCurrentUser } from '@/lib/auth'
import { prisma } from '@/lib/db'

export type RoomMember = { id: string; userId: string | null; agentId: string | null }

/**
 * Membership row for a human user in a chat room, or null if they are not a member.
 * Rooms such as system.room.security carry incident details, so membership is
 * required to read, post, or observe activity — there is no admin bypass.
 */
export async function getRoomMember(
  roomId: string,
  userId: string,
): Promise<RoomMember | null> {
  return prisma.chatRoomMember.findFirst({
    where: { roomId, userId },
    select: { id: true, userId: true, agentId: true },
  })
}

/**
 * Access gate for the read/act handlers under /api/chatrooms/[id]/* (room,
 * messages GET, stream, typing, members, goals, compact, invite, leave): 401
 * without a session, 403 unless the caller is a member — admins included (owner
 * decision: admins never read other users' chats). Within this helper a
 * non-member gets 403 whether or not the room exists.
 */
export async function requireRoomMember(
  roomId: string,
): Promise<{ userId: string; username: string; member: RoomMember } | NextResponse> {
  const user = await getCurrentUser()
  if (!user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const member = await getRoomMember(roomId, user.id)
  if (!member) return NextResponse.json({ error: 'Not a member of this room' }, { status: 403 })
  return { userId: user.id, username: user.username, member }
}
