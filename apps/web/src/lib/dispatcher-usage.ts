/**
 * Token accounting of dispatcher requests, shared by jobs/self-improvement.ts and jobs/spec-sync.ts:
 * the growth of each task's usage over a stored baseline ({ [task_id]: usage }) goes to
 * AgentTokenUsage under the Alpha agent (modelId "dispatcher"). The caller stores the baseline.
 */
import { prisma } from '@/lib/db'
import type { DispatcherRequest, DispatcherUsage } from '@/lib/dispatcher-requests'

const TOKEN_AGENT = 'Alpha'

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
export function agentResolver(job: string): AgentId {
  let found: Promise<string | null> | undefined
  return () => (found ??= prisma.agent.findUnique({ where: { name: TOKEN_AGENT }, select: { id: true } }).then(agent => {
    if (!agent) console.warn(`[${job}] agent ${TOKEN_AGENT} not found; dispatcher token usage is not recorded yet`)
    return agent?.id ?? null
  }))
}
