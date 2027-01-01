/** Everything that waits for a person. Any logged-in user; lib/needs-you limits it to what they may decide. */
import { NextResponse } from 'next/server'
import { requireAdmin, requireAuth, type AppUser } from '@/lib/auth'
import { needsYou } from '@/lib/needs-you'

export const dynamic = 'force-dynamic'

export async function GET() {
  let caller: AppUser
  try { caller = await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const isAdmin = await requireAdmin().then(() => true, error => {
    if (caller.role === 'admin') console.error(`[needs-you] admin sources not read: ${error instanceof Error ? error.message : String(error)}`)
    return false
  })
  return NextResponse.json(await needsYou(caller, isAdmin))
}
