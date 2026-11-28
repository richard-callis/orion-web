/**
 * /api/chatrooms/[id]/invite
 *
 * POST — Invite a user or agent to a chat room (any member)
 */
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRoomMember } from '@/lib/room-access'

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  // Any room member can invite. Checked first so non-members can't probe
  // membership through the 404/409 answers below.
  const access = await requireRoomMember(id)
  if (access instanceof NextResponse) return access

  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const userId = body.userId ? String(body.userId) : null
  const agentId = body.agentId ? String(body.agentId) : null

  if (!userId && !agentId) return NextResponse.json({ error: 'Provide userId or agentId' }, { status: 400 })

  const room = await prisma.chatRoom.findUnique({
    where: { id },
    include: { members: { select: { userId: true, agentId: true, role: true } } },
  })
  if (!room) return NextResponse.json({ error: 'Chat room not found' }, { status: 404 })

  // Block archived agents from being invited
  if (agentId) {
    const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { metadata: true } })
    if ((agent?.metadata as Record<string, unknown> | null)?.archived === true) {
      return NextResponse.json({ error: 'Cannot invite an archived agent' }, { status: 400 })
    }
  }

  // Check if already a member
  const already = room.members.find((m: any) =>
    (userId && m.userId === userId) || (agentId && m.agentId === agentId)
  )
  if (already) return NextResponse.json({ error: 'Already a member' }, { status: 409 })

  // If an explicit role is provided, use it. Otherwise, make the first agent
  // added to a room the ring leader ('lead') — subsequent agents are 'member'.
  const hasLeadAgent = agentId
    ? room.members.some((m: any) => m.agentId && m.role === 'lead')
    : false
  const isNewRingLeader = agentId && !hasLeadAgent && typeof body.role !== 'string'
  const roleValue = typeof body.role === 'string'
    ? body.role
    : isNewRingLeader ? 'lead' : 'member'

  await prisma.chatRoomMember.create({
    data: { roomId: id, userId, agentId, role: roleValue },
  })

  // Write ringLeaderAgentId into room.metadata so the routing logic can find it
  if (isNewRingLeader && agentId) {
    const existingMeta = (room.metadata ?? {}) as Record<string, unknown>
    await prisma.chatRoom.update({
      where: { id },
      data: { metadata: { ...existingMeta, ringLeaderAgentId: agentId } },
    })
  }

  const name = agentId
    ? (await prisma.agent.findUnique({ where: { id: agentId! }, select: { name: true } }))?.name || `Agent ${agentId}`
    : (await prisma.user.findUnique({ where: { id: userId! }, select: { username: true } }))?.username || userId

  await prisma.chatMessage.create({
    data: { roomId: id, senderType: 'system', content: `${name} was added to the room` },
  })

  return NextResponse.json({ added: true })
}
