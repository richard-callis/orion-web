/**
 * GET /api/monitoring/security/incidents/[id]
 *
 * Get full incident details with events, action audit trail, and Warden chat messages.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { getRoomMember } from '@/lib/room-access'

export const dynamic = 'force-dynamic'

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let admin: Awaited<ReturnType<typeof requireAdmin>>
  try { admin = await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }

  const incidentId = (await params).id

  const incident = await prisma.incident.findUnique({
    where: { id: incidentId },
    select: {
      id: true,
      status: true,
      severity: true,
      rootCauseSummary: true,
      attackerKey: true,
      hostKey: true,
      openedAt: true,
      closedAt: true,
      environmentId: true,
      investigationId: true,
    },
  })

  if (!incident) {
    return NextResponse.json({ error: 'Incident not found' }, { status: 404 })
  }

  // Fetch linked events
  const events = await prisma.securityEvent.findMany({
    where: { incidentId },
    orderBy: { createdAt: 'asc' },
    take: 100,
    select: {
      id: true,
      type: true,
      source: true,
      severity: true,
      title: true,
      createdAt: true,
      acknowledged: true,
    },
  })

  // Fetch action audit trail
  const actions = await prisma.actionAudit.findMany({
    where: { incidentId },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      actionType: true,
      target: true,
      tier: true,
      status: true,
      proposedBy: true,
      approvedBy: true,
      result: true,
      payload: true,
      createdAt: true,
    },
  })

  // Fetch Warden chat messages for this incident (from security room).
  // Default to [] (not undefined) so the UI never crashes when the security
  // room isn't seeded yet — addresses the B4 chat-tab crash on a fresh DB.
  // Members only, like every room read: an admin who isn't in the room gets [].
  const securityRoomId = await import('@/lib/seed-system-epic').then(
    m => m.getSystemRoomId('system.room.security')
  )

  let chatMessages: Array<{ id: string; content: string; createdAt: string; senderType: string }> = []
  if (securityRoomId && (await getRoomMember(securityRoomId, admin.id))) {
    const raw = await prisma.chatMessage.findMany({
      where: {
        roomId: securityRoomId,
        content: { contains: incidentId, mode: 'insensitive' },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, content: true, createdAt: true, senderType: true },
      take: 50,
    })
    chatMessages = raw.map((m: any) => ({
      ...m,
      createdAt: m.createdAt.toISOString(),
    }))
  }

  return NextResponse.json({
    incident,
    events,
    actions,
    chatMessages,
  })
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const { id } = await params
  const body = z.object({
    status: z.enum(['open', 'triaged', 'contained', 'closed']).optional(),
    rootCauseSummary: z.string().optional().nullable(),
  }).safeParse(await req.json())
  if (!body.success) return NextResponse.json({ error: body.error.issues }, { status: 400 })

  const incident = await prisma.incident.findUnique({ where: { id } })
  if (!incident) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const updated = await prisma.incident.update({
    where: { id },
    data: {
      ...(body.data.status ? { status: body.data.status } : {}),
      ...(body.data.rootCauseSummary !== undefined ? { rootCauseSummary: body.data.rootCauseSummary } : {}),
      ...(body.data.status === 'closed' && !incident.closedAt ? { closedAt: new Date() } : {}),
    },
  })
  return NextResponse.json(updated)
}
