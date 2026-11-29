/**
 * GET /api/monitoring/security/sources
 *
 * Returns health status for all security sources, merging both:
 *   - SourceHealth     — global sources (crowdsec, wazuh, elk, ntopng, host_agent)
 *                        written by Phase 1 webhook/poller handlers
 *   - EnvironmentSourceHealth — per-env sources (falco, k8s_events)
 *                        written by Phase 2 Falco/K8s webhook handlers
 *
 *   - DCO catalog (lib/security/dco-sources.ts): per-env DCO sources are reported per
 *                        (environment, source); catalog entries with no row are returned as
 *                        status "not_configured"
 *
 * Previously only queried SourceHealth, so Falco (which writes to
 * EnvironmentSourceHealth) always showed "No sources configured."
 */

import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { computeSourceStatus } from '@/lib/security/source-health-utils'
import { DCO_SOURCE_LABELS, PER_ENV_REPORTED, listNotConfigured } from '@/lib/security/dco-sources'

export const dynamic = 'force-dynamic'

export async function GET() {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }

  const now = Date.now()

  // Global sources (Phase 1)
  const globalSources = await prisma.sourceHealth.findMany({
    select: {
      source: true,
      lastSeenAt: true,
      lastWatermark: true,
      staleAfterMs: true,
      environmentId: true,
    },
  })

  // Per-environment sources. Legacy ones (falco, k8s_events) are collapsed per name below;
  // DCO per-env sources stay one row per environment.
  const envSources = await prisma.environmentSourceHealth.findMany({
    select: {
      source: true,
      lastSeenAt: true,
      lastWatermark: true,
      staleAfterMs: true,
      environmentId: true,
    },
  })

  // Per-env DCO sources are reported per (environment, source); the legacy
  // per-env sources (falco, k8s_events) are collapsed per name below.
  const dcoEnvRows = envSources.filter(s => PER_ENV_REPORTED.has(s.source))
  const legacyEnvRows = envSources.filter(s => !PER_ENV_REPORTED.has(s.source))

  // Deduplicate per-env sources by name, keeping the most recently seen row
  const envBySource = new Map<string, typeof envSources[number]>()
  for (const s of legacyEnvRows) {
    const existing = envBySource.get(s.source)
    const existingTs = existing?.lastSeenAt ? new Date(existing.lastSeenAt).getTime() : 0
    const thisTs = s.lastSeenAt ? new Date(s.lastSeenAt).getTime() : 0
    if (!existing || thisTs > existingTs) {
      envBySource.set(s.source, s)
    }
  }

  // Merge: global sources take precedence over env sources with the same name
  const globalNames = new Set(globalSources.map(s => s.source))
  const merged = [
    ...globalSources,
    ...[...envBySource.values()].filter(s => !globalNames.has(s.source)),
    ...dcoEnvRows,
  ]

  // DCO catalog entries with no health row are 'not_configured' (not counted, never alerted).
  const environments = await prisma.environment.findMany({
    where: { type: 'cluster' },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  })
  const allEnvironments = await prisma.environment.findMany({ select: { id: true, name: true } })
  const envNames = new Map(allEnvironments.map(e => [e.id, e.name]))
  const notConfigured = listNotConfigured(
    new Set(globalSources.map(s => s.source)),
    new Set(dcoEnvRows.map(s => `${s.environmentId}:${s.source}`)),
    environments,
  )

  // Count SecurityEvents per source in the last 24h to surface alert volume.
  // Known limitation (best-effort): ELK events are written with source='elk'
  // but the corresponding health rows use 'elk_syslog'/'elk_flow', so those
  // ELK health rows won't match and will report alertCount24h: 0. We map
  // defensively — any source name with no matching event group gets 0.
  const since24h = new Date(Date.now() - 86_400_000)
  const alertCounts = await prisma.securityEvent.groupBy({
    by: ['source', 'environmentId'],
    where: { createdAt: { gte: since24h } },
    _count: { id: true },
  })
  const alertCountMap = new Map<string, number>()
  const envAlertCountMap = new Map<string, number>()
  for (const r of alertCounts) {
    alertCountMap.set(r.source, (alertCountMap.get(r.source) ?? 0) + r._count.id)
    envAlertCountMap.set(`${r.environmentId}:${r.source}`, r._count.id)
  }

  const result = merged.map(s => {
    const lastSeen = s.lastSeenAt ? new Date(s.lastSeenAt).getTime() : 0
    const status = computeSourceStatus(lastSeen, now, s.staleAfterMs)
    return {
      source: s.source,
      label: DCO_SOURCE_LABELS[s.source] ?? null,
      lastSeenAt: s.lastSeenAt,
      lastWatermark: s.lastWatermark,
      staleAfterMs: s.staleAfterMs,
      environmentId: s.environmentId,
      environmentName: PER_ENV_REPORTED.has(s.source) ? (envNames.get(s.environmentId ?? '') ?? s.environmentId) : null,
      status,
      alertCount24h: PER_ENV_REPORTED.has(s.source)
        ? (envAlertCountMap.get(`${s.environmentId}:${s.source}`) ?? 0)
        : (alertCountMap.get(s.source) ?? 0),
    }
  })

  const unconfigured = notConfigured.map(n => ({
    ...n,
    label: DCO_SOURCE_LABELS[n.source] ?? null,
    lastSeenAt: null,
    lastWatermark: null,
    status: 'not_configured' as const,
    alertCount24h: 0,
  }))

  return NextResponse.json({ sources: [...result, ...unconfigured] })
}
