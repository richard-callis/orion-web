/**
 * GET /api/monitoring/security/approvals
 *
 * List everything that waits for an admin's decision: pending actions of tier
 * 'approve' or 'escalate', and pending containment requests. All environments
 * unless ?env= names one. The oldest 100 of each; `truncated` says there are more.
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { isRunnable } from '@/lib/security/action-service'
import { INTERRUPTED, containmentRowId, interruptedBefore, isInterrupted } from '@/lib/security/containment-action'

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
    take: 101,
    select: {
      id: true,
      actionType: true,
      target: true,
      tier: true,
      proposedBy: true,
      incidentId: true,
      payload: true,
      createdAt: true,
      environmentId: true,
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

  // A run cut off by a restart left its request 'approved': it still needs a person.
  const cutOff = await prisma.actionAudit.findMany({
    where: { id: { startsWith: containmentRowId('') }, status: 'attempting', updatedAt: { lt: interruptedBefore() } },
    select: { id: true },
  })
  const containment = await prisma.containmentRequest.findMany({
    where: {
      OR: [{ status: 'pending' }, { status: 'approved', id: { in: cutOff.map(r => r.id.slice(containmentRowId('').length)) } }],
      ...(envId ? { incident: { environmentId: envId } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: 101,
    select: {
      id: true,
      action: true,
      justification: true,
      requestedBy: true,
      incidentId: true,
      createdAt: true,
      incident: {
        select: {
          rootCauseSummary: true, hostKey: true, attackerKey: true, severity: true, status: true,
          environment: { select: { name: true } },
        },
      },
    },
  })

  const shown = pending.slice(0, 100)
  const shownContainment = containment.slice(0, 100)
  // requestedBy holds the requesting agent's id: show its name.
  const requesters = [...new Set(shownContainment.map(c => c.requestedBy))]
  const agents = await prisma.agent.findMany({ where: { id: { in: requesters } }, select: { id: true, name: true } })
  const agentNames = new Map(agents.map(a => [a.id, a.name]))

  const rows = await prisma.actionAudit.findMany({
    where: { id: { in: shownContainment.map(c => containmentRowId(c.id)) } },
    select: { id: true, actionType: true, target: true, tier: true, status: true, result: true, payload: true, environmentId: true, updatedAt: true },
  })
  const byId = new Map(rows.map(r => [r.id, r]))
  // What approving would run (null: it has to be done by hand), and why the last try failed.
  const execution = (requestId: string) => {
    const row = byId.get(containmentRowId(requestId))
    return {
      run: row && isRunnable(row.actionType, row.environmentId)
        ? { actionType: row.actionType, target: row.target, tier: row.tier, duration: (row.payload as { duration?: string } | null)?.duration ?? null }
        : null,
      failure: row?.status === 'failed' ? row.result : row && isInterrupted(row) ? INTERRUPTED : null,
    }
  }

  return NextResponse.json({
    truncated: pending.length > shown.length || containment.length > shownContainment.length,
    containment: shownContainment.map(({ incident, ...c }) => ({
      ...c,
      ...execution(c.id),
      requestedBy: agentNames.get(c.requestedBy) ?? c.requestedBy,
      summary: incident.rootCauseSummary,
      hostKey: incident.hostKey,
      attackerKey: incident.attackerKey,
      severity: incident.severity,
      incidentStatus: incident.status,
      environment: incident.environment?.name ?? null,
    })),
    pending: shown.map(a => ({
      id: a.id,
      actionType: a.actionType,
      target: a.target,
      tier: a.tier,
      proposedBy: a.proposedBy,
      incidentId: a.incidentId,
      payload: a.payload,
      createdAt: a.createdAt,
      environment: a.environment?.name ?? null,
      runnable: isRunnable(a.actionType, a.environmentId),
      incident: a.incident
        ? {
            severity: a.incident.severity,
            summary: a.incident.rootCauseSummary ?? null,
            attackerKey: a.incident.attackerKey ?? null,
          }
        : null,
    })),
    count: shown.length,
  })
}
