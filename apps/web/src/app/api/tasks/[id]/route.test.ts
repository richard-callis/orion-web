/** PUT /api/tasks/[id] — assigning and clearing the agent and the user. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({
  task: { findUnique: vi.fn(), update: vi.fn() },
  agent: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: async () => null, assertCanModify: async () => {} }))

import { PUT } from './route'

const put = (body: object) => PUT(
  new NextRequest('http://x/api/tasks/t1', { method: 'PUT', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: 't1' }) },
)
const written = () => db.task.update.mock.calls[0][0].data

beforeEach(() => {
  vi.resetAllMocks()
  db.task.findUnique.mockResolvedValue({ id: 't1', createdBy: null, featureId: null })
  db.task.update.mockResolvedValue({ id: 't1' })
})

describe('PUT /api/tasks/[id]', () => {
  it('writes assignedAgentId to the assignedAgent column', async () => {
    db.agent.findUnique.mockResolvedValue({ id: 'a1' })
    expect((await put({ assignedAgentId: 'a1' })).status).toBe(200)
    expect(written()).toEqual({ assignedAgent: 'a1' })
  })

  it('refuses an unknown agent with 400', async () => {
    db.agent.findUnique.mockResolvedValue(null)
    expect((await put({ assignedAgentId: 'nope' })).status).toBe(400)
    expect(db.task.update).not.toHaveBeenCalled()
  })

  it('clears the agent and the user with null', async () => {
    expect((await put({ assignedAgentId: null, assignedUserId: null })).status).toBe(200)
    expect(written()).toEqual({ assignedAgent: null, assignedUserId: null })
  })
})
