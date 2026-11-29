/** Admin API for the settings registry (design §10.1): list, change (validated, audited) and reset to the seeded default. */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { getClientIp, getUserAgent } from '@/lib/audit'
import { changeSetting, resetSetting, listSettings } from '@/lib/settings-registry'

const deny = (e: unknown) => { const m = (e as Error).message; return NextResponse.json({ error: m }, { status: m.startsWith('MFA') ? 403 : 401 }) }

export async function GET() {
  try { await requireAdmin() } catch (e) { return deny(e) }
  return NextResponse.json({ settings: await listSettings() })
}

/** PATCH { key, value } changes a setting; PATCH { key, reset: true } restores the seeded default. */
export async function PATCH(req: NextRequest) {
  let admin
  try { admin = await requireAdmin() } catch (e) { return deny(e) }
  const body = (await req.json().catch(() => null)) as { key?: unknown; value?: unknown; reset?: unknown } | null
  if (!body || typeof body.key !== 'string' || (body.reset !== true && !('value' in body))) return NextResponse.json({ error: 'Expected { key, value } or { key, reset: true }' }, { status: 400 })
  const meta = { ipAddress: getClientIp(req), userAgent: getUserAgent(req.headers) }
  const r = body.reset === true ? await resetSetting(body.key, admin, meta) : await changeSetting(body.key, body.value, admin, meta)
  return r.ok ? NextResponse.json({ ok: true, before: r.before, after: r.after }) : NextResponse.json({ error: r.error }, { status: r.status })
}
