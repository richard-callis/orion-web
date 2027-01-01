import { describe, it, expect, vi } from 'vitest'

const m = vi.hoisted(() => ({ agent: vi.fn(), used: vi.fn() }))
vi.mock('./db', () => ({ prisma: { agent: { findUnique: m.agent }, agentTokenUsage: { aggregate: m.used } } }))
vi.mock('ioredis', () => ({ default: class { async ping() { throw new Error('no redis') } } }))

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
})
