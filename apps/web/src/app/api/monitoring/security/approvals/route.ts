/**
 * GET /api/monitoring/security/approvals
 *
 * List everything that waits for an admin's decision: pending actions of tier
 * 'approve' or 'escalate', and pending containment requests. All environments
 * unless ?env= names one.
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }

  // Rows carry their incident's environment, so the web app's own
  // ENVIRONMENT_ID must not narrow this list.
  const envId = req.nextUrl.searchParams.get('env')

  const pending = await prisma.actionAudit.findMany({
    where: {
      ...(envId ? { environmentId: envId } : {}),
      status: 'pending',
      tier: { in: ['approve', 'escalate'] },
    },
    orderBy: { createdAt: 'asc' },
    take: 100,
    select: {
      id: true,
      actionType: true,
      target: true,
      tier: true,
      proposedBy: true,
      incidentId: true,
      payload: true,
      createdAt: true,
      environment: { select: { name: true } },
      incident: {
        select: {
          severity: true,
          rootCauseSummary: true,
          attackerKey: true,
        },
      },
    },
  })

  const containment = await prisma.containmentRequest.findMany({
    where: { status: 'pending', ...(envId ? { incident: { environmentId: envId } } : {}) },
    orderBy: { createdAt: 'asc' },
    take: 100,
    select: {
      id: true,
      action: true,
      justification: true,
      requestedBy: true,
      incidentId: true,
      createdAt: true,
      incident: { select: { rootCauseSummary: true, environment: { select: { name: true } } } },
    },
  })

  return NextResponse.json({
    containment: containment.map(({ incident, ...c }) => ({
      ...c,
      summary: incident.rootCauseSummary,
      environment: incident.environment?.name ?? null,
    })),
    pending: pending.map(a => ({
      id: a.id,
      actionType: a.actionType,
      target: a.target,
      tier: a.tier,
      proposedBy: a.proposedBy,
      incidentId: a.incidentId,
      payload: a.payload,
      createdAt: a.createdAt,
      environment: a.environment?.name ?? null,
      incident: a.incident
        ? {
            severity: a.incident.severity,
            summary: a.incident.rootCauseSummary ?? null,
            attackerKey: a.incident.attackerKey ?? null,
          }
        : null,
    })),
    count: pending.length,
  })
}
