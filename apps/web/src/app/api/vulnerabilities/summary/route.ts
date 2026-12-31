export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'

// A scan runs inside the process that started it, so a restart leaves its row open for good. A user's scan runs in this process;
// the daily one runs in the worker, which starts a new one after a restart.
const STALE_SCAN_MS = 24 * 60 * 60 * 1000

export async function GET() {
  try { await requireAuth() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const scanFields = { status: true, triggeredBy: true, startedAt: true, completedAt: true, errorMessage: true } as const

  const [critical, high, medium, low, byEnv, recentScans, envs, dailyScan] = await Promise.all([
    prisma.vulnerabilityFinding.count({ where: { status: 'open', severity: { gte: 90 } } }),
    prisma.vulnerabilityFinding.count({ where: { status: 'open', severity: { gte: 70, lt: 90 } } }),
    prisma.vulnerabilityFinding.count({ where: { status: 'open', severity: { gte: 40, lt: 70 } } }),
    prisma.vulnerabilityFinding.count({ where: { status: 'open', severity: { lt: 40 } } }),
    prisma.vulnerabilityFinding.groupBy({
      by: ['environmentId'],
      where: { status: 'open' },
      _count: { id: true },
      _max: { severity: true },
    }),
    prisma.vulnerabilityScan.findMany({
      orderBy: { startedAt: 'desc' },
      take: 10,
      include: { environment: { select: { name: true } } },
    }),
    prisma.environment.findMany({
      select: { id: true, name: true, status: true, gatewayUrl: true, createdAt: true },
      orderBy: { name: 'asc' },
    }),
    prisma.vulnerabilityScan.findFirst({ where: { triggeredBy: 'schedule' }, orderBy: { startedAt: 'desc' }, select: scanFields }),
  ])

  const envMap = Object.fromEntries(envs.map(e => [e.id, e.name]))
  const open = new Map(byEnv.map(r => [r.environmentId, r]))

  // As runDailyScan selects: connected environments with a gateway, plus the localhost host scan.
  // Environments that only have findings stay listed.
  const listed = envs.filter(e => open.has(e.id) || (e.gatewayUrl && (e.status === 'connected' || e.name === 'localhost')))
  const environments = await Promise.all(listed.map(async e => {
    // The scans route refuses an environment that isn't connected.
    const scannable = e.status === 'connected' && !!e.gatewayUrl
    const own = await prisma.vulnerabilityScan.findFirst({
      where: { environmentId: e.id, OR: [{ triggeredBy: null }, { triggeredBy: { not: 'schedule' } }] }, orderBy: { startedAt: 'desc' }, select: scanFields,
    })
    // The daily scan covers the environments connected when it ran and is recorded once, under localhost; which ones isn't recorded.
    const daily = e.gatewayUrl && dailyScan && dailyScan.startedAt >= e.createdAt ? dailyScan : null
    const last = daily && (!own || daily.startedAt > own.startedAt) ? daily : own
    const openSince = last && ['pending', 'running'].includes(last.status) ? last.startedAt.getTime() : null
    const interrupted = openSince !== null && (Date.now() - openSince > STALE_SCAN_MS
      || (last?.triggeredBy !== 'schedule' && openSince < Date.now() - process.uptime() * 1000))
    return {
      environmentId: e.id,
      environmentName: e.name,
      openCount: open.get(e.id)?._count.id ?? 0,
      maxSeverity: open.get(e.id)?._max.severity ?? null,
      scannable,
      lastScan: interrupted ? { ...last, status: 'interrupted' } : last,
    }
  }))

  return NextResponse.json({
    critical, high, medium, low,
    total: critical + high + medium + low,
    envsAffected: byEnv.length,
    byEnvironment: byEnv.map(r => ({
      environmentId: r.environmentId,
      environmentName: envMap[r.environmentId] ?? r.environmentId,
      openCount: r._count.id,
      maxSeverity: r._max.severity,
    })),
    recentScans,
    environments,
  })
}
