import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { parseBodyOrError, UpdateAgentSchema } from '@/lib/validate'
import { requireAdmin, requireAuth, assertCanModify } from '@/lib/auth'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'

/**
 * Map an assertCanModify rejection to the right HTTP status.
 * Returns null when access is allowed.
 */
async function guardAccess(
  caller: Awaited<ReturnType<typeof requireAuth>> | null,
  recordCreatedBy: string | null,
): Promise<NextResponse | null> {
  // Null createdBy = shared/system agent. Only admins may modify these.
  if (recordCreatedBy === null) {
    try { await requireAdmin() } catch {
      return new NextResponse(null, { status: 403 })
    }
    return null
  }
  try {
    await assertCanModify(caller, /* isService */ false, recordCreatedBy)
    return null
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (msg === 'Forbidden') return new NextResponse(null, { status: 403 })
    return new NextResponse(null, { status: 401 })
  }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const agent = await prisma.agent.findUnique({
    where: { id: (await params).id },
    include: {
      tasks: { orderBy: { updatedAt: 'desc' }, take: 20 },
      messages: { orderBy: { createdAt: 'desc' }, take: 10 },
    },
  })
  if (!agent) return new NextResponse(null, { status: 404 })
  // SOC2 [L3]: never return the per-agent MCP token (a credential)
  const { mcpToken: _mcpToken, ...safeAgent } = agent
  return NextResponse.json(safeAgent)
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Require authenticated user; admin or creator may modify.
  let caller
  try { caller = await requireAuth() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const existing = await prisma.agent.findUnique({ where: { id: (await params).id }, select: { createdBy: true, metadata: true } })
  if (!existing) return new NextResponse(null, { status: 404 })

  const denied = await guardAccess(caller, existing.createdBy ?? null)
  if (denied) return denied

  // SOC2 [INPUT-001]: Validate request body with Zod schema
  const result = await parseBodyOrError(req, UpdateAgentSchema)
  if ('error' in result) return result.error

  const { data: validatedData } = result
  const data: Record<string, unknown> = {}
  if (validatedData.name        !== undefined) data.name        = validatedData.name
  if (validatedData.type        !== undefined) data.type        = validatedData.type
  if (validatedData.role        !== undefined) data.role        = validatedData.role
  if (validatedData.description !== undefined) data.description = validatedData.description
  // SOC2: Only admins may change token budgets — a non-admin creator must not be able
  // to self-escalate past admin-set cost controls on an agent they created. Silently
  // strip these fields for non-admin callers rather than erroring, consistent with how
  // other partial-update routes ignore fields the caller isn't authorized to change.
  if (validatedData.tokenBudgetDay !== undefined && caller.role === 'admin') {
    data.tokenBudgetDay = validatedData.tokenBudgetDay
  }
  if (validatedData.tokenBudgetMonth !== undefined && caller.role === 'admin') {
    data.tokenBudgetMonth = validatedData.tokenBudgetMonth
  }
  if (validatedData.metadata !== undefined) {
    // Deep merge metadata so callers can update contextConfig without wiping systemPrompt
    const existingMeta = (existing?.metadata ?? {}) as Record<string, unknown>
    const metadata: Record<string, unknown> = { ...existingMeta, ...validatedData.metadata }
    // null is the form's "human" agent: drop the model settings, keep everything else.
    if (validatedData.metadata === null) delete metadata.contextConfig
    // contextConfig merges key by key: a caller that sends some settings must not drop
    // the others (allowedTools, planBeforeExecute, …). Only an explicit null removes one;
    // contextConfig: null itself clears them all.
    const sent = validatedData.metadata?.contextConfig
    if (sent !== undefined && sent !== null) {
      if (typeof sent !== 'object' || Array.isArray(sent)) {
        return NextResponse.json({ error: 'metadata.contextConfig must be an object or null' }, { status: 400 })
      }
      const merged: Record<string, unknown> = { ...(existingMeta.contextConfig as object | undefined), ...sent }
      for (const [key, value] of Object.entries(sent)) if (value === null) delete merged[key]
      metadata.contextConfig = merged
    }
    data.metadata = metadata
  }
  const agent = await prisma.agent.update({ where: { id: (await params).id }, data })
  const { mcpToken: _mcpToken, ...safeAgent } = agent
  return NextResponse.json(safeAgent)
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let caller
  try { caller = await requireAuth() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const agent = await prisma.agent.findUnique({ where: { id: (await params).id }, select: { name: true, createdBy: true } })
  if (!agent) return new NextResponse(null, { status: 404 })

  const denied = await guardAccess(caller, agent.createdBy ?? null)
  if (denied) return denied

  const agentId = (await params).id
  // Unassign tasks first to avoid FK violation
  await prisma.task.updateMany({ where: { assignedAgent: agentId }, data: { assignedAgent: null } })
  try {
    await prisma.agent.delete({ where: { id: agentId } })
  } catch (e: any) {
    if (e?.code === 'P2025') return new NextResponse(null, { status: 404 })
    throw e
  }

  // SOC2: audit agent deletion
  logAudit({
    userId: caller.id,
    action: 'agent_delete',
    target: `agent:${agentId}`,
    detail: { name: agent?.name },
    ipAddress: getClientIp(req),
    userAgent: getUserAgent(req.headers),
  }).catch(() => {})

  return new NextResponse(null, { status: 204 })
}
