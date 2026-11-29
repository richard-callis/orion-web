/**
 * GET /api/chatrooms/[id]/typing
 *
 * Returns the names of agents currently generating a reply in this room.
 * Polled by the frontend every 2s to show a typing indicator.
 *
 * SOC2 [L7]: requires a session and room membership (same rule as the room's
 * messages and SSE stream) — previously any caller could observe activity in any room.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireRoomMember } from '@/lib/room-access'
import { getTyping } from '@/lib/typing-state'

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const access = await requireRoomMember(id)
  if (access instanceof NextResponse) return access
  return NextResponse.json({ typing: getTyping(id) })
}
