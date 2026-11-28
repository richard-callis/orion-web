import { NextResponse } from 'next/server'
import { getCurrentUser } from '@/lib/auth'
import { prisma } from '@/lib/db'

export type RoomMember = { userId: string | null; agentId: string | null }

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
    select: { userId: true, agentId: true },
  })
}

/**
 * The one access gate for every /api/chatrooms/[id]/* handler that reads or acts
 * on a room's contents: 401 without a session, 403 unless the caller is a member —
 * admins included (owner decision: admins never read other users' chats).
 * Non-members get 403 whether or not the room exists, so room ids can't be probed.
 */
export async function requireRoomMember(
  roomId: string,
): Promise<{ userId: string; member: RoomMember } | NextResponse> {
  const userId = (await getCurrentUser())?.id
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const member = await getRoomMember(roomId, userId)
  if (!member) return NextResponse.json({ error: 'Not a member of this room' }, { status: 403 })
  return { userId, member }
}
