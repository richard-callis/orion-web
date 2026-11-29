/**
 * GET /api/monitoring/security/assets: Inventory list (docs/design/dco-visibility.md §8).
 * Filters: kind, state, network (VLAN), unknown=1 (known=false only), q (IP / MAC in colon, dash, dotted or bare form / hostname, live or past).
 * Also returns the health of the inventory sources so the UI can show per-source staleness.
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { normMac } from '@/lib/security/dco-inventory'
import { computeSourceStatus } from '@/lib/security/source-health-utils'

export const dynamic = 'force-dynamic'

const LIMIT = 500
const INVENTORY_SOURCES = ['unifi', 'k8s_inventory']

/**
 * The string to match against stored MACs (lowercase, colon-separated). A query made only of hex digits and
 * : - . separators with exactly 12 digits is a MAC in any common form (aa:bb:.., aa-bb-.., aabb.ccdd.eeff, bare)
 * and is rewritten to the colon form; anything else (a hostname that merely contains 12 hex chars, a partial MAC)
 * keeps the case/dash-only normalisation.
 */
function macSearchTerm(q: string): string {
  if (/^[0-9a-f:.-]+$/i.test(q)) {
    const hex = q.replace(/[^0-9a-f]/gi, '').toLowerCase()
    if (hex.length === 12) return hex.match(/../g)!.join(':')
  }
  return normMac(q)
}

export async function GET(request: Request) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const sp = new URL(request.url).searchParams
  const q = (sp.get('q') ?? '').trim().slice(0, 100)
  const mac = macSearchTerm(q)
  const where = {
    mergedIntoId: null,
    ...(sp.get('kind') ? { kind: sp.get('kind')! } : {}),
    ...(sp.get('state') ? { state: sp.get('state')! } : {}),
    ...(sp.get('network') ? { vlan: sp.get('network')! } : {}),
    ...(sp.get('unknown') === '1' ? { known: false } : {}),
    ...(q ? { OR: [
      { name: { contains: q, mode: 'insensitive' as const } },
      { primaryIp: { contains: q } },
      { primaryMac: { contains: mac } },
      { addresses: { some: { value: { contains: q, mode: 'insensitive' as const } } } },
      { addresses: { some: { value: { contains: mac } } } },
    ] } : {}),
  }
  const [rows, health, envHealth, vlans] = await Promise.all([
    prisma.asset.findMany({
      where, orderBy: { name: 'asc' }, take: LIMIT + 1,
      select: { id: true, name: true, kind: true, state: true, primaryIp: true, primaryMac: true, vlan: true, lastSeen: true, known: true },
    }),
    prisma.sourceHealth.findMany({ where: { source: { in: INVENTORY_SOURCES } }, select: { source: true, lastSeenAt: true, staleAfterMs: true } }),
    prisma.environmentSourceHealth.findMany({ where: { source: { in: INVENTORY_SOURCES } }, select: { source: true, lastSeenAt: true, staleAfterMs: true, environmentId: true, environment: { select: { name: true } } } }),
    prisma.asset.findMany({ where: { mergedIntoId: null, vlan: { not: null } }, distinct: ['vlan'], select: { vlan: true } }),
  ])
  const truncated = rows.length > LIMIT
  const assets = rows.slice(0, LIMIT)
  const now = Date.now()
  const sources = [...health.map(s => ({ ...s, environmentId: null, environment: null })), ...envHealth].map(s => ({
    source: s.source, lastSeenAt: s.lastSeenAt, environmentId: s.environmentId, environmentName: s.environment?.name ?? null,
    status: computeSourceStatus(s.lastSeenAt ? new Date(s.lastSeenAt).getTime() : 0, now, s.staleAfterMs),
  }))
  return NextResponse.json({ assets, truncated, sources, networks: vlans.map(v => v.vlan).filter(Boolean).sort() })
}
