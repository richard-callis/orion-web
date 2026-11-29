/**
 * POST /api/environments/:id/sync-status
 *
 * Receives ArgoCD Application sync/health state from the Gateway's ArgoCD watcher.
 * Updates the environment's metadata with the latest sync state.
 * Closes any GitOpsPRs whose revision has been synced, unless the report is a
 * periodic re-send (`refresh: true`), which says nothing new about any PR.
 *
 * Auth: Bearer gatewayToken (same token used for heartbeats).
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireGatewayAuthForEnvironment } from '@/lib/auth'
import { prisma } from '@/lib/db'

interface ArgoCDApp {
  name: string
  namespace: string
  project: string
  syncStatus: string
  healthStatus: string
  revision: string
  message: string
  reconciledAt: string | null
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  try {
    await requireGatewayAuthForEnvironment(req, id)
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Body first: metadata is read, changed and written back below, so nothing slow
  // may sit between the read and the write.
  const { applications, refresh } = (await req.json()) as { applications: ArgoCDApp[]; refresh?: boolean }

  const env = await prisma.environment.findUnique({ where: { id: (await params).id } })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  if (!Array.isArray(applications)) {
    return NextResponse.json({ error: 'applications must be an array' }, { status: 400 })
  }

  // Derive overall environment health from the app states
  const overallHealth = deriveOverallHealth(applications)

  // Store sync state in environment metadata
  const currentMeta = (env.metadata as Record<string, unknown>) ?? {}
  const newMeta = JSON.parse(JSON.stringify({
    ...currentMeta,
    // No Applications left: drop the stored state so the environment goes back to "no Argo CD data".
    argocd: applications.length === 0 ? undefined : {
      applications,
      reportedAt: new Date().toISOString(),
      overallHealth,
    },
  }))
  await prisma.environment.update({
    where: { id: (await params).id },
    data: {
      lastSeen: new Date(),
      // `error` is set by the integration check while ORION cannot call the gateway: a heartbeat must not hide it.
      status: env.status === 'error' ? 'error' : 'connected',
      metadata: newMeta,
    },
  })

  // Close GitOpsPRs that have been synced (revision match)
  const syncedRevisions = applications
    .filter(a => a.syncStatus === 'Synced' && a.revision)
    .map(a => a.revision)

  if (refresh !== true && syncedRevisions.length > 0) {
    // Find open PRs for this environment whose branch tip matches a synced revision
    // We store the branch name in GitOpsPR — ArgoCD reports the commit SHA.
    // Best-effort: mark PRs as merged if they're still "open" and the app is now Synced.
    // (A more precise match would require storing the commit SHA at PR creation time.)
    const openPRs = await prisma.gitOpsPR.findMany({
      where: { environmentId: (await params).id, status: 'open', decision: 'auto' },
    })

    for (const pr of openPRs) {
      // If any ArgoCD app in this environment is now Synced, auto-merged PRs can be closed
      if (syncedRevisions.length > 0) {
        await prisma.gitOpsPR.update({
          where: { id: pr.id },
          data: { status: 'merged', mergedAt: new Date() },
        })
      }
    }
  }

  return NextResponse.json({ ok: true, overallHealth, apps: applications.length })
}

/**
 * GET /api/environments/:id/sync-status
 *
 * Returns the latest ArgoCD sync state for an environment (from metadata).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  await requireGatewayAuthForEnvironment(req, id).catch(() => { throw Object.assign(new Error('Unauthorized'), {status:401}) })

  const env = await prisma.environment.findUnique({ where: { id: (await params).id } })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const meta = (env.metadata as Record<string, unknown>) ?? {}
  const argocd = (meta.argocd as Record<string, unknown>) ?? null

  return NextResponse.json({
    environmentId: (await params).id,
    argocd,
  })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function deriveOverallHealth(apps: ArgoCDApp[]): string {
  if (apps.length === 0) return 'Unknown'
  if (apps.some(a => a.healthStatus === 'Degraded'))    return 'Degraded'
  if (apps.some(a => a.healthStatus === 'Progressing')) return 'Progressing'
  if (apps.some(a => a.syncStatus   === 'OutOfSync'))   return 'OutOfSync'
  if (apps.every(a => a.syncStatus === 'Synced' && a.healthStatus === 'Healthy')) return 'Healthy'
  return 'Unknown'
}
