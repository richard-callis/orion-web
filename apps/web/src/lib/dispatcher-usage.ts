/**
 * Token accounting of dispatcher requests, shared by jobs/self-improvement.ts and
 * jobs/spec-sync-dispatcher.ts: computes the growth of each task's usage over a stored baseline
 * ({ [task_id]: usage }). The caller records it in AgentTokenUsage under the Alpha agent (modelId
 * "dispatcher", so it counts towards Alpha's token budget) and stores the new baseline.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import type { DispatcherRequest, DispatcherUsage } from '@/lib/dispatcher-requests'

const TOKEN_AGENT = 'Alpha'

/** A request in one of these states is over and stays with the owner (design §3.7). */
export const ENDED = ['closed', 'stuck', 'superseded']

export type AgentId = () => Promise<string | null>

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const grew = (cur: Partial<DispatcherUsage> | null, prev: unknown, k: keyof DispatcherUsage) =>
  Math.max(0, num(cur?.[k]) - num((prev as Partial<DispatcherUsage> | null)?.[k]))

/** Input = input + cache creation + cache read tokens. */
export function usageDelta(baseline: Record<string, unknown>, requests: readonly Pick<DispatcherRequest, 'task_id' | 'usage'>[]) {
  let input = 0, output = 0
  for (const r of requests) {
    const before = baseline[r.task_id]
    input += grew(r.usage, before, 'input_tokens') + grew(r.usage, before, 'cache_creation_input_tokens') + grew(r.usage, before, 'cache_read_input_tokens')
    output += grew(r.usage, before, 'output_tokens')
  }
  return { input, output }
}

/** Looks the Alpha agent up once per run, only when there is something to record. */
export function agentResolver(job: string, db: Pick<Prisma.TransactionClient, 'agent'> = prisma): AgentId {
  let found: Promise<string | null> | undefined
  return () => (found ??= db.agent.findUnique({ where: { name: TOKEN_AGENT }, select: { id: true } }).then(agent => {
    if (!agent) console.warn(`[${job}] agent ${TOKEN_AGENT} not found; dispatcher token usage is not recorded yet`)
    return agent?.id ?? null
  }))
}
