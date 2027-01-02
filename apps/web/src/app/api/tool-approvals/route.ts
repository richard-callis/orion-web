export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { PENDING_TOOL_REQUESTS } from '@/lib/needs-you/sources'

export async function GET() {
  await requireAdmin()
  const requests = await prisma.toolApprovalRequest.findMany({
    where: PENDING_TOOL_REQUESTS,
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  return NextResponse.json(requests)
}
