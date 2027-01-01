import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({ agents: vi.fn(), resolve: vi.fn(), run: vi.fn(), feed: vi.fn(), gateway: vi.fn(), lines: vi.fn(() => []) }))
vi.mock('@/lib/db', () => {
  const none = { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null), update: vi.fn(async () => ({})), create: vi.fn(async () => ({})) }
  return { prisma: { systemSetting: none, task: none, taskEvent: none, note: none, agent: { ...none, findMany: (a: { where?: unknown }) => (a.where ? m.agents() : Promise.resolve([])) } } }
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

import { runWatchers } from './watchers'
import { runningWatchers } from './state'

const watcher = (id: string, llm: string) => ({ id, name: id, metadata: { contextConfig: { persistent: true, watchPrompt: 'look', llm } } })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.run.mockImplementation(async function* () { yield { type: 'text', content: 'all fine' } })
  runningWatchers.clear()
})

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
})
