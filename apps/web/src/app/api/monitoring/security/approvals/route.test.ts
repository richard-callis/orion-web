/**
 * Tests for the approvals API routes — locks in the status='pending'
 * semantics from PR #410 / #413 (B3).
 *
 * The previous bug queried `status='denied'` for pending approvals, which is
 * a terminal state. After PR #410's B3 fix, action-service writes 'pending'
 * for tier='approve' awaiting-operator rows; the GET route must read the
 * same state and the POST route must accept it (rejecting any other status).
 *
 * Regression guard: if you see this test failing with "status='denied'"
 * appearing in the where clause or in the status check, the bug has
 * regressed — do NOT relax these expectations.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ── Prisma double ────────────────────────────────────────────────────────────
const actionAudit_findMany = vi.fn(async (_args: unknown) => [] as unknown[])
const actionAudit_findUnique = vi.fn(async (_args: unknown) => null as unknown)
const actionAudit_update = vi.fn(async (args: { data: Record<string, unknown> }) => ({
  id: 'audit-1',
  ...args.data,
}))
// Atomic compare-and-set used by the POST route: only transitions a 'pending' row.
const actionAudit_updateMany = vi.fn(async (_args: unknown) => ({ count: 0 }))
const containmentRequest_findMany = vi.fn(async (_args: unknown) => [] as unknown[])
const agent_findMany = vi.fn(async (_args: unknown) => [] as unknown[])
const gatewayExecutorMock = vi.fn(async (..._a: unknown[]) => ({ success: true, result: 'ok' }))

vi.mock('@/lib/db', () => ({
  prisma: {
    agent: { findMany: (...a: unknown[]) => agent_findMany(a[0]) },
    containmentRequest: {
      findMany: (...a: unknown[]) => containmentRequest_findMany(a[0]),
    },
    actionAudit: {
      findMany: (...a: unknown[]) => actionAudit_findMany(a[0]),
      findUnique: (...a: unknown[]) => actionAudit_findUnique(a[0]),
      update: (...a: unknown[]) => actionAudit_update(a[0] as { data: Record<string, unknown> }),
      updateMany: (...a: unknown[]) => actionAudit_updateMany(a[0]),
    },
  },
}))

vi.mock('@/lib/security/action-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/security/action-service')>(),
  gatewayExecutor: (...a: unknown[]) => gatewayExecutorMock(...a),
}))

// requireAdmin must succeed for the POST tests.
const requireAdminMock = vi.fn(async () => ({ id: 'u1', username: 'admin' }))
vi.mock('@/lib/auth', () => ({
  requireAdmin: (...a: unknown[]) => requireAdminMock(...a),
}))

import { NextRequest } from 'next/server'
import { GET as listApprovals } from './route'
import { POST as decideApproval } from './[id]/route'

function buildReq(url: string, init?: { body?: unknown }): NextRequest {
  return new NextRequest(url, {
    method: init ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  })
}

beforeEach(() => {
  actionAudit_findMany.mockReset().mockResolvedValue([])
  containmentRequest_findMany.mockReset().mockResolvedValue([])
  agent_findMany.mockReset().mockResolvedValue([])
  actionAudit_findUnique.mockReset().mockResolvedValue(null)
  actionAudit_update.mockReset().mockResolvedValue({})
  // Simulate the DB: the CAS only matches while the row is still 'pending'.
  actionAudit_updateMany.mockReset().mockImplementation(async () => {
    const row = (await actionAudit_findUnique.mock.results.at(-1)?.value) as { status?: string } | null
    return { count: row?.status === 'pending' ? 1 : 0 }
  })
  gatewayExecutorMock.mockReset().mockResolvedValue({ success: true, result: 'ok' })
  requireAdminMock.mockReset().mockResolvedValue({ id: 'u1', username: 'admin' })
})

describe('GET /api/monitoring/security/approvals — pending-status query (B3)', () => {
  it("queries status='pending', NOT 'denied'", async () => {
    actionAudit_findMany.mockResolvedValue([
      {
        id: 'audit-1',
        actionType: 'crowdsec_decision_create',
        target: '1.2.3.4',
        tier: 'approve',
        proposedBy: 'warden',
        incidentId: null,
        payload: {},
        createdAt: new Date('2026-01-01'),
        incident: null,
      },
    ])

    const res = await listApprovals(buildReq('http://x/api/monitoring/security/approvals'))
    expect(res.status).toBe(200)

    // The Prisma call must filter by status='pending' (regression guard for B3).
    const where = (actionAudit_findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> })?.where
    expect(where.status).toBe('pending')
    expect(where.status).not.toBe('denied')
    expect(where.tier).toEqual({ in: ['approve', 'escalate'] })
  })

  it('returns pending rows in the response payload', async () => {
    actionAudit_findMany.mockResolvedValue([
      {
        id: 'audit-1',
        actionType: 'crowdsec_decision_create',
        target: '1.2.3.4',
        tier: 'approve',
        proposedBy: 'warden',
        incidentId: 'inc-1',
        payload: { duration: '1h' },
        createdAt: new Date('2026-01-01'),
        incident: { severity: 80, rootCauseSummary: 'brute force', attackerKey: '1.2.3.4' },
      },
    ])

    const res = await listApprovals(buildReq('http://x/api/monitoring/security/approvals'))
    const body = (await res.json()) as { pending: unknown[]; count: number }
    expect(body.count).toBe(1)
    expect((body.pending[0] as { id: string }).id).toBe('audit-1')
  })
})

describe('POST /api/monitoring/security/approvals/[id] — accepts pending only (B3)', () => {
  it('approves a pending row (transitions out of pending)', async () => {
    actionAudit_findUnique.mockResolvedValue({
      id: 'audit-1',
      actionType: 'crowdsec_decision_create',
      target: '1.2.3.4',
      tier: 'approve',
      status: 'pending', // ← post-B3 starting state
      incidentId: null,
      payload: {},
      environmentId: 'env-1',
    })
    actionAudit_update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
      id: 'audit-1',
      ...args.data,
      incident: null,
    }))

    const res = await decideApproval(
      buildReq('http://x/api/monitoring/security/approvals/audit-1', {
        body: { action: 'approve' },
      }),
      { params: { id: 'audit-1' } },
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { success: boolean; status: string }
    expect(body.success).toBe(true)
    expect(body.status).toBe('succeeded')

    // The CAS only transitions a row that is still 'pending', recording the approver.
    const cas = actionAudit_updateMany.mock.calls[0]?.[0] as { where: Record<string, unknown>; data: Record<string, unknown> }
    expect(cas.where).toEqual({ id: 'audit-1', status: 'pending' })
    expect(cas.data.status).toBe('attempting')
    expect(cas.data.approvedBy).toBe('admin')

    // The gateway call carries the audit id so a decision token gets minted.
    const execPayload = gatewayExecutorMock.mock.calls[0]?.[2] as Record<string, unknown>
    expect(execPayload.__auditId).toBe('audit-1')
    const finalUpdate = actionAudit_update.mock.calls.at(-1)?.[0] as { data: Record<string, unknown> }
    expect(finalUpdate.data.status).toBe('succeeded')
  })

  it("rejects rows that are NOT in 'pending' (denies the regression path)", async () => {
    actionAudit_findUnique.mockResolvedValue({
      id: 'audit-1',
      actionType: 'crowdsec_decision_create',
      target: '1.2.3.4',
      tier: 'approve',
      status: 'denied', // a terminal state — must not be accepted as pending
      incidentId: null,
      payload: {},
      environmentId: 'env-1',
    })

    const res = await decideApproval(
      buildReq('http://x/api/monitoring/security/approvals/audit-1', {
        body: { action: 'approve' },
      }),
      { params: { id: 'audit-1' } },
    )
    expect(res.status).toBe(409)
    // No execution and no further writes when the row is not pending.
    expect(gatewayExecutorMock).not.toHaveBeenCalled()
    expect(actionAudit_update).not.toHaveBeenCalled()
  })

  it('denies a pending row (transitions pending → denied)', async () => {
    actionAudit_findUnique.mockResolvedValue({
      id: 'audit-1',
      actionType: 'crowdsec_decision_create',
      target: '1.2.3.4',
      tier: 'approve',
      status: 'pending',
      incidentId: null,
      payload: {},
      environmentId: 'env-1',
    })
    actionAudit_update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
      id: 'audit-1',
      ...args.data,
      incident: null,
    }))

    const res = await decideApproval(
      buildReq('http://x/api/monitoring/security/approvals/audit-1', {
        body: { action: 'deny', note: 'false positive' },
      }),
      { params: { id: 'audit-1' } },
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { success: boolean; status: string }
    expect(body.status).toBe('denied')
    const cas = actionAudit_updateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> }
    expect(cas.data.status).toBe('denied')
    expect(gatewayExecutorMock).not.toHaveBeenCalled()
  })

  it('returns 401 when not admin', async () => {
    requireAdminMock.mockRejectedValue(new Error('forbidden'))
    const res = await decideApproval(
      buildReq('http://x/api/monitoring/security/approvals/audit-1', {
        body: { action: 'approve' },
      }),
      { params: { id: 'audit-1' } },
    )
    expect(res.status).toBe(401)
    expect(actionAudit_findUnique).not.toHaveBeenCalled()
  })
})

describe('GET approvals — everything that waits for a person', () => {
  const where = (m: typeof actionAudit_findMany) => (m.mock.calls[0]?.[0] as { where: Record<string, unknown> }).where

  afterEach(() => { vi.unstubAllEnvs() })

  it.each(['', 'env-web'])('lists all environments without ?env (ENVIRONMENT_ID=%j)', async (own) => {
    vi.stubEnv('ENVIRONMENT_ID', own)
    actionAudit_findMany.mockResolvedValue([{ id: 'a1', tier: 'escalate', environment: { name: 'lab' }, incident: null }])
    const body = await (await listApprovals(buildReq('http://x/api'))).json()
    expect(where(actionAudit_findMany)).not.toHaveProperty('environmentId')
    expect(where(containmentRequest_findMany)).not.toHaveProperty('incident')
    expect(body.pending[0]).toMatchObject({ tier: 'escalate', environment: 'lab' })
  })

  it('filters both lists by an explicit ?env', async () => {
    actionAudit_findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'containment-c3' }])
    await listApprovals(buildReq('http://x/api?env=env-1'))
    expect(where(actionAudit_findMany).environmentId).toBe('env-1')
    // The filter narrows interrupted requests too.
    expect(where(containmentRequest_findMany)).toEqual({
      OR: [{ status: 'pending' }, { status: 'approved', id: { in: ['c3'] } }],
      incident: { environmentId: 'env-1' },
    })
  })

  it('lists pending containment requests with their environment', async () => {
    containmentRequest_findMany.mockResolvedValue([
      { id: 'c1', action: 'isolate_host', requestedBy: 'agent-1', incident: { rootCauseSummary: 'brute force', hostKey: 'host-1', attackerKey: '10.0.0.9', severity: 80, status: 'open', environment: { name: 'lab' } } },
      { id: 'c2', action: 'isolate_host', requestedBy: 'warden', incident: { environment: null } },
    ])
    agent_findMany.mockResolvedValue([{ id: 'agent-1', name: 'Warden' }])
    const blockRow = { id: 'containment-c2', actionType: 'crowdsec_decision_create', target: '10.0.0.9', tier: 'escalate', status: 'failed', result: 'boom', payload: {}, environmentId: 'e1' }
    // pending actions, interrupted runs, then the requests' own rows
    actionAudit_findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([blockRow])
    const body = await (await listApprovals(buildReq('http://x/api'))).json()
    expect(where(containmentRequest_findMany).OR).toContainEqual({ status: 'pending' })
    expect(body.containment[0]).toEqual({
      id: 'c1', action: 'isolate_host', requestedBy: 'Warden', summary: 'brute force', environment: 'lab',
      hostKey: 'host-1', attackerKey: '10.0.0.9', severity: 80, incidentStatus: 'open', run: null, failure: null,
    })
    expect(body.containment[1]).toMatchObject({ requestedBy: 'warden', failure: 'boom', run: { target: '10.0.0.9', tier: 'escalate' } })
  })

  it('also lists a request whose run was interrupted', async () => {
    const row = { id: 'containment-c3', actionType: 'crowdsec_decision_create', target: '10.0.0.9', tier: 'approve', status: 'attempting', result: 'RAW GATEWAY OUTPUT', payload: {}, environmentId: 'e1', updatedAt: new Date(0) }
    actionAudit_findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
    containmentRequest_findMany.mockResolvedValue([{ id: 'c3', requestedBy: 'warden', incident: { environment: null } }])
    const body = await (await listApprovals(buildReq('http://x/api'))).json()
    expect(actionAudit_findMany.mock.calls[1]?.[0]).toMatchObject({ where: { status: 'attempting', updatedAt: { lt: expect.any(Date) } } })
    expect(where(containmentRequest_findMany).OR).toContainEqual({ status: 'approved', id: { in: ['c3'] } })
    expect(body.containment[0]).toMatchObject({ failure: 'Interrupted, result unknown', run: { target: '10.0.0.9' } })
    expect(JSON.stringify(body)).not.toContain('RAW GATEWAY OUTPUT')
  })

  it.each([[100, false], [101, true]])('returns at most 100 of each and says when %i rows are cut', async (n, truncated) => {
    actionAudit_findMany.mockResolvedValue(Array.from({ length: n }, (_, i) => ({ id: `a${i}`, incident: null })))
    const body = await (await listApprovals(buildReq('http://x/api'))).json()
    expect(actionAudit_findMany.mock.calls[0]?.[0]).toMatchObject({ take: 101 })
    expect(containmentRequest_findMany.mock.calls[0]?.[0]).toMatchObject({ take: 101 })
    expect(body).toMatchObject({ count: 100, truncated })
  })

  it('marks which rows Orion can run', async () => {
    actionAudit_findMany.mockResolvedValueOnce([
      { actionType: 'firewall_block', environmentId: 'env-1' },
      { actionType: 'firewall_block', environmentId: null },
      { actionType: 'suppression_add', environmentId: 'env-1' },
    ].map(r => ({ ...r, incident: null })))
    const body = await (await listApprovals(buildReq('http://x/api'))).json()
    expect(body.pending.map((p: { runnable: boolean }) => p.runnable)).toEqual([true, false, false])
  })

  it('is admin only', async () => {
    requireAdminMock.mockRejectedValue(new Error('MFA verification required'))
    expect((await listApprovals(buildReq('http://x/api'))).status).toBe(401)
    expect(containmentRequest_findMany).not.toHaveBeenCalled()
  })
})

describe('POST approvals/[id] — escalate tier', () => {
  const row = {
    id: 'audit-1', actionType: 'firewall_block', target: '10.0.0.0/16', tier: 'escalate',
    status: 'pending', incidentId: null, payload: {}, environmentId: 'env-1',
  }
  const confirm = { actionType: row.actionType, target: row.target }
  const decide = (body: unknown) => decideApproval(buildReq('http://x/api', { body }), { params: Promise.resolve({ id: row.id }) })

  beforeEach(() => { actionAudit_findUnique.mockResolvedValue(row) })

  it.each([undefined, { ...confirm, target: '10.0.0.0/8' }, { ...confirm, actionType: 'investigate' }])(
    'does not run or transition without a matching confirmation (%j)', async (bad) => {
      expect((await decide({ action: 'approve', confirm: bad })).status).toBe(400)
      expect(actionAudit_updateMany).not.toHaveBeenCalled()
      expect(gatewayExecutorMock).not.toHaveBeenCalled()
    })

  it('runs once with the confirmation, recording the approver', async () => {
    expect((await decide({ action: 'approve', confirm })).status).toBe(200)
    expect((actionAudit_updateMany.mock.calls[0]?.[0] as { data: unknown }).data).toMatchObject({ approvedBy: 'admin' })
    expect(gatewayExecutorMock).toHaveBeenCalledTimes(1)
  })

  it('does not run when another request already decided it (double click)', async () => {
    actionAudit_updateMany.mockResolvedValue({ count: 0 })
    expect((await decide({ action: 'approve', confirm })).status).toBe(409)
    expect(gatewayExecutorMock).not.toHaveBeenCalled()
  })

  it.each([{ environmentId: null }, { actionType: 'infra_wipe' }])(
    'keeps a row Orion cannot run pending, and lets it be denied (%j)', async (over) => {
      const blocked = { ...row, ...over }
      actionAudit_findUnique.mockResolvedValue(blocked)
      const res = await decide({ action: 'approve', confirm: { actionType: blocked.actionType, target: row.target } })
      expect(res.status).toBe(409)
      expect(actionAudit_updateMany).not.toHaveBeenCalled()
      expect(gatewayExecutorMock).not.toHaveBeenCalled()
      expect((await (await decide({ action: 'deny' })).json()).status).toBe('denied')
    })

  it('can be denied without the second confirmation', async () => {
    expect((await (await decide({ action: 'deny' })).json()).status).toBe('denied')
    expect(gatewayExecutorMock).not.toHaveBeenCalled()
  })
})
