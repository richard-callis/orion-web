import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertConversationOwner } from '@/lib/conversation-owner'

export const dynamic = 'force-dynamic'

// GET /api/conversations/[id]/traces — Get trace timeline for a conversation
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const check = await assertConversationOwner(req, id)
  if (check instanceof NextResponse) return check
  const traces = await prisma.agentTrace.findMany({
    where: { conversationId: id },
    orderBy: { step: 'asc' },
  })
  return NextResponse.json(traces)
}
