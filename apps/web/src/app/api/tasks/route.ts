import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireServiceAuth, requireWriteAccess } from '@/lib/auth'
import { parseBodyOrError, CreateTaskSchema } from '@/lib/validate'
import { z } from 'zod'

const TaskQuerySchema = z.object({
  kind:          z.enum(['task', 'bug']).default('task'),
  status:        z.enum(['pending', 'in_progress', 'pending_validation', 'done', 'failed', 'blocked']).optional(),
  featureId:     z.string().max(100).optional(),
  assignedAgent: z.string().max(100).optional(),
  priority:      z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  limit:         z.coerce.number().int().min(1).max(1000).default(500),
})

export async function GET(req: NextRequest) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null
  const { searchParams } = new URL(req.url)

  const parsed = TaskQuerySchema.safeParse({
    kind:          searchParams.get('kind') ?? undefined,
    status:        searchParams.get('status') ?? undefined,
    featureId:     searchParams.get('featureId') ?? undefined,
    assignedAgent: searchParams.get('assignedAgent') ?? undefined,
    priority:      searchParams.get('priority') ?? undefined,
    limit:         searchParams.get('limit') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query parameters', issues: parsed.error.issues }, { status: 400 })
  }
  const { kind, status, featureId, assignedAgent, priority, limit } = parsed.data

  const where: Record<string, unknown> = { kind }
  if (status)        where.status        = status
  if (featureId)     where.featureId     = featureId
  if (assignedAgent) where.assignedAgent = assignedAgent
  if (priority)      where.priority      = priority

  // SOC2: Non-admin users only see tasks they created or are assigned to
  if (!isService && caller && caller.role !== 'admin') {
    where.OR = [
      { createdBy: caller.id },
      { assignedUserId: caller.id },
    ]
  }

  const tasks = await prisma.task.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    take: limit,
    include: { agent: true, feature: { include: { epic: true } } },
  })
  return NextResponse.json(tasks)
}

export async function POST(req: NextRequest) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null

  // SOC2: readonly users may not create tasks
  if (!isService && caller && caller.role === 'readonly') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // SOC2 [INPUT-001]: Validate request body with Zod schema
  const result = await parseBodyOrError(req, CreateTaskSchema)
  if ('error' in result) return result.error

  const { data } = result

  // SOC2 [M-008]: Cap pending tasks per agent to prevent queue flooding / resource exhaustion.
  // count + create in a serializable transaction to prevent TOCTOU bypass by concurrent POSTs.
  if (data.assignedAgentId) {
    const maxPending = parseInt(process.env.MAX_PENDING_TASKS_PER_AGENT ?? '50', 10)
    let task: Awaited<ReturnType<typeof prisma.task.create>> | null
    try {
      task = await prisma.$transaction(async (tx) => {
        const pendingCount = await tx.task.count({
          where: { assignedAgent: data.assignedAgentId, status: 'pending' },
        })
        if (pendingCount >= maxPending) return null
        return tx.task.create({
          data: {
            title:          data.title,
            description:    data.description   ?? null,
            plan:           data.plan          ?? null,
            priority:       data.priority      ?? 'medium',
            featureId:      data.featureId     ?? null,
            assignedAgent:  data.assignedAgentId ?? null,
            assignedUserId: data.assignedUserId  ?? null,
            createdBy:      isService ? null : (caller?.id ?? null),
          },
          include: { agent: true },
        })
      }, { isolationLevel: 'Serializable' })
    } catch (e: any) {
      // Serialization failure — retry is the caller's responsibility
      if (e?.code === 'P2034') {
        return NextResponse.json({ error: 'Conflict, please retry' }, { status: 409 })
      }
      if (e?.code === 'P2003') return unknownReferenceResponse()
      throw e
    }
    if (!task) return NextResponse.json({ error: 'Task queue full' }, { status: 429 })
    return NextResponse.json(task, { status: 201 })
  }

  try {
    const task = await prisma.task.create({
      data: {
        title:          data.title,
        description:    data.description   ?? null,
        plan:           data.plan          ?? null,
        priority:       data.priority      ?? 'medium',
        featureId:      data.featureId     ?? null,
        assignedAgent:  data.assignedAgentId ?? null,
        assignedUserId: data.assignedUserId  ?? null,
        createdBy:      isService ? null : (caller?.id ?? null),
      },
      include: { agent: true },
    })
    return NextResponse.json(task, { status: 201 })
  } catch (e: any) {
    if (e?.code === 'P2003') return unknownReferenceResponse()
    throw e
  }
}

/** A foreign key (agent, user, feature) points at a row that doesn't exist. */
function unknownReferenceResponse() {
  return NextResponse.json({ error: 'Unknown agent, user or feature id' }, { status: 400 })
}
