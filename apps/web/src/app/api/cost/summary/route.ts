import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireServiceAuth } from '@/lib/auth'
import { PERIODS, summarize, windows, type Period } from '@/lib/costs'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  let user
  try { user = await requireServiceAuth(req) } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const asked = new URL(req.url).searchParams.get('period') ?? ''
  const period = Object.hasOwn(PERIODS, asked) ? (asked as Period) : 'month'
  const now = new Date()
  const [rows, models] = await Promise.all([
    prisma.agentTokenUsage.findMany({
      where: { recordedAt: { gte: new Date(windows(period, now).since) } },
      select: {
        agentId: true, modelId: true, taskId: true, inputTokens: true, outputTokens: true, recordedAt: true,
        agent: { select: { createdBy: true, name: true, role: true, tokenBudgetDay: true, tokenBudgetMonth: true } },
      },
    }),
    // Without prices the tokens are still worth showing; the page says what is missing.
    prisma.externalModel.findMany({ select: { id: true, name: true, provider: true, modelId: true, selfHosted: true, inputPricePer1M: true, outputPricePer1M: true } }).catch(() => null),
  ])

  // As GET /api/agents: a non-admin sees no role or budget of another user's agent. No user means a service call.
  const others = (owner: string | null) => !!user && user.role !== 'admin' && owner !== null && owner !== user.id
  const seen = rows.map(({ agent: { createdBy, ...agent }, ...row }) => ({ ...row, agent: others(createdBy) ? { ...agent, role: null, tokenBudgetDay: null, tokenBudgetMonth: null, hidden: true } : agent }))
  return NextResponse.json({ ...summarize(seen, models ?? [], period, now), pricesMissing: !models, period })
}
