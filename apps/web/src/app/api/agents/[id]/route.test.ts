/** Saving an agent must not drop the settings the caller didn't send. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { createBody, DEFAULT_MODEL, editPatch, emptyForm, formFromAgent } from '@/components/tasks/team/agent-form'
import type { Agent } from '@/types/tasks'

const STORED = {
  llm: 'claude:old', allowedTools: ['read_note'], planBeforeExecute: true,
  tools: true, persistent: true, watchPrompt: 'watch', watchIntervalMin: 5,
}
const h = vi.hoisted(() => ({ update: vi.fn(async (_a: { data: Record<string, unknown> }) => ({ id: 'a1' })) }))

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'u1', role: 'user' }),
  requireAdmin: vi.fn(),
  assertCanModify: vi.fn(),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    agent: {
      findUnique: async () => ({ createdBy: 'u1', metadata: { systemPrompt: 'p', contextConfig: STORED } }),
      update: h.update,
    },
  },
}))

import { PUT } from './route'

const put = (body: unknown) =>
  PUT(
    new NextRequest('http://example.com/api/agents/a1', { method: 'PUT', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'a1' }) },
  )
const saved = () => (h.update.mock.calls[0][0].data.metadata as { contextConfig: unknown }).contextConfig
const form = formFromAgent({ name: 'A', type: 'claude', role: 'ops', metadata: { contextConfig: STORED } } as unknown as Agent)

beforeEach(() => h.update.mockClear())

describe('PUT /api/agents/[id] contextConfig', () => {
  it('keeps settings that have no form field when the agent form saves', async () => {
    await put(editPatch({ ...form, modelId: 'claude:new' }))
    expect(saved()).toEqual({ ...STORED, llm: 'claude:new' })
  })

  it('removes what the form switched off, and nothing else', async () => {
    await put(editPatch({ ...form, tools: false, persistent: false }))
    expect(saved()).toEqual({ llm: 'claude:old', allowedTools: ['read_note'], planBeforeExecute: true })
  })

  it('clears the role and model settings of a "human" agent, and keeps other metadata', async () => {
    const res = await put({ type: 'human', role: null, description: 'Does things', metadata: null })
    expect(res.status).toBe(200)
    expect(h.update.mock.calls[0][0].data).toEqual({ type: 'human', role: null, description: 'Does things', metadata: { systemPrompt: 'p' } })
  })

  it('clears every setting when contextConfig itself is null', async () => {
    await put({ metadata: { contextConfig: null } })
    expect(saved()).toBeNull()
  })

  it.each([['a string'], [[]]])('rejects a contextConfig that is not an object: %j', async (contextConfig) => {
    expect((await put({ metadata: { contextConfig } })).status).toBe(400)
    expect(h.update).not.toHaveBeenCalled()
  })
})

describe('POST /api/agents contextConfig from the create form', () => {
  it('sends no null for settings that are off, since create stores the body as is', () => {
    const body = JSON.parse(JSON.stringify(createBody({ ...emptyForm, name: 'A' })))
    expect(body.metadata.contextConfig).toEqual({ llm: DEFAULT_MODEL })
  })
})
