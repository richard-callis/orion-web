/** The dashboard's approvals badge and tab count everything /security/approvals lists. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => {
  const empty = async () => [] as unknown[]
  return {
    actionCount: vi.fn(async (_a: unknown) => 1),
    actionFindMany: vi.fn(async (_a: unknown) => [
      { id: 'a1', actionType: 'firewall_block', target: '10.0.0.0/16', createdAt: new Date('2027-01-01') },
    ]),
    containmentCount: vi.fn(async (_a: unknown) => 1),
    containmentFindMany: vi.fn(async (_a: unknown) => [
      { id: 'c1', action: 'isolate_host', incidentId: 'inc-1', createdAt: new Date('2027-01-02') },
    ]),
    empty,
  }
})

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/db', () => ({
  prisma: {
    securityEvent: { count: async () => 0, findMany: m.empty, groupBy: m.empty },
    incident: { count: async () => 0, findMany: m.empty },
    investigation: { findMany: m.empty },
    actionAudit: { count: m.actionCount, findMany: m.actionFindMany },
    containmentRequest: { count: m.containmentCount, findMany: m.containmentFindMany },
  },
}))

import { GET } from './route'

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.unstubAllEnvs() })

describe('GET /api/monitoring/security/overview — pending approvals', () => {
  it('includes escalate actions and containment requests from every environment', async () => {
    vi.stubEnv('ENVIRONMENT_ID', 'env-web')
    const body = await (await GET()).json()
    const where = { status: 'pending', tier: { in: ['approve', 'escalate'] } }
    expect(m.actionCount).toHaveBeenCalledWith({ where })
    expect(m.actionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where }))
    expect(m.containmentCount.mock.calls[0]?.[0]).toMatchObject({ where: { OR: expect.arrayContaining([{ status: 'pending' }]) } })
    expect(body.pendingApprovals).toBe(2)
    expect(body.pendingApprovalsList).toMatchObject([
      { id: 'c1', actionType: 'isolate_host', target: 'inc-1' },
      { id: 'a1', actionType: 'firewall_block', target: '10.0.0.0/16' },
    ])
  })

  it('counts and lists a request whose run was interrupted', async () => {
    m.actionFindMany.mockResolvedValueOnce([{ id: 'containment-c3' } as never])
    await GET()
    const where = { OR: [{ status: 'pending' }, { status: 'approved', id: { in: ['c3'] } }] }
    expect(m.containmentCount).toHaveBeenCalledWith({ where })
    expect(m.containmentFindMany).toHaveBeenCalledWith(expect.objectContaining({ where }))
  })
})
