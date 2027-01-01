import { describe, it, expect, vi } from 'vitest'

const m = vi.hoisted(() => ({ agent: vi.fn(), used: vi.fn(), inflight: vi.fn(async (): Promise<string | null> => null) }))
vi.mock('./db', () => ({ prisma: { agent: { findUnique: m.agent }, agentTokenUsage: { aggregate: m.used } } }))
vi.mock('ioredis', () => ({ default: class { async ping() {} get = m.inflight } }))

import { checkAgentBudget } from './token-budget'

describe('checkAgentBudget', () => {
  it.each([
    ['day', { tokenBudgetDay: 10, tokenBudgetMonth: null }],
    ['month', { tokenBudgetDay: null, tokenBudgetMonth: 10 }],
  ])('says which budget is used up: %s', async (period, budgets) => {
    m.agent.mockResolvedValue(budgets)
    m.used.mockResolvedValue({ _sum: { inputTokens: 8, outputTokens: 2 } })
    expect(await checkAgentBudget('a')).toMatchObject({ allowed: false, period })
  })

  it.each([
    ['day', { tokenBudgetDay: 50_000, tokenBudgetMonth: null }],
    ['month', { tokenBudgetDay: null, tokenBudgetMonth: 50_000 }],
  ])('denies without a period when runs in progress hold the %s budget', async (_, budgets) => {
    m.agent.mockResolvedValue(budgets)
    m.used.mockResolvedValue({ _sum: { inputTokens: 0, outputTokens: 0 } })
    m.inflight.mockResolvedValueOnce('50000')
    expect(await checkAgentBudget('a')).toEqual({ allowed: false, reason: 'Token budget is reserved by runs in progress' })
  })
})
