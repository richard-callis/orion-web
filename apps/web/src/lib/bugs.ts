/**
 * The one place a bug is read and written. A bug is a Task of kind "bug" (title,
 * description, state, assignee, updatedAt) plus its Bug row (everything else),
 * returned here as one flat object in the shape the bugs API has always had.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { ENDED } from '@/lib/dispatcher-usage'

const INCLUDE = {
  task: { include: { assignedUser: { select: { id: true, name: true, username: true, email: true, role: true } } } },
} satisfies Prisma.BugInclude

type Row = Prisma.BugGetPayload<{ include: typeof INCLUDE }>

const taskStatus = (bugStatus: string) =>
  ['resolved', 'closed', 'wont_fix'].includes(bugStatus) ? 'done' : bugStatus === 'in_progress' ? 'in_progress' : 'pending'

const taskPriority = (severity: string) => (severity === 'critical' ? 'urgent' : severity === 'low' || severity === 'high' ? severity : 'medium')

// Task has fewer states than a bug, so metadata.bugStatus says which one it is. It only
// counts while it agrees with Task.status, which something else may have changed since.
function bugStatus(task: { status: string; metadata: Prisma.JsonValue }): string {
  const kept = (task.metadata as { bugStatus?: unknown } | null)?.bugStatus
  if (typeof kept === 'string' && taskStatus(kept) === task.status) return kept
  return task.status === 'done' ? 'resolved' : ['in_progress', 'pending_validation'].includes(task.status) ? 'in_progress' : 'open'
}

function toBug({ task, taskId: _taskId, ...bug }: Row) {
  const t = task! // every query here asks for bugs that have a task
  return {
    ...bug,
    title: t.title, description: t.description, status: bugStatus(t),
    assignedUserId: t.assignedUserId, assignedUser: t.assignedUser, updatedAt: t.updatedAt,
  }
}

export type Bug = ReturnType<typeof toBug>

/** Fields that live on the Task; every other field of a write belongs to the Bug row. */
interface TaskFields { title?: string; description?: string | null; status?: string; assignedUserId?: string | null }
export type NewBug = TaskFields & Omit<Prisma.BugCreateInput, keyof TaskFields | 'task' | 'assignedUser'> & { title: string }
export type BugPatch = TaskFields & Omit<Prisma.BugUpdateInput, keyof TaskFields | 'task' | 'assignedUser'>

export async function listBugs({ where, ...args }: Pick<Prisma.BugFindManyArgs, 'where' | 'orderBy' | 'take' | 'omit'> = {}): Promise<Bug[]> {
  const rows = await prisma.bug.findMany({
    orderBy: { task: { updatedAt: 'desc' } },
    ...args,
    where: { ...where, taskId: { not: null } },
    include: INCLUDE,
  })
  return (rows as Row[]).map(toBug)
}

export async function getBug(id: string): Promise<Bug | null> {
  const row = await prisma.bug.findUnique({ where: { id }, include: INCLUDE })
  return row?.task ? toBug(row) : null
}

export async function createBug({ title, description, status = 'open', assignedUserId, ...bug }: NewBug): Promise<Bug> {
  const severity = bug.severity ?? 'medium'
  // A nested create is one transaction.
  const row = await prisma.bug.create({
    data: {
      ...bug,
      task: {
        create: {
          kind: 'bug', title, description, assignedUserId,
          status: taskStatus(status), metadata: { bugStatus: status },
          priority: taskPriority(severity),
        },
      },
    },
    include: INCLUDE,
  })
  return toBug(row)
}

export async function updateBug(id: string, { title, description, status, assignedUserId, ...bug }: BugPatch): Promise<Bug> {
  const row = await prisma.$transaction(async tx => {
    const old = await tx.bug.findUniqueOrThrow({ where: { id }, select: { task: { select: { metadata: true } } } })
    const state = status === undefined ? {} : {
      status: taskStatus(status),
      metadata: { ...(old.task?.metadata as Prisma.JsonObject | null), bugStatus: status },
      // A finished run leaves its claim behind, which would let recovery requeue the bug.
      claimedBy: null, claimedAt: null, heartbeatAt: null,
    }
    // updatedAt is set by hand so that a change to the Bug row alone counts too.
    const task = { title, description, assignedUserId, ...state, updatedAt: new Date() }
    return tx.bug.update({ where: { id }, data: { ...bug, task: { update: task } }, include: INCLUDE })
  })
  return toBug(row)
}

export async function deleteBug(id: string): Promise<void> {
  await prisma.$transaction(async tx => {
    const { taskId } = await tx.bug.delete({ where: { id } })
    if (taskId) await tx.task.delete({ where: { id: taskId } })
  })
}

/**
 * Creates and links a task for every Bug without one, mapped as in the migration. Code from
 * before the move writes such rows while a deploy is still running it, or after a rollback.
 */
export async function linkOrphanBugs(): Promise<void> {
  for (const bug of await prisma.bug.findMany({ where: { taskId: null } })) {
    const { id, title, description, status, severity, assignedUserId, createdAt, updatedAt } = bug
    await prisma.bug.update({
      where: { id },
      data: {
        updatedAt,
        task: {
          create: {
            id: `bug_${id}`, kind: 'bug', title, description, assignedUserId, createdAt, updatedAt,
            status: taskStatus(status), priority: taskPriority(severity), metadata: { bugStatus: status },
          },
        },
      },
    })
  }
}

/** For the crud route factory behind GET and POST /api/bugs. */
export const bugStore = {
  findMany: ({ take, where, orderBy }: Pick<Prisma.BugFindManyArgs, 'take' | 'where' | 'orderBy'>) =>
    listBugs({ take, where, ...(orderBy ? { orderBy } : {}) }),
  create: ({ data }: { data: NewBug }) => createBug(data),
}

/** False while a fix request for the bug is still open: the dispatcher has it, so no agent may. */
export function canGiveToAgent(bug: { fixRequestRef: string | null; fixState: string | null }): boolean {
  return !bug.fixRequestRef || [...ENDED, 'merged'].includes(bug.fixState ?? '')
}
