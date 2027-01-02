/**
 * One reader per kind of thing that waits for a person (GET /api/needs-you). The queries the older
 * routes use live here, so the two cannot drift. Never returns arguments, payloads, plans or comments.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { scrubSecrets } from '@/lib/redact'
import { ACTION_LABELS } from '@/lib/security/action-labels'
import { INTERRUPTED, openRequestsWhere } from '@/lib/security/containment-action'
import { waitingForOwner, type WaitingForOwner } from '@/lib/specs/waiting'

export type Kind = 'security' | 'plan' | 'factory' | 'tool' | 'tool_request' | 'limit'
export interface Item { id: string; kind: Kind; title: string; detail: string; since: Date; href: string }
export interface Caller { id: string; role: string }

/**
 * Actions awaiting an operator. Rows carry their incident's environment, so the web app's own
 * ENVIRONMENT_ID must not narrow this list.
 */
export const pendingActionsWhere = (envId?: string | null): Prisma.ActionAuditWhereInput =>
  ({ ...(envId ? { environmentId: envId } : {}), status: 'pending', tier: { in: ['approve', 'escalate'] } })
/** Open containment requests (pending, or cut off by a restart); the environment is their incident's. */
export const pendingContainmentWhere = async (envId?: string | null): Promise<Prisma.ContainmentRequestWhereInput> =>
  ({ ...await openRequestsWhere(), ...(envId ? { incident: { environmentId: envId } } : {}) })
export const PENDING_TOOLS = { status: 'pending' } satisfies Prisma.McpToolWhereInput
export const PENDING_TOOL_REQUESTS = { status: 'pending' } satisfies Prisma.ToolApprovalRequestWhereInput

export const openSpecs = () => prisma.spec.findMany({
  where: { status: { notIn: ['done', 'superseded', 'abandoned'] } },
  select: {
    id: true, ref: true, title: true, repo: true, status: true, source: true, docsPrUrl: true, updatedAt: true,
    stages: { select: { stage: true, state: true, gateState: true, prUrl: true, usage: true, approvedByUserId: true, uiApprovedByUserId: true, updatedAt: true } },
    slices: { select: { key: true, state: true, gateState: true, prUrl: true, usage: true, updatedAt: true } },
  },
})
type OpenSpec = Awaited<ReturnType<typeof openSpecs>>[number]
/** Activity is also in the stage and slice rows. */
export const lastChange = (row: OpenSpec) => Math.max(...[row, ...row.stages, ...row.slices].map(r => r.updatedAt.getTime()))
// Whether spec.md has open questions is only in git, so it is passed as not known.
export const specWaiting = ({ status, source, stages, slices, docsPrUrl }: OpenSpec) => waitingForOwner({
  status, source, stages, slices, docsPrUrl: docsPrUrl ?? stages.find(s => s.stage === 'tasks')?.prUrl ?? null, clarifications: null,
})

/** An identifier as words. Scrubbed first: token formats need their underscores. */
const words = (name: string) => scrubSecrets(name).text.replace(/_/g, ' ')

export async function securityItems(): Promise<Item[]> {
  const [actions, containment] = await Promise.all([
    prisma.actionAudit.findMany({
      where: pendingActionsWhere(),
      select: { id: true, actionType: true, proposedBy: true, createdAt: true, incident: { select: { severity: true } } },
    }),
    pendingContainmentWhere().then(where => prisma.containmentRequest.findMany({
      where,
      select: { id: true, action: true, status: true, createdAt: true, incident: { select: { severity: true } } },
    })),
  ])
  return [
    ...actions.map(a => ({
      id: a.id, kind: 'security' as const, since: a.createdAt, href: '/security/approvals',
      title: `Security action: ${ACTION_LABELS[a.actionType] ?? words(a.actionType)}`,
      detail: `Proposed by ${a.proposedBy}.${a.incident ? ` Incident severity ${a.incident.severity} of 100.` : ''}`,
    })),
    ...containment.map(c => ({
      id: c.id, kind: 'security' as const, since: c.createdAt, href: '/security/approvals',
      title: `Containment request: ${words(c.action)}`,
      // An open request that is already 'approved' is one whose run was cut off.
      detail: `Incident severity ${c.incident.severity} of 100.${c.status === 'approved' ? ` ${INTERRUPTED}.` : ''}`,
    })),
  ]
}

const PAUSES = {
  plan: { pendingReason: 'plan_approval', eventType: 'plan_pending_approval' },
  // A run that got past the budget gate logs one of the other two; the pendingReason stays.
  limit: { pendingReason: 'budget_paused', eventType: { in: ['budget_gate', 'started', 'federated'] } },
}
export async function pausedTaskItems(kind: keyof typeof PAUSES, caller: Caller): Promise<Item[]> {
  if (caller.role === 'readonly') return []
  const { pendingReason, eventType } = PAUSES[kind]
  const rows = await prisma.task.findMany({
    where: {
      status: 'pending_validation',
      AND: [
        { metadata: { path: ['pendingReason'], equals: pendingReason } },
        // An approved plan keeps its pendingReason; the approval card requires planApproved false.
        ...(kind === 'plan' ? [{ metadata: { path: ['planApproved'], equals: false } }] : []),
      ],
      // assertCanModify (admin, creator, or an ownerless task), narrowed to what GET /api/tasks shows a user.
      ...(caller.role !== 'admin' && { OR: [{ createdBy: caller.id }, { createdBy: null, assignedUserId: caller.id }] }),
    },
    // The pause event dates the wait: updatedAt moves again when an approval is escalated.
    select: { id: true, title: true, metadata: true, updatedAt: true, events: { where: { eventType }, orderBy: { createdAt: 'desc' }, take: 1, select: { eventType: true, createdAt: true } } },
  })
  const paused = kind === 'limit' ? rows.filter(t => !t.events[0] || t.events[0].eventType === 'budget_gate') : rows
  return paused.map(t => {
    const meta = (t.metadata ?? {}) as Record<string, unknown>
    const risk = ['low', 'medium', 'high', 'critical'].find(r => r === meta.planRisk)
    const reason = typeof meta.budgetReason === 'string' && meta.budgetReason ? meta.budgetReason : 'Token budget exceeded'
    return {
      id: t.id, kind, title: t.title, since: t.events[0]?.createdAt ?? t.updatedAt,
      // The approval card floats over every page; the task dialog would cover it.
      href: kind === 'plan' ? '/tasks' : `/tasks?taskId=${encodeURIComponent(t.id)}`,
      detail: kind === 'plan'
        ? `A plan${risk ? ` with ${risk} risk` : ''} is waiting for approval.`
        : `${reason}. Once there is budget again, set its status to Backlog to run it.`,
    }
  })
}

const OWED: Record<Exclude<NonNullable<WaitingForOwner>['kind'], 'approve'>, string> = {
  answer_questions: 'There are open questions to answer.',
  blocked: 'The work is blocked.', merge: 'A pull request is ready to merge.',
}
/** The words of /factory for the stages. */
const DOCS = { spec: 'description', plan: 'plan', tasks: 'task list' } as const
export async function factoryItems(): Promise<Item[]> {
  return (await openSpecs()).flatMap(row => {
    const owed = specWaiting(row)
    if (!owed) return []
    const detail = owed.kind === 'approve' ? `The ${DOCS[owed.stage ?? 'spec']} is ready for your approval.` : OWED[owed.kind]
    const ready = row.slices.filter(s => s.state === 'in_review' && s.gateState === 'approved' && s.prUrl)
    const waiting = owed.kind === 'approve' || owed.kind === 'answer_questions' ? row.stages.filter(s => s.stage === owed.stage)
      : owed.kind === 'blocked' ? row.slices.filter(s => s.state === 'blocked')
      : ready.length ? ready : row.stages.filter(s => s.stage === 'tasks')
    // No row records when the wait began; the last change of the oldest waiting row is the nearest.
    const since = new Date(waiting.length ? Math.min(...waiting.map(r => r.updatedAt.getTime())) : lastChange(row))
    return [{ id: row.id, kind: 'factory' as const, title: row.title, detail, since, href: '/factory' }]
  })
}

export async function toolItems(): Promise<Item[]> {
  const rows = await prisma.mcpTool.findMany({
    where: PENDING_TOOLS,
    select: { id: true, name: true, proposedAt: true, createdAt: true, environment: { select: { name: true } } },
  })
  return rows.map(t => ({
    id: t.id, kind: 'tool', title: `New tool: ${t.name}`, detail: `Proposed for environment ${t.environment.name}.`,
    since: t.proposedAt ?? t.createdAt, href: '/admin/environments',
  }))
}

export async function toolRequestItems(caller: Caller): Promise<Item[]> {
  const rows = await prisma.toolApprovalRequest.findMany({
    // Nobody may decide their own request (POST /api/tool-approvals/[id]).
    where: { ...PENDING_TOOL_REQUESTS, userId: { not: caller.id } },
    select: { id: true, toolName: true, createdAt: true },
  })
  return rows.map(r => ({
    id: r.id, kind: 'tool_request', title: `Run once: ${r.toolName}`, detail: 'Waiting for permission to run this tool one time.',
    since: r.createdAt, href: '/admin/approvals',
  }))
}
