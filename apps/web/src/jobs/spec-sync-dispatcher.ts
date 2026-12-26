/**
 * The dispatcher half of spec-sync (SK-W6, design §3.7): copies state, PR, gate and usage of the
 * dispatcher's requests onto the stages and slices whose dispatcherRef they carry. What the dispatcher
 * says is untrusted and validated here. Fields it may add later (kind, spec_ref, stage) are not needed.
 *
 * Usage is counted once: a transaction under an advisory lock reads the baselines, records the growth and
 * moves them, so overlapping syncs take turns. A task counts on one row, and its baseline only rises.
 */
import { isDeepStrictEqual } from 'node:util'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { listRequests, type DispatcherRequest, type DispatcherUsage } from '@/lib/dispatcher-requests'
import { agentResolver, ENDED, usageDelta } from '@/lib/dispatcher-usage'

/** The states sliceState maps, besides ENDED. */
const MAPPED = ['merged', 'paused', 'running', 'requested', 'queued']
const MAX_INT = 2_147_483_647
const USAGE = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'cost_usd', 'attempts'] as const

const match = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : '')
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, MAX_INT) : 0)
const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Per field the higher of both: a lower figure (an older read) must not be counted again later. */
const highWater = (a: unknown, b: unknown) => Object.fromEntries(USAGE.map(k => {
  const v = Math.max(count(object(a)[k]), count(object(b)[k]))
  return [k, k === 'cost_usd' ? v : Math.floor(v)]
})) as unknown as DispatcherUsage

function clean(r: DispatcherRequest) {
  const gate = match(r.gate?.state, /^[a-z_-]{1,32}$/)
  return {
    repo: typeof r.repo === 'string' ? r.repo : '', ref: r.ref, task: match(r.task_id, /^(?!__)[\w.:-]{1,128}$/), usage: r.usage,
    created: typeof r.created === 'string' ? Date.parse(r.created) || 0 : 0,
    state: gate || match(r.state, /^[a-z_-]{1,32}$/),
    gated: gate !== '',
    round: gate && Number.isInteger(r.gate!.round) ? Math.floor(count(r.gate!.round)) : 0,
    prUrl: match(r.pr_url, /^https?:\/\/[!-~]{1,500}$/),
    branch: match(r.branch, /^[\w./-]{1,200}$/),
  }
}
type Request = ReturnType<typeof clean>

/** A finished slice never regresses; a blocked one (stuck, or over its cap) stays with the owner until merged. */
function sliceState(current: string, r: Request): string | null {
  if (current === 'merged' || current === 'skipped') return null
  if (r.state === 'merged') return 'merged'
  if (current === 'blocked' || r.state === 'paused') return null
  if (ENDED.includes(r.state)) return 'blocked'
  if (r.gated) return 'in_review' // the state is the gate's from here on, not the build's
  if (r.state === 'running') return 'running'
  if (r.state === 'requested' || r.state === 'queued') return 'requested'
  return r.prUrl ? 'in_review' : null
}

async function copy(tx: Prisma.TransactionClient, requests: Request[]) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('orion:spec-usage'))`
  const args = { where: { dispatcherRef: { not: null } }, include: { spec: { select: { repo: true } } }, orderBy: { createdAt: 'asc' } } as const
  const rows = [
    ...(await tx.specStage.findMany(args)).map(row => ({ row, stage: row, slice: null })),
    ...(await tx.specSlice.findMany(args)).map(row => ({ row, stage: null, slice: row })),
  ]
  const refOf = (row: (typeof rows)[number]['row']) => `${row.spec.repo}\0${row.dispatcherRef}`

  // What is already counted per task, over all rows; then what the dispatcher says now, and on which row.
  const seen: Record<string, unknown> = {}
  for (const { row } of rows) for (const [task, u] of Object.entries(object(row.usage))) seen[task] = highWater(seen[task], u)
  const current = new Map<string, { id: string; usage: DispatcherUsage }>()
  for (const r of requests) {
    const holders = rows.filter(x => refOf(x.row) === `${r.repo}\0${r.ref}`).map(x => x.row)
    const owner = holders.find(x => Object.hasOwn(object(x.usage), r.task)) ?? holders.find(x => x.taskId === r.task) ?? holders[0]
    if (!owner || !r.usage) continue
    current.set(r.task, { id: owner.id, usage: highWater(current.get(r.task)?.usage ?? seen[r.task], r.usage) })
  }

  const { input, output } = usageDelta(seen, [...current].map(([task_id, c]) => ({ task_id, usage: c.usage })))
  const agentId = input || output ? await agentResolver('spec-sync', tx)() : null
  if (agentId) {
    await tx.agentTokenUsage.create({ data: { agentId, taskId: null, inputTokens: Math.min(input, MAX_INT), outputTokens: Math.min(output, MAX_INT), modelId: 'dispatcher' } })
  }
  const recorded = !!agentId || (!input && !output) // else the baseline stays put and is caught up later

  for (const { row, stage, slice } of rows) {
    const mine = requests.filter(r => `${r.repo}\0${r.ref}` === refOf(row))
    if (!mine.length) continue
    const newest = mine.reduce((a, b) => (b.created >= a.created ? b : a))
    const usage = [...current].filter(([, c]) => recorded && c.id === row.id).map(([task, c]) => [task, c.usage])
    const same = row.taskId === newest.task // a new task does not inherit the old one's PR, branch or gate state
    const data = {
      taskId: newest.task, prUrl: newest.prUrl || (same ? row.prUrl : null), gateState: newest.state || (same ? row.gateState : null), gateRound: newest.round,
      ...(slice && { branch: newest.branch || (same ? slice.branch : null) }),
      ...(usage.length && { usage: { ...object(row.usage), ...Object.fromEntries(usage) } as Prisma.InputJsonObject }),
    }
    if (data.gateState !== row.gateState) {
      const what = `[spec-sync] ${slice ? 'slice' : 'stage'} ${row.id}: request ${newest.task}`
      if (ENDED.includes(newest.state)) console.info(`${what} ended ${newest.state}; not re-requested`)
      else if (!newest.gated && !newest.prUrl && !MAPPED.includes(newest.state)) console.warn(`${what} has unmapped state ${newest.state}`)
    }
    // Only sync writes these columns. State is also the owner's, so it is written on the state just read.
    const dirty = Object.entries(data).some(([k, v]) => !isDeepStrictEqual((row as Record<string, unknown>)[k], v))
    if (slice) {
      if (dirty) await tx.specSlice.update({ where: { id: row.id }, data })
      const state = sliceState(slice.state, newest)
      if (state && state !== slice.state) await tx.specSlice.updateMany({ where: { id: row.id, state: slice.state }, data: { state } })
    } else {
      if (dirty) await tx.specStage.update({ where: { id: row.id }, data })
      // A stage's other states come from the files (spec-sync) and the owner (SK-W7).
      if (stage.state === 'requested' && stage.pendingAction === 'none' && (newest.gated || newest.state === 'running') && ![...ENDED, 'merged'].includes(newest.state)) {
        await tx.specStage.updateMany({ where: { id: row.id, state: 'requested', pendingAction: 'none' }, data: { state: 'running' } })
      }
    }
  }
}

/** Copies nothing when the dispatcher cannot be read: that is logged here and is not a failure of spec-sync. */
export async function copyDispatcherState(): Promise<void> {
  const sent = { where: { dispatcherRef: { not: null } }, select: { id: true } }
  if (!(await prisma.specStage.findFirst(sent)) && !(await prisma.specSlice.findFirst(sent))) return
  const listed = await listRequests()
  if (!listed.ok) {
    console.warn(`[spec-sync] dispatcher not read: ${listed.reason}${listed.status ? ` (HTTP ${listed.status})` : ''}`)
    return
  }
  const requests = listed.overview.requests.map(clean).filter(r => r.task)
  await prisma.$transaction(tx => copy(tx, requests), { timeout: 30_000 })
}
