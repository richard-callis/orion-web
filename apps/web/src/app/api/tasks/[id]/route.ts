import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireServiceAuth, assertCanModify } from '@/lib/auth'
import { parseBodyOrError, UpdateTaskSchema } from '@/lib/validate'
import { handlePlanPatch } from '@/lib/plan-patch'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null
  const task = await prisma.task.findUnique({
    where: { id: (await params).id },
    include: {
      agent:        true,
      assignedUser: true,
      feature:      { include: { epic: true } },
      events:       { orderBy: { createdAt: 'asc' } },
    },
  })
  if (!task) return new NextResponse(null, { status: 404 })
  // Scope GET to task creator or admin/service (consistent with PUT/DELETE)
  await assertCanModify(caller, isService, task.createdBy)
  return NextResponse.json(task)
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null

  // Check ownership
  const existing = await prisma.task.findUnique({ where: { id: (await params).id } })
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (existing.kind === 'bug') return NextResponse.json({ error: 'This is a bug: use /api/bugs' }, { status: 409 })
  await assertCanModify(caller, isService, existing.createdBy)

  // SOC2 [INPUT-001]: Validate request body with Zod schema
  const result = await parseBodyOrError(req, UpdateTaskSchema)
  if ('error' in result) return result.error

  const { data } = result

  // SOC2: Validate the target user exists before reassigning
  if (data.assignedUserId) {
    const target = await prisma.user.findUnique({ where: { id: data.assignedUserId }, select: { id: true } })
    if (!target) return NextResponse.json({ error: 'Assigned user not found' }, { status: 400 })
  }

  // The agent this request newly assigns; re-sending the current one is not a new assignment.
  const newAgentId = data.assignedAgentId !== existing.assignedAgent ? data.assignedAgentId : null
  if (data.assignedAgentId) {
    const target = await prisma.agent.findUnique({ where: { id: data.assignedAgentId }, select: { id: true, metadata: true } })
    if (!target) return NextResponse.json({ error: 'Assigned agent not found' }, { status: 400 })
    if (newAgentId && (target.metadata as Record<string, unknown> | null)?.archived === true) {
      return NextResponse.json({ error: 'Assigned agent is archived' }, { status: 400 })
    }
  }

  const dbData: Record<string, unknown> = {}
  if (data.status          !== undefined) dbData.status          = data.status
  if (data.title           !== undefined) dbData.title           = data.title
  if (data.description     !== undefined) dbData.description     = data.description
  if (data.plan            !== undefined) dbData.plan            = data.plan
  if (data.priority        !== undefined) dbData.priority        = data.priority
  if (data.assignedAgentId !== undefined) dbData.assignedAgent   = data.assignedAgentId || null
  if (data.assignedUserId  !== undefined) dbData.assignedUserId  = data.assignedUserId  || null
  if (data.planProgress    !== undefined) dbData.planProgress    = data.planProgress
  if (data.planApprovedBy  !== undefined) dbData.planApprovedBy  = data.planApprovedBy
  if (data.planApprovedAt  !== undefined) dbData.planApprovedAt  = data.planApprovedAt ? new Date(data.planApprovedAt) : null
  if (data.dependsOn       !== undefined) dbData.dependsOn       = data.dependsOn
  if (data.wave            !== undefined) dbData.wave            = data.wave
  const id = (await params).id
  const update = (db: Pick<typeof prisma, 'task'>) => db.task.update({
    where: { id },
    data: dbData,
    include: { agent: true, assignedUser: true },
  })
  let task: Awaited<ReturnType<typeof update>> | null
  // SOC2 [M-008]: the same pending-task cap as POST /api/tasks, counted in a serializable transaction.
  if (newAgentId && (data.status ?? existing.status) === 'pending') {
    const maxPending = parseInt(process.env.MAX_PENDING_TASKS_PER_AGENT ?? '50', 10)
    try {
      task = await prisma.$transaction(async (tx) => {
        const pendingCount = await tx.task.count({ where: { assignedAgent: newAgentId, status: 'pending' } })
        return pendingCount >= maxPending ? null : update(tx)
      }, { isolationLevel: 'Serializable' })
    } catch (e: any) {
      if (e?.code === 'P2034') return NextResponse.json({ error: 'Conflict, please retry' }, { status: 409 })
      throw e
    }
    if (!task) return NextResponse.json({ error: 'Task queue full' }, { status: 429 })
  } else {
    task = await update(prisma)
  }

  // When an agent is assigned, add them to the feature's chat room (if one exists)
  if (data.assignedAgentId && existing.featureId) {
    const featureRoom = await prisma.chatRoom.findFirst({
      where: { featureId: existing.featureId, type: 'feature' },
      select: { id: true },
    })
    if (featureRoom) {
      await prisma.chatRoomMember.upsert({
        where: { roomId_agentId: { roomId: featureRoom.id, agentId: data.assignedAgentId as string } },
        create: { roomId: featureRoom.id, agentId: data.assignedAgentId as string, role: 'member' },
        update: {},
      })
    }
  }

  return NextResponse.json(task)
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return handlePlanPatch('task', (await params).id, req)
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null

  // Check ownership
  const existing = await prisma.task.findUnique({ where: { id: (await params).id } })
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (existing.kind === 'bug') return NextResponse.json({ error: 'This is a bug: use /api/bugs' }, { status: 409 })
  await assertCanModify(caller, isService, existing.createdBy)

  await prisma.task.delete({ where: { id: (await params).id } })
  return new NextResponse(null, { status: 204 })
}
