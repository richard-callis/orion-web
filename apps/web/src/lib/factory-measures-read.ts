/** Loads the rows behind the factory measures: nine queries, and no brief, output or finding text. */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { factoryMeasures, type Rows, type Task } from './factory-measures'

const TASK = {
  id: true, repo: true, profile: true, role: true, originTask: true, state: true, gateState: true, gateRound: true,
  prUrl: true, attemptCount: true, completeness: true, createdAt: true, finishedAt: true,
} as const

/** The tasks that ended in [from, to), every other task of their pull requests, and what belongs to those. */
export async function loadFactoryRows(from: Date, to: Date): Promise<Rows> {
  const tasks = new Map<string, Task>()
  const load = async (where: Prisma.FactoryTaskWhereInput) => {
    for (const t of await prisma.factoryTask.findMany({ where, select: TASK })) tasks.set(t.id, t)
  }
  const origins = () => [...tasks.values()].flatMap(t => t.originTask || [])
  await load({ finishedAt: { gte: from, lt: to } })
  await load({ id: { in: origins() } })
  const urls = [...tasks.values()].flatMap(t => t.prUrl || [])
  await load({ OR: [{ prUrl: { in: urls } }, { originTask: { in: [...tasks.keys()] } }] })
  await load({ originTask: { in: [...tasks.keys()] } })

  const where = { taskId: { in: [...tasks.keys()] } }
  const [attempts, rounds, stages, slices, bugs] = await Promise.all([
    prisma.factoryAttempt.findMany({ where, select: { taskId: true, costUsd: true } }),
    prisma.factoryGateRound.findMany({ where, select: { taskId: true, round: true, kind: true, verdict: true } }),
    prisma.specStage.findMany({ where: { taskId: { not: null } }, select: { stage: true, taskId: true, usage: true } }),
    prisma.specSlice.findMany({ where: { taskId: { not: null } }, select: { taskId: true, usage: true } }),
    prisma.bug.findMany({ where: { fixRequestRef: { not: null } }, select: { fixTaskId: true, fixUsage: true } }),
  ])
  return { tasks: [...tasks.values()], attempts, rounds, stages, slices, bugs }
}

/** The measures of the `period` days before `to`; without one, of factory.learning.compareDays days. */
export async function readFactoryMeasures(to = new Date(), period?: number) {
  const days = period ?? await getSetting<number>('factory.learning.compareDays')
  const minTasks = await getSetting<number>('factory.learning.minTasks')
  const from = new Date(to.getTime() - days * 86_400_000)
  return { days, from, to, minTasks, measures: factoryMeasures(await loadFactoryRows(from, to), { from, to, minTasks }) }
}
