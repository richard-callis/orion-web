/**
 * GET /api/environments/:id/deployment-status?app=<name>[&expectedRevision=<sha>][&expectedImage=<image>][&since=<iso time>]
 *
 * Read-only deployment verdict for one Argo CD Application from the gateway's cached state
 * (see lib/deployment-status.ts). Never triggers a sync. Auth: a signed-in user.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { deploymentStatus, REVISION_RE, REVISION_ERROR, SINCE_ERROR } from '@/lib/deployment-status'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const q = req.nextUrl.searchParams
  const app = q.get('app')?.trim()
  if (!app) return NextResponse.json({ error: 'app is required' }, { status: 400 })
  const expectedRevision = q.get('expectedRevision')?.trim() || undefined
  if (expectedRevision && !REVISION_RE.test(expectedRevision)) return NextResponse.json({ error: REVISION_ERROR.replace('Error: ', '') }, { status: 400 })
  const since = q.get('since')?.trim() || undefined
  if (since && Number.isNaN(Date.parse(since))) return NextResponse.json({ error: SINCE_ERROR.replace('Error: ', '') }, { status: 400 })
  const env = await prisma.environment.findUnique({ where: { id: (await params).id }, select: { id: true, name: true, type: true, metadata: true } })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(deploymentStatus(env, app, { revision: expectedRevision, image: q.get('expectedImage')?.trim() || undefined, since }))
}
