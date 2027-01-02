/**
 * POST /api/monitoring/security/containment/[id]/approve
 *
 * Body: { confirm?: { actionType, target }, byHand?: boolean, note?: string }
 *
 * A request with a runnable action is claimed once, run through the gateway and
 * its result recorded; the incident becomes 'contained' only if that succeeded,
 * otherwise the request goes back to 'pending'. A request Orion cannot run is
 * only accepted as `byHand` with a note. A closed incident is never reopened.
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'
import { gatewayExecutor, isRunnable } from '@/lib/security/action-service'
import { containmentRowId } from '@/lib/security/containment-action'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  byHand: z.boolean().optional(),
  note: z.string().trim().max(2000).optional(),
  confirm: z.object({ actionType: z.string(), target: z.string() }).optional(),
})

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let admin
  try { admin = await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const { id } = await params
  const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  const { byHand, note, confirm } = parsed.data

  const request = await prisma.containmentRequest.findUnique({ where: { id } })
  if (!request) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const rowId = containmentRowId(id)
  const row = await prisma.actionAudit.findUnique({ where: { id: rowId } })
  const run = row && isRunnable(row.actionType, row.environmentId) ? row : null
  const refuse = (error: string, status: number) => NextResponse.json({ error }, { status })
  if (byHand && run) return refuse('Orion can run this request: approve it instead', 409)
  if (!byHand && !run) return refuse('Orion cannot run this. Do it by hand, then record that with a note.', 409)
  if (byHand && !note) return refuse('A note saying what you did is required', 400)
  if (run?.tier === 'escalate' && (confirm?.actionType !== run.actionType || confirm.target !== run.target)) {
    return refuse('Escalated actions need a second confirmation naming the action and target', 400)
  }

  const contain = (tx: Prisma.TransactionClient) => tx.incident.updateMany({
    where: { id: request.incidentId, status: { not: 'closed' } },
    data: { status: 'contained' },
  })

  // The claim: only one decision can move a request out of 'pending'.
  const claimed = await prisma.$transaction(async (tx) => {
    const { count } = await tx.containmentRequest.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'approved', reviewedBy: admin.id, reviewedAt: new Date() },
    })
    if (count === 0) return false
    const decided = { approvedBy: admin.id, incidentId: request.incidentId }
    if (run) {
      await tx.actionAudit.update({ where: { id: rowId }, data: { ...decided, status: 'attempting', result: null } })
    } else {
      await contain(tx)
      const done = { ...decided, actionType: 'containment_by_hand', status: 'succeeded', result: `Done by hand by ${admin.username}: ${note}` }
      await tx.actionAudit.upsert({
        where: { id: rowId },
        update: done,
        create: {
          ...done, id: rowId, target: request.incidentId, tier: 'approve', proposedBy: request.requestedBy,
          payload: { containmentRequestId: id, justification: request.justification },
        },
      })
    }
    return true
  })
  if (!claimed) return refuse('Containment request is not pending', 409)

  let outcome: { success: boolean; result: string } = { success: true, result: 'Recorded as done by hand' }
  if (run) {
    const payload = (run.payload ?? {}) as Record<string, unknown>
    try {
      outcome = await gatewayExecutor(
        { actionType: run.actionType, target: run.target, reason: request.justification, payload, incidentId: request.incidentId },
        run.target,
        // The gateway accepts an audit id once, so every attempt needs its own.
        { ...payload, __auditId: `${rowId}:${Date.now()}` },
        run.environmentId,
      )
    } catch (err) {
      outcome = { success: false, result: err instanceof Error ? err.message : String(err) }
    }
    await prisma.$transaction(async (tx) => {
      await tx.actionAudit.update({ where: { id: rowId }, data: { status: outcome.success ? 'succeeded' : 'failed', result: outcome.result } })
      if (outcome.success) await contain(tx)
      else await tx.containmentRequest.update({ where: { id }, data: { status: 'pending', reviewedBy: null, reviewedAt: null } })
    })
  }

  logAudit({
    userId: admin.id,
    action: 'containment_approve',
    target: `incident:${request.incidentId}`,
    detail: { containmentRequestId: id, action: request.action, byHand: !run, success: outcome.success, result: outcome.result.slice(0, 500) },
    ipAddress: getClientIp(req),
    userAgent: getUserAgent(req.headers),
  }).catch(() => {})

  const updated = await prisma.containmentRequest.findUnique({ where: { id } })
  return NextResponse.json({ ...updated, success: outcome.success, result: outcome.result }, { status: 200 })
}
