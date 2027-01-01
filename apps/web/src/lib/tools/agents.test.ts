import { describe, it, expect, vi, beforeEach } from 'vitest'
import { executeRegisteredTool, type ToolExecutionContext } from '../tool-registry'

vi.mock('@/lib/default-model', () => ({ getDefaultModelId: vi.fn(async () => 'ext:chat') }))

const agent = { findUnique: vi.fn(), update: vi.fn(), create: vi.fn(), count: vi.fn(async () => 0) }
const user = { findUnique: vi.fn() }
const prisma = { agent, user, agentMessage: { create: vi.fn() } }
const call = (tool: string, args: object, who: { agentId?: string; userId?: string }) =>
  executeRegisteredTool(tool, args, { ...who, prisma } as unknown as ToolExecutionContext)

beforeEach(() => vi.clearAllMocks())

describe('orion_update_agent', () => {
  beforeEach(() => {
    agent.findUnique.mockResolvedValue({ id: 'other', name: 'Other', metadata: { systemPrompt: 'old' } })
    user.findUnique.mockImplementation(async ({ where }) => ({ role: where.id, active: true }))
  })
  const rewrite = (who: { agentId?: string; userId?: string }, change: object = { systemPrompt: 'new' }) =>
    call('orion_update_agent', { agent_id: 'other', ...change }, who)

  it.each([
    ['another agent, prompt', { agentId: 'me' }, { systemPrompt: 'new' }],
    ['another agent, llm (contextConfig)', { agentId: 'me' }, { llm: 'ext:x' }],
    ['a caller that names no one', {}, { systemPrompt: 'new' }],
    ['a person who is not an admin', { userId: 'user' }, { systemPrompt: 'new' }],
  ])('refuses %s', async (_, who, change) => {
    expect(await rewrite(who, change)).toContain('Nothing was updated')
    expect(agent.update).not.toHaveBeenCalled()
  })

  it.each([
    ['an admin', { userId: 'admin' }],
    ['the agent itself', { agentId: 'other' }],
  ])('lets %s rewrite the prompt', async (_, who) => {
    expect(await rewrite(who)).toContain('Updated agent')
    expect(agent.update.mock.calls[0][0].data.metadata.systemPrompt).toBe('new')
  })

  it('still lets an agent record a review of another, without touching its prompt', async () => {
    const out = await rewrite({ agentId: 'me' }, { mentorReviewedAt: '2030-01-01', systemPrompt: null, llm: null })
    expect(out).toContain('Updated agent')
    expect(agent.update.mock.calls[0][0].data.metadata).toEqual({ systemPrompt: 'old', mentorReviewedAt: '2030-01-01' })
  })
})

describe('orion_create_agent', () => {
  const create = (allowedTools?: unknown) => call('orion_create_agent', {
    name: 'Helper', role: 'helps', systemPrompt: 'A prompt long enough to be accepted.',
    ...(allowedTools !== undefined && { metadata: { contextConfig: { allowedTools } } }),
  }, { agentId: 'me' })
  const createdTools = () => agent.create.mock.calls[0][0].data.metadata.contextConfig.allowedTools

  beforeEach(() => {
    // The first lookup by name finds nothing; the lookup by id is the caller.
    agent.findUnique.mockImplementation(async ({ where }) =>
      where.id ? { metadata: { contextConfig: { allowedTools: ['a', 'b'] } } } : null)
    agent.create.mockResolvedValue({ id: 'n', name: 'Helper', role: 'helps' })
  })

  it.each([[['a', 'shell_exec']], ['shell_exec']])('refuses a tool list beyond the caller\'s: %j', async (tools) => {
    expect(await create(tools)).toContain('Nothing was created')
    expect(agent.create).not.toHaveBeenCalled()
  })

  it('gives the new agent the caller\'s list when none is asked for', async () => {
    await create()
    expect(createdTools()).toEqual(['a', 'b'])
  })

  it('accepts a narrower list', async () => {
    await create(['a'])
    expect(createdTools()).toEqual(['a'])
  })
})
