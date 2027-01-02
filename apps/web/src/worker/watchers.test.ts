import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  agents: vi.fn(), update: vi.fn(), resolve: vi.fn(), run: vi.fn(), feed: vi.fn(),
  lock: vi.fn(), check: vi.fn(), record: vi.fn(), release: vi.fn(), reserve: vi.fn(), fresh: vi.fn(),
  gateway: vi.fn(), lines: vi.fn(() => []),
}))
vi.mock('@/lib/token-budget', () => ({
  acquireBudgetLock: m.lock, releaseBudgetLock: vi.fn(), checkAgentBudget: m.check,
  reserveBudgetTokens: m.reserve, releaseBudgetReservation: m.release, recordTokenUsage: m.record,
  DEFAULT_RESERVATION_TOKENS: 50_000, estimateTokens: (text: string) => Math.ceil(text.length / 4),
}))
vi.mock('@/lib/db', () => {
  const none = { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null), update: vi.fn(async () => ({})), create: vi.fn(async () => ({})) }
  return { prisma: { systemSetting: none, task: none, taskEvent: none, note: none, agent: { ...none, findUnique: m.fresh, update: m.update, findMany: (a: { where?: unknown }) => (a.where ? m.agents(a.where) : Promise.resolve([])) } } }
})
vi.mock('@/lib/agent-runner', () => ({ createRunner: () => ({ run: m.run }) }))
vi.mock('@/lib/embeddings', () => ({ retrieveKnowledgeContext: vi.fn(async () => '') }))
vi.mock('@/lib/management-tools', () => ({ MANAGEMENT_TOOL_DEFS: [], executeManagedTool: vi.fn() }))
vi.mock('@/lib/seed-system-epic', () => ({ getSystemRooms: vi.fn(async () => ({})) }))
vi.mock('@/lib/system-prompts', () => ({ getPrompt: vi.fn(async () => '{{toolList}}') }))
vi.mock('@/lib/agent-gateway', () => ({ resolveAgentGateway: m.gateway }))
vi.mock('@/lib/tool-registry', () => ({ getToolDefinition: (n: string) => n.startsWith('orion_') ? {} : undefined }))
vi.mock('@/lib/agents-md', () => ({ getAgentsMd: vi.fn(async () => null) }))
vi.mock('./log', () => ({ log: vi.fn(), err: vi.fn() }))
vi.mock('./db-helpers', () => ({ postToFeed: m.feed }))
vi.mock('./model', () => ({ resolveModelId: m.resolve }))
vi.mock('./tool-scope', () => ({ managementToolLines: m.lines }))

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
  m.reserve.mockResolvedValue(100)
  // The re-read before a run finds the agent as it was listed.
  m.fresh.mockImplementation(async ({ where }) =>
    (await m.agents.mock.results.at(-1)?.value)?.find((a: { id: string }) => a.id === where.id) ?? null)
  m.feed.mockResolvedValue(true)
  runningWatchers.clear()
})
afterEach(() => vi.useRealTimers())

/** One watcher, due on every poll, whose metadata writes are kept. */
function duePoor() {
  const agent = watcher('poor', 'ext:chat')
  agent.metadata.contextConfig.watchIntervalMin = 0
  m.agents.mockResolvedValue([agent])
  m.fresh.mockImplementation(async () => ({ metadata: agent.metadata }))
  m.update.mockImplementation(async ({ data }) => { agent.metadata = data.metadata })
  return agent
}
const deny = (period: 'day' | 'month') =>
  m.check.mockResolvedValue({ allowed: false, period, reason: 'Token budget exceeded' })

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

  it.each([
    [['orion_list_tasks'], false],
    [['orion_list_tasks', 'kubectl_get'], true],
    [undefined, true],
  ])('preamble for tool list %j mentions gateway tools: %s', async (allowedTools, mentioned) => {
    const agent = watcher('w', 'ext:chat')
    m.agents.mockResolvedValue([{ ...agent, metadata: { contextConfig: { ...agent.metadata.contextConfig, allowedTools } } }])
    m.resolve.mockResolvedValue('ext:chat')
    m.gateway.mockResolvedValue({ url: 'http://gw.example.com', token: 't' })
    m.lines.mockReturnValue([])
    await runWatchers()
    expect(m.lines).toHaveBeenCalledWith(allowedTools ?? null)
    expect(m.run.mock.calls[0][0].systemPrompt.includes('gateway tools available')).toBe(mentioned)
  })

  it('names the tools of the list the agent has now, not that of the cycle start', async () => {
    const agent = watcher('w', 'ext:chat')
    m.agents.mockResolvedValue([agent])
    m.fresh.mockResolvedValue({ metadata: { contextConfig: { ...agent.metadata.contextConfig, allowedTools: ['orion_list_tasks'] } } })
    m.lines.mockReturnValue([])
    await runWatchers()
    expect(m.lines).toHaveBeenCalledWith(['orion_list_tasks'])
  })

  it('leaves archived agents out, with the same filter as the task poller', async () => {
    m.agents.mockResolvedValue([])
    await runWatchers()
    expect(m.agents).toHaveBeenCalledWith({ type: { not: 'human' }, ...notArchivedAgentWhere() })
  })

  it('over budget: no run, and one feed entry per budget period rather than per cycle', async () => {
    vi.useFakeTimers({ now: new Date('2030-01-01T10:00:00Z') })
    const agent = duePoor()
    m.check.mockResolvedValue({ allowed: false, period: 'day', reason: 'Daily token budget exceeded' })
    await runWatchers()
    await runWatchers()
    expect(m.run).not.toHaveBeenCalled()
    expect(m.feed).toHaveBeenCalledTimes(1)
    expect(m.update).toHaveBeenCalledTimes(1)
    expect(m.feed.mock.calls[0][1]).toContain('Daily token budget exceeded')
    expect(m.feed.mock.calls[0][1]).toContain('Runs resume at 00:00 UTC or when an admin raises the budget.')
    expect(agent.metadata).not.toHaveProperty('watcherLastRun')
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
    expect(m.update).not.toHaveBeenCalled()
  })

  it('remembers the day and the month notice separately', async () => {
    vi.useFakeTimers({ now: new Date('2030-01-11T10:00:00Z') })
    const agent = duePoor()
    for (const period of ['month', 'day', 'month'] as const) {
      deny(period)
      await runWatchers()
    }
    expect(m.feed).toHaveBeenCalledTimes(2)
    expect(m.feed.mock.calls[0][1]).toContain('Runs resume on the 1st of next month (UTC) or when an admin raises the budget.')
    expect(agent.metadata).toMatchObject({ watcherBudgetNotice: { day: '2030-01-11', month: '2030-01' } })
  })

  it('tries the notice again when the feed entry could not be written', async () => {
    duePoor()
    deny('day')
    m.feed.mockResolvedValueOnce(false)
    await runWatchers()
    await runWatchers()
    await runWatchers()
    expect(m.feed).toHaveBeenCalledTimes(2)
  })

  type Meta = ReturnType<typeof watcher>['metadata']
  const edited = (meta: Meta, change: object) => ({ metadata: { ...meta, ...change } })
  const configured = (meta: Meta, change: object) => edited(meta, { contextConfig: { ...meta.contextConfig, ...change } })

  it.each([
    ['archived', (meta: Meta) => edited(meta, { archived: true })],
    ['run by a later cycle', (meta: Meta) => edited(meta, { watcherLastRun: Date.now() })],
    ['deleted', () => null],
    ['switched off as persistent', (meta: Meta) => configured(meta, { persistent: false })],
    ['left without a watch prompt', (meta: Meta) => configured(meta, { watchPrompt: ' ' })],
  ])('leaves alone a watcher that was %s after this cycle listed it', async (_, now) => {
    const agent = watcher('w', 'ext:chat')
    m.agents.mockResolvedValue([agent])
    m.fresh.mockResolvedValue(now(agent.metadata))
    await runWatchers()
    expect(m.run).not.toHaveBeenCalled()
    expect(m.update).not.toHaveBeenCalled()
    expect([...runningWatchers]).toEqual([])
  })

  it('runs with the prompts and model the agent has now, not those of the list', async () => {
    const agent = watcher('w', 'ext:old')
    m.agents.mockResolvedValue([agent])
    m.fresh.mockResolvedValue(edited(agent.metadata, {
      systemPrompt: 'new rules',
      contextConfig: { ...agent.metadata.contextConfig, llm: 'ext:new', watchPrompt: 'look again' },
    }))
    m.resolve.mockImplementation(async (llm: string) => llm)
    await runWatchers()
    const ctx = m.run.mock.calls[0][0]
    expect(ctx.modelId).toBe('ext:new')
    expect(ctx.systemPrompt).toContain('new rules')
    expect(ctx.taskDescription).toContain('look again')
  })

  it('runs the agent as listed when the re-read fails', async () => {
    m.agents.mockResolvedValue([watcher('w', 'ext:chat')])
    m.fresh.mockRejectedValue(new Error('connection lost'))
    await runWatchers()
    expect(m.run).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a notice a later cycle posted while this one was held up', async () => {
    vi.useFakeTimers({ now: new Date('2030-01-11T10:00:00Z') })
    const agent = watcher('poor', 'ext:chat')
    m.agents.mockResolvedValue([agent])
    m.fresh.mockResolvedValue({ metadata: { ...agent.metadata, watcherBudgetNotice: { day: '2030-01-11' } } })
    deny('day')
    await runWatchers()
    expect(m.feed).not.toHaveBeenCalled()
  })

  it('estimates the usage of a run that fails without reporting any', async () => {
    m.agents.mockResolvedValue([watcher('w', 'ext:chat')])
    m.run.mockImplementation(async function* () { yield { type: 'error', error: 'timed out' } })
    await runWatchers()
    const [, , input, output] = m.record.mock.calls[0]
    const { systemPrompt, taskDescription } = m.run.mock.calls[0][0]
    expect(input).toBe(Math.ceil((systemPrompt + taskDescription).length / 4))
    expect(input).toBeGreaterThan(0)
    expect(output).toBe(0)
  })

  it('reserves as much as a task run does', async () => {
    m.agents.mockResolvedValue([watcher('w', 'ext:chat')])
    await runWatchers()
    expect(m.reserve).toHaveBeenCalledWith('w', 50_000)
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
