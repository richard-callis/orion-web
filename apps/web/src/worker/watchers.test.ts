import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  agents: vi.fn(), update: vi.fn(), resolve: vi.fn(), run: vi.fn(), feed: vi.fn(),
  lock: vi.fn(), check: vi.fn(), record: vi.fn(), release: vi.fn(),
}))
vi.mock('@/lib/token-budget', () => ({
  acquireBudgetLock: m.lock, releaseBudgetLock: vi.fn(), checkAgentBudget: m.check,
  reserveBudgetTokens: vi.fn(async () => 100), releaseBudgetReservation: m.release, recordTokenUsage: m.record,
}))
vi.mock('@/lib/db', () => {
  const none = { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null), update: vi.fn(async () => ({})), create: vi.fn(async () => ({})) }
  return { prisma: { systemSetting: none, task: none, taskEvent: none, note: none, agent: { ...none, update: m.update, findMany: (a: { where?: unknown }) => (a.where ? m.agents(a.where) : Promise.resolve([])) } } }
})
vi.mock('@/lib/agent-runner', () => ({ createRunner: () => ({ run: m.run }) }))
vi.mock('@/lib/embeddings', () => ({ retrieveKnowledgeContext: vi.fn(async () => '') }))
vi.mock('@/lib/management-tools', () => ({ MANAGEMENT_TOOL_DEFS: [], executeManagedTool: vi.fn() }))
vi.mock('@/lib/seed-system-epic', () => ({ getSystemRooms: vi.fn(async () => ({})) }))
vi.mock('@/lib/system-prompts', () => ({ getPrompt: vi.fn(async () => '{{toolList}}') }))
vi.mock('@/lib/agent-gateway', () => ({ resolveAgentGateway: vi.fn(async () => null) }))
vi.mock('@/lib/agents-md', () => ({ getAgentsMd: vi.fn(async () => null) }))
vi.mock('./log', () => ({ log: vi.fn(), err: vi.fn() }))
vi.mock('./db-helpers', () => ({ postToFeed: m.feed }))
vi.mock('./model', () => ({ resolveModelId: m.resolve }))
vi.mock('./tool-scope', () => ({ managementToolLines: () => [] }))

import { notArchivedAgentWhere } from '@/lib/agent-filters'
import { runWatchers } from './watchers'
import { runningWatchers } from './state'

const watcher = (id: string, llm: string) => ({
  id, name: id,
  metadata: { contextConfig: { persistent: true, watchPrompt: 'look', llm, watchIntervalMin: 60 } },
})

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.run.mockImplementation(async function* () { yield { type: 'text', content: 'all fine' } })
  m.lock.mockResolvedValue('token')
  m.release.mockResolvedValue(undefined)
  m.update.mockResolvedValue({})
  m.check.mockResolvedValue({ allowed: true })
  runningWatchers.clear()
})
afterEach(() => vi.useRealTimers())

describe('runWatchers', () => {
  it('a watcher whose setup fails is reported and released, and the next one still runs', async () => {
    m.agents.mockResolvedValue([watcher('broken', 'ext:nomic'), watcher('good', 'ext:chat')])
    m.resolve.mockImplementation(async (llm: string) => { if (llm === 'ext:nomic') throw new Error("is an embedding model and can't chat"); return llm })
    await runWatchers()
    expect(m.feed.mock.calls.map(c => c[0])).toEqual(['broken', 'good'])
    expect(m.feed.mock.calls[0][1]).toContain("can't chat")
    expect(m.run).toHaveBeenCalledTimes(1)
    expect([...runningWatchers]).toEqual([])
  })

  it('leaves archived agents out, with the same filter as the task poller', async () => {
    m.agents.mockResolvedValue([])
    await runWatchers()
    expect(m.agents).toHaveBeenCalledWith({ type: { not: 'human' }, ...notArchivedAgentWhere() })
  })

  it('over budget: no run, and one feed entry per budget period rather than per cycle', async () => {
    vi.useFakeTimers({ now: new Date('2030-01-01T10:00:00Z') })
    const agent = watcher('poor', 'ext:chat')
    agent.metadata.contextConfig.watchIntervalMin = 0
    m.agents.mockResolvedValue([agent])
    m.update.mockImplementation(async ({ data }) => { agent.metadata = data.metadata })
    m.check.mockResolvedValue({ allowed: false, period: 'day', reason: 'Daily token budget exceeded' })
    await runWatchers()
    await runWatchers()
    expect(m.run).not.toHaveBeenCalled()
    expect(m.feed).toHaveBeenCalledTimes(1)
    expect(m.feed.mock.calls[0][1]).toContain('Daily token budget exceeded')
    vi.setSystemTime(new Date('2030-01-02T10:00:00Z'))
    await runWatchers()
    expect(m.feed).toHaveBeenCalledTimes(2)
    expect([...runningWatchers]).toEqual([])
  })

  it('a busy budget check skips the run without claiming the budget is used up', async () => {
    m.agents.mockResolvedValue([watcher('busy', 'ext:chat')])
    m.lock.mockResolvedValue(null)
    await runWatchers()
    expect(m.run).not.toHaveBeenCalled()
    expect(m.feed).not.toHaveBeenCalled()
  })

  it.each([
    ['success', { type: 'text', content: 'ok' }],
    ['failure', { type: 'error', error: 'model went away' }],
  ])('records the reported usage and the model on %s', async (_, last) => {
    m.agents.mockResolvedValue([watcher('w', 'ext:chat')])
    m.resolve.mockImplementation(async (llm: string) => llm)
    m.run.mockImplementation(async function* () {
      yield { type: 'usage', inputTokens: 10, outputTokens: 3 }
      yield { type: 'usage', inputTokens: 5, outputTokens: 1 }
      yield last
    })
    await runWatchers()
    expect(m.record.mock.calls).toEqual([['w', null, 15, 4, 'ext:chat']])
    expect(m.release).toHaveBeenCalledWith('w', 100)
  })
})
