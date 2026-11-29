import { NextRequest, NextResponse } from 'next/server'
import { compactRoom } from '@/lib/compaction'
import { requireRoomMember } from '@/lib/room-access'

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: roomId } = await params
  // Members only (was: any session could compact — summarise and rewrite — any room)
  const access = await requireRoomMember(roomId)
  if (access instanceof NextResponse) return access

  try {
    await compactRoom(roomId)
    return NextResponse.json({ ok: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[compact] room ${roomId} failed:`, message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
