/**
 * POST /api/monitoring/security/containment/[id]/reject
 *
 * Phase 4 containment: an admin rejects a ContainmentRequest that is pending, or
 * whose run was interrupted. Idempotent: any other request is left as it is (409).
 * The linked incident status is left unchanged.
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'
import { claimRequest, containmentRowId } from '@/lib/security/containment-action'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let admin
  try { admin = await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const { id } = await params

  const request = await prisma.containmentRequest.findUnique({ where: { id } })
  if (!request) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const row = await prisma.actionAudit.findUnique({ where: { id: containmentRowId(id) } })

  // Idempotency: only transition a request that is still pending (or was interrupted).
  // updateMany + actionAudit.create in a single transaction — no partial state.
  const claimed = await prisma.$transaction(async (tx) => {
    if (!await claimRequest(tx, id, row, { status: 'rejected', reviewedBy: admin.id, reviewedAt: new Date() })) return false
    await tx.actionAudit.updateMany({ where: { id: containmentRowId(id) }, data: { status: 'denied' } })

    await tx.actionAudit.create({
      data: {
        incidentId: request.incidentId,
        actionType: 'containment_reject',
        target: request.incidentId,
        tier: 'approve',
        proposedBy: 'warden',
        approvedBy: admin.username,
        status: 'denied',
        payload: { containmentRequestId: id, justification: request.justification } as any,
        result: `Containment rejected by ${admin.username}`,
      },
    })

    return true
  })
  if (!claimed) {
    return NextResponse.json({ error: 'Containment request is not pending' }, { status: 409 })
  }

  logAudit({
    userId: admin.id,
    action: 'containment_reject',
    target: `incident:${request.incidentId}`,
    detail: { containmentRequestId: id, action: request.action },
    ipAddress: getClientIp(req),
    userAgent: getUserAgent(req.headers),
  }).catch(() => {})

  const updated = await prisma.containmentRequest.findUnique({ where: { id } })
  return NextResponse.json(updated, { status: 200 })
}
