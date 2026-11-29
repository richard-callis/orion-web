/**
 * GET /api/monitoring/security/assets/[id]: host page data (docs/design/dco-visibility.md §8).
 * PATCH { known: boolean }: the only write path of the Inventory UI. "Known" is set here and on the
 * Inventory page only; acking an alert never touches it.
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }
const unauthorized = () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
const min = (ms: number) => Math.round(ms / 60_000)

export async function GET(_req: Request, { params }: Ctx) {
  try { await requireAdmin() } catch { return unauthorized() }
  const id = (await params).id
  const asset = await prisma.asset.findUnique({
    where: { id },
    include: {
      addresses: { orderBy: { firstSeen: 'desc' }, take: 50 },
      workloadAddresses: { where: { validTo: null }, orderBy: [{ namespace: 'asc' }, { pod: 'asc' }], take: 100 },
      stateChanges: { orderBy: { at: 'desc' }, take: 50 },
      powerWindows: { include: { runs: { where: { closedAt: null }, orderBy: { openedAt: 'desc' }, take: 1 } } },
    },
  })
  if (!asset) return NextResponse.json({ error: 'Asset not found' }, { status: 404 })
  if (asset.mergedIntoId) return NextResponse.json({ mergedIntoId: asset.mergedIntoId })

  const now = Date.now()
  const runs = asset.powerWindows.flatMap(w => w.runs.map(r => ({ w, r })))
  const windows = runs.map(({ w, r }) => {
    const limit = Math.min(r.expectedOffAt?.getTime() ?? Infinity, r.openedAt.getTime() + w.maxDurationMin * 60_000)
    const beat = r.lastHeartbeatAt?.getTime() ?? r.openedAt.getTime()
    return {
      runId: r.id, name: w.name, ownerRef: w.ownerRef, openedAt: r.openedAt, expectedOffAt: r.expectedOffAt, status: r.status,
      heartbeatAgeMin: min(now - beat),
      overdue: r.status === 'overdue' || now > limit + w.graceMin * 60_000,
      orphaned: r.status === 'orphaned' || now - beat > 3 * w.heartbeatEveryMin * 60_000,
    }
  })
  const { powerWindows: _pw, ...rest } = asset
  const [events, health] = await Promise.all([
    prisma.securityEvent.findMany({
      where: { type: { startsWith: 'dco.' }, rawEvent: { path: ['assetId'], equals: id } },
      orderBy: { createdAt: 'desc' }, take: 20,
      select: { id: true, type: true, severity: true, title: true, acknowledged: true, createdAt: true },
    }),
    prisma.sourceHealth.findMany({ where: { source: { in: ['unifi', 'power_probe', 'bmc'] } }, select: { source: true, lastSeenAt: true } }),
  ])
  return NextResponse.json({ asset: rest, windows, events, sources: health })
}

export async function PATCH(request: Request, { params }: Ctx) {
  try { await requireAdmin() } catch { return unauthorized() }
  const body = await request.json().catch(() => null) as { known?: unknown } | null
  if (typeof body?.known !== 'boolean') return NextResponse.json({ error: 'known must be true or false' }, { status: 400 })
  const { count } = await prisma.asset.updateMany({ where: { id: (await params).id, mergedIntoId: null }, data: { known: body.known } })
  return count ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'Asset not found' }, { status: 404 })
}
