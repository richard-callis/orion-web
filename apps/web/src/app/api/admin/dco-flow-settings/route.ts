/**
 * Admin API for the DCO flow settings (top-N per bucket, rollup retention days, batch dedup window).
 * Values live in SystemSetting and are read at runtime by ingest and by security-retention-daily.
 */
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'
import { FLOW_SETTINGS, getFlowSettings, validFlowSetting } from '@/lib/security/dco-flows'

const limits = () => Object.fromEntries(Object.entries(FLOW_SETTINGS).map(([n, s]) => [n, { default: s.def, min: s.min, max: s.max }]))

const deny = (e: unknown) => { const m = (e as Error).message; return NextResponse.json({ error: m }, { status: m.startsWith('MFA') ? 403 : 401 }) }

export async function GET() {
  try { await requireAdmin() } catch (e) { return deny(e) }
  return NextResponse.json({ settings: await getFlowSettings(), limits: limits() })
}

/** PATCH { topN?, retention5mDays?, retention1hDays?, batchDedupHours? }: integers inside the limits, audited. */
export async function PATCH(req: NextRequest) {
  let admin
  try { admin = await requireAdmin() } catch (e) { return deny(e) }
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const names = Object.keys(body ?? {}) as (keyof typeof FLOW_SETTINGS)[]
  if (!body || typeof body !== 'object' || !names.length) return NextResponse.json({ error: 'Expected an object of settings' }, { status: 400 })
  const bad = names.filter(n => !(n in FLOW_SETTINGS) || !validFlowSetting(n, body[n]))
  if (bad.length) return NextResponse.json({ error: `Invalid: ${bad.join(', ')} (integers within limits)`, limits: limits() }, { status: 400 })

  const before = await getFlowSettings()
  const merged = { ...before, ...(body as Partial<typeof before>) }
  if (merged.retention1hDays < merged.retention5mDays) return NextResponse.json({ error: 'retention1hDays must be >= retention5mDays' }, { status: 400 })
  await prisma.$transaction(names.map(n => prisma.systemSetting.upsert({ where: { key: FLOW_SETTINGS[n].key }, update: { value: body[n] as number }, create: { key: FLOW_SETTINGS[n].key, value: body[n] as number } })))
  const after = await getFlowSettings()
  await logAudit({ userId: admin.id, action: 'settings_update', target: 'settings:dco-flows', detail: { before, after }, ipAddress: getClientIp(req), userAgent: getUserAgent(req.headers) }).catch(() => {})
  return NextResponse.json({ ok: true, settings: after })
}
