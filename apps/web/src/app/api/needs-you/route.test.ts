import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  user: null as null | { id: string; role: string },
  actionAudit: vi.fn(), task: vi.fn(), spec: vi.fn(), mcpTool: vi.fn(), toolApprovalRequest: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ prisma: Object.fromEntries((['actionAudit', 'task', 'spec', 'mcpTool', 'toolApprovalRequest'] as const)
  .map(model => [model, { findMany: (args: unknown) => h[model](args) }])) }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => { if (!h.user) throw new Error('Unauthorized'); return h.user },
  requireAdmin: async () => { if (h.user?.role !== 'admin') throw new Error('Unauthorized'); return h.user },
}))

import { GET } from './route'

const at = (n: number) => new Date(n * 1000)
const task = (id: string, metadata: object, n: number) => ({ id, title: `Task ${id}`, metadata, updatedAt: at(900), events: [{ createdAt: at(n) }] })
const get = async () => { const res = await GET(); return { status: res.status, body: await res.json() } }

beforeEach(() => {
  h.user = { id: 'admin-1', role: 'admin' }
  h.actionAudit.mockReset().mockResolvedValue([{ id: 'a1', actionType: 'firewall_block', proposedBy: 'warden', createdAt: at(50), incident: { severity: 80 } }])
  h.task.mockReset().mockImplementation(async ({ where }) => where.metadata.equals === 'plan_approval'
    ? [task('p1', { planRisk: 'high', planContent: 'PLAN TEXT' }, 20)]
    : [task('l1', { budgetReason: 'Daily token budget exceeded (used 12 / limit 10)' }, 40)])
  h.spec.mockReset().mockResolvedValue([
    { id: 's1', title: 'Spec one', status: 'blocked', source: 'owner', docsPrUrl: null, updatedAt: at(10), stages: [], slices: [] },
    { id: 's2', title: 'Nothing owed', status: 'paused', source: 'owner', docsPrUrl: null, updatedAt: at(1), stages: [], slices: [] },
  ])
  h.mcpTool.mockReset().mockResolvedValue([{ id: 't1', name: 'list_things', proposedAt: at(30), createdAt: at(1), environment: { name: 'lab' } }])
  h.toolApprovalRequest.mockReset().mockResolvedValue([{ id: 'r1', toolName: 'restart', createdAt: at(60) }])
})

describe('GET /api/needs-you', () => {
  it('lists every source, security first and then the oldest', async () => {
    const { status, body } = await get()
    expect(status).toBe(200)
    expect(body).toMatchObject({ total: 6, failed: [] })
    expect(body.items.map((i: any) => [i.kind, i.id, i.title, i.detail, i.href])).toEqual([
      ['security', 'a1', 'Security action: firewall block', 'Proposed by warden. Incident severity 80 of 100.', '/security/approvals'],
      ['factory', 's1', 'Spec one', 'The work is blocked.', '/factory'],
      ['plan', 'p1', 'Task p1', 'A plan with high risk is waiting for approval.', '/tasks?taskId=p1'],
      ['tool', 't1', 'New tool: list_things', 'Proposed for environment lab.', '/admin/environments'],
      ['limit', 'l1', 'Task l1', 'Paused at its budget. Daily token budget exceeded (used 12 / limit 10)', '/tasks?taskId=l1'],
      ['tool_request', 'r1', 'Run once: restart', 'A chat is asking to run this tool one time.', '/admin/approvals'],
    ])
    expect(body.items[2].since).toBe(at(20).toISOString())
  })

  it('reads only what waits, never arguments or payloads', async () => {
    await get()
    expect(h.actionAudit.mock.calls[0][0].where).toEqual({ environmentId: null, status: 'pending', tier: 'approve' })
    expect(h.actionAudit.mock.calls[0][0].select).not.toHaveProperty('payload')
    expect(h.mcpTool.mock.calls[0][0].where).toEqual({ status: 'pending' })
    expect(h.toolApprovalRequest.mock.calls[0][0].where).toEqual({ status: 'pending', userId: { not: 'admin-1' } })
    expect(h.toolApprovalRequest.mock.calls[0][0].select).not.toHaveProperty('toolArgs')
    expect(h.task.mock.calls.map(c => [c[0].where.status, c[0].where.metadata.equals, c[0].where.OR]))
      .toEqual([['pending_validation', 'plan_approval', undefined], ['pending_validation', 'budget_paused', undefined]])
  })

  it('returns at most 50 items, counts all, and keeps stored text short and clean', async () => {
    h.task.mockImplementation(async () => Array.from({ length: 30 }, (_, n) => ({ ...task(`x${n}`, {}, 100 + n), title: `password=hunter2\n${'x'.repeat(500)}` })))
    const { body } = await get()
    expect([body.items.length, body.total]).toEqual([50, 64])
    expect(body.items[0].kind).toBe('security')
    const { title } = body.items.find((i: any) => i.kind === 'plan')
    expect(title).toHaveLength(120)
    expect(title).not.toMatch(/hunter2|\n/)
  })

  it('shows a user only their own paused tasks and no admin source', async () => {
    h.user = { id: 'u1', role: 'user' }
    const { body } = await get()
    expect(body.items.map((i: any) => i.kind)).toEqual(['plan', 'limit'])
    expect(h.task.mock.calls[0][0].where.OR).toEqual([{ createdBy: 'u1' }, { createdBy: null, assignedUserId: 'u1' }])
    for (const source of [h.actionAudit, h.spec, h.mcpTool, h.toolApprovalRequest]) expect(source).not.toHaveBeenCalled()
  })

  it('gives a read-only user nothing and refuses a caller with no session', async () => {
    h.user = { id: 'u2', role: 'readonly' }
    expect((await get()).body).toEqual({ items: [], total: 0, failed: [] })
    h.user = null
    expect((await get()).status).toBe(401)
    expect(h.task).not.toHaveBeenCalled()
  })

  it('keeps the other sources when one fails, and logs the cause', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cause = new Error('db down')
    h.spec.mockRejectedValue(cause)
    const { body } = await get()
    expect(body).toMatchObject({ total: 5, failed: ['factory'] })
    expect(log).toHaveBeenCalledWith('[needs-you] could not read factory:', cause)
    log.mockRestore()
  })
})
