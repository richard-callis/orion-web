// Until part 2, the task routes and agent tools refuse to change a bug, and bugs stay out of the normal task lists.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({
  task: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn(), update: vi.fn(), delete: vi.fn() },
  taskEvent: { create: vi.fn() },
  agent: { findUnique: vi.fn(), count: vi.fn() },
  environment: { findFirst: vi.fn() },
  externalModel: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}))
const auth = vi.hoisted(() => ({ caller: null as { id: string; role: string } | null }))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({
  requireServiceAuth: async () => auth.caller,
  assertCanModify: async () => {}, // a bug task has no owner, so the real one lets any user through
  getCurrentUser: async () => ({ id: 'u1' }),
}))
vi.mock('@/lib/k8s', () => ({ coreApi: { listNamespace: async () => ({}) } }))
vi.mock('@/lib/claude-token', () => ({ getClaudeOAuthToken: async () => 'token' }))
vi.mock('@/lib/federation-auth', () => ({ findEnvironmentByFederationToken: async () => ({ id: 'e1' }) }))

import { GET as listTasks } from '@/app/api/tasks/route'
import { PUT, PATCH, DELETE } from '@/app/api/tasks/[id]/route'
import { POST as cancel } from '@/app/api/tasks/[id]/cancel/route'
import { POST as resumePlan } from '@/app/api/tasks/[id]/resume-plan/route'
import { POST as addEvent } from '@/app/api/tasks/[id]/events/route'
import { GET as health } from '@/app/api/health/route'
import { GET as federationStatus } from '@/app/api/federation/status/route'
import { orionAssignTaskTool, orionEscalateTaskTool, orionListTasksTool } from '@/lib/tools/tasks'

const request = (method = 'GET', body?: object, query = '') => new NextRequest(`http://example.com/${query}`, {
  method, headers: { authorization: 'Bearer x' }, ...(body && { body: JSON.stringify(body) }),
})
const params = { params: Promise.resolve({ id: 't1' }) }
const ctx = { prisma: db as never, agentId: 'a1' }

beforeEach(() => {
  vi.resetAllMocks()
  db.task.findUnique.mockResolvedValue({ id: 't1', kind: 'bug', createdBy: null, status: 'pending_validation' })
  db.task.findFirst.mockResolvedValue({ id: 't1' })
  db.task.findMany.mockResolvedValue([])
  db.task.count.mockResolvedValue(0)
  db.externalModel.findMany.mockResolvedValue([])
  db.$queryRaw.mockResolvedValue([])
})

const noWrites = () => {
  for (const write of [db.task.update, db.task.delete, db.taskEvent.create]) expect(write).not.toHaveBeenCalled()
}

describe.each([['a read-only user', { id: 'u1', role: 'readonly' }], ['the gateway token', null]])('a bug task, for %s', (_who, caller) => {
  it.each([
    ['PUT', () => PUT(request('PUT', { title: 'x', assignedAgentId: 'a1' }), params)],
    ['PATCH', () => PATCH(request('PATCH', { plan: 'x' }), params)],
    ['DELETE', () => DELETE(request('DELETE'), params)],
    ['cancel', () => cancel(request('POST'), params)],
    ['resume-plan', () => resumePlan(request('POST'), params)],
    ['events', () => addEvent(request('POST', { content: 'x', status: 'failed' }), params)],
  ])('answers 409 to %s and writes nothing', async (_name, call) => {
    auth.caller = caller
    expect((await call()).status).toBe(409)
    noWrites()
  })
})

describe('agent tools on a bug', () => {
  it.each([
    ['orion_assign_task', orionAssignTaskTool, { task_id: 't1', agent_id: 'a1' }],
    ['orion_escalate_task', orionEscalateTaskTool, { task_id: 't1', user_id: 'u1' }],
  ])('%s refuses it and writes nothing', async (_name, tool, args) => {
    expect(await tool.handler(args, ctx)).toBe('Error: this is a bug, not a task')
    expect(db.task.findFirst.mock.calls[0][0].where).toEqual({ id: 't1', kind: 'bug' })
    noWrites()
  })
})

describe('the lists of normal tasks', () => {
  it('GET /api/tasks lists tasks unless bugs are asked for, and refuses another kind', async () => {
    auth.caller = null
    await listTasks(request())
    await listTasks(request('GET', undefined, '?kind=bug'))
    expect(db.task.findMany.mock.calls.map(c => c[0].where.kind)).toEqual(['task', 'bug'])
    expect((await listTasks(request('GET', undefined, '?kind=other'))).status).toBe(400)
  })

  it('orion_list_tasks, health and federation status leave bugs out', async () => {
    db.task.findFirst.mockResolvedValue(null)
    await orionListTasksTool.handler({}, ctx)
    await health()
    await federationStatus(request())
    const wheres = [db.task.findMany, db.task.count, db.task.findFirst].flatMap(f => f.mock.calls).map(c => c[0].where)
    expect(wheres).toHaveLength(6)
    expect(wheres.every(w => w.kind === 'task')).toBe(true)
  })
})
