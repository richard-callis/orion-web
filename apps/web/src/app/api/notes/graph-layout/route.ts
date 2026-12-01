/** POST /api/notes/graph-layout: admin asks the worker to recompute the saved layout now if it is stale (no debounce). Returns at once; the worker does the work. */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { requestGraphLayout } from '@/lib/graph-layout'

export const dynamic = 'force-dynamic'

export async function POST() {
  try { await requireAdmin() } catch (e) { const m = (e as Error).message; return NextResponse.json({ error: m }, { status: m.startsWith('MFA') ? 403 : 401 }) }
  await requestGraphLayout(true)
  return NextResponse.json({ ok: true, queued: true })
}
