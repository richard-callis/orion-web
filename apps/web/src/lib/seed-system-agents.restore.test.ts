/** The seed gives a stored Warden its lost allowedTools back, once. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => {
  const state = { warden: {} as { id: string; novaId: string; mcpToken: string; metadata: Record<string, unknown> } }
  const update = vi.fn(async (a: { data: { metadata: Record<string, unknown> } }) => { state.warden.metadata = a.data.metadata })
  const audit = vi.fn()
  const create = vi.fn(async (a: { data: Record<string, unknown> }) => ({ id: 'new', ...a.data }))
  const model = { upsert: async () => ({ id: 'x' }), findFirst: async () => null, findUnique: async () => null, findMany: async () => [] }
  const prisma: Record<string, unknown> = new Proxy({
    agent: { ...model, update, create, findUnique: async (a: { where: { name?: string } }) => a.where.name === 'Warden' ? structuredClone(state.warden) : { id: 'o', novaId: 'x', mcpToken: 't' } },
    auditLog: { findFirst: async () => null, create: audit },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? model })
  return { state, update, create, audit, prisma }
})
vi.mock('./db', () => ({ prisma: h.prisma }))
vi.mock('./encryption', () => ({ encrypt: (v: string) => v }))

import { ensureSystemAgents, SYSTEM_AGENT_DEFS } from './seed-system-agents'

const list = SYSTEM_AGENT_DEFS.find(d => d.nova.name === 'warden')!.agent.contextConfig.allowedTools
const stored = (contextConfig: Record<string, unknown>) => {
  h.state.warden = { id: 'w', novaId: 'x', mcpToken: 't', metadata: { systemPrompt: 'edited', contextConfig } }
}

beforeEach(() => { h.update.mockClear(); h.audit.mockClear() })

describe("Warden's allowed tools list", () => {
  it('is marked as settled on a newly created Warden', async () => {
    h.state.warden = null as never
    await ensureSystemAgents()
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls[0][0].data.metadata).toMatchObject({ contextConfig: { allowedTools: list }, allowedToolsSeeded: true })
  })

  it('is restored when missing, touching nothing else, with an audit entry', async () => {
    stored({ llm: 'ext:m' })
    await ensureSystemAgents()
    expect(h.state.warden.metadata).toEqual({ systemPrompt: 'edited', contextConfig: { llm: 'ext:m', allowedTools: list }, allowedToolsSeeded: true })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit.mock.calls[0][0].data).toMatchObject({ userId: 'system', action: 'agent_update', target: 'agent:w' })
  })

  it('stays removed when an admin removes it afterwards', async () => {
    stored({})
    await ensureSystemAgents()
    delete (h.state.warden.metadata.contextConfig as Record<string, unknown>).allowedTools
    h.update.mockClear()
    await ensureSystemAgents()
    expect(h.update).not.toHaveBeenCalled()
  })

  it.each([[[]], [['orion_send_message']]])('leaves an existing list %j alone, and remembers', async own => {
    stored({ allowedTools: own })
    await ensureSystemAgents()
    expect(h.state.warden.metadata).toMatchObject({ contextConfig: { allowedTools: own }, allowedToolsSeeded: true })
    expect(h.audit).not.toHaveBeenCalled()
  })
})
