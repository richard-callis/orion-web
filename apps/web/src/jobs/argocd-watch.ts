/**
 * Argo CD alerting job (every minute): judges the Application state the gateway watcher already stored in
 * Environment.metadata.argocd. Writes no source-health row for an environment without Argo CD data (if its data was
 * just dropped, any open alerts are retitled "(removed)" and its alert state cleared); the `argocd` source-health
 * row (lastSeenAt = the watcher's last report) exists only while there is data, so the stale check alerts when
 * the watcher goes quiet and an environment that never had Argo CD stays "not configured".
 */
import { prisma } from '@/lib/db'
import { ARGOCD_STALE_MS, evaluateArgoCD, type ArgoMeta } from '@/lib/security/argocd-alerts'
import { DCO_ENV_SOURCES } from '@/lib/security/dco-sources'

export async function runArgoCDWatch(now = new Date()): Promise<number> {
  const withData: string[] = []
  for (const env of await prisma.environment.findMany({ where: { type: 'cluster' }, select: { id: true, metadata: true } })) {
    const meta = ((env.metadata ?? {}) as { argocd?: ArgoMeta }).argocd
    const reportedAt = meta?.reportedAt ? new Date(meta.reportedAt) : null
    if (reportedAt && !Number.isNaN(reportedAt.getTime()) && meta?.applications?.length) {
      withData.push(env.id)
      await prisma.environmentSourceHealth.upsert({
        where: { environmentId_source: { environmentId: env.id, source: 'argocd' } },
        update: { lastSeenAt: reportedAt },
        create: { environmentId: env.id, source: 'argocd', lastSeenAt: reportedAt, staleAfterMs: DCO_ENV_SOURCES.argocd ?? ARGOCD_STALE_MS },
      })
    }
    try { await evaluateArgoCD(env, now) } catch (e) { console.error(`[argocd-watch] environment ${env.id}:`, e instanceof Error ? e.message : e) }
  }
  await prisma.environmentSourceHealth.deleteMany({ where: { source: 'argocd', environmentId: { notIn: withData } } })
  return withData.length
}
