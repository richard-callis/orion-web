/**
 * GET /api/environments/:id/deployment-status?app=<name>[&expectedRevision=<sha>][&expectedImage=<image>]
 *
 * Read-only deployment verdict for one Argo CD Application from the gateway's cached state
 * (see lib/deployment-status.ts). Never triggers a sync. Auth: a signed-in user.
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { deploymentStatus } from '@/lib/deployment-status'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const q = req.nextUrl.searchParams
  const app = q.get('app')?.trim()
  if (!app) return NextResponse.json({ error: 'app is required' }, { status: 400 })
  const env = await prisma.environment.findUnique({ where: { id: (await params).id }, select: { id: true, name: true, metadata: true } })
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(deploymentStatus(env, app, { revision: q.get('expectedRevision')?.trim() || undefined, image: q.get('expectedImage')?.trim() || undefined }))
}
