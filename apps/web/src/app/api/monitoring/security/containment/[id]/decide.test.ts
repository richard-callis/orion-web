/** Containment approve/reject: the routes the approvals page calls. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const m = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  logAudit: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  incidentUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: m.requireAdmin }))
vi.mock('@/lib/audit', () => ({ logAudit: m.logAudit, getClientIp: () => '10.0.0.1', getUserAgent: () => 'test' }))
vi.mock('@/lib/db', () => {
  const tx = {
    containmentRequest: { findUnique: m.findUnique, updateMany: m.updateMany },
    incident: { updateMany: m.incidentUpdateMany },
    actionAudit: { create: m.auditCreate },
  }
  return { prisma: { ...tx, $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } }
})

import { POST as approve } from './approve/route'
import { POST as reject } from './reject/route'

const call = (route: typeof approve) =>
  route(new NextRequest('http://x/api', { method: 'POST' }), { params: Promise.resolve({ id: 'c1' }) })

beforeEach(() => {
  vi.resetAllMocks()
  m.requireAdmin.mockResolvedValue({ id: 'u1' })
  m.logAudit.mockResolvedValue(undefined)
  m.findUnique.mockResolvedValue({ id: 'c1', incidentId: 'inc-1', action: 'isolate_host', requestedBy: 'warden' })
  m.updateMany.mockResolvedValue({ count: 1 })
})

describe.each([
  { name: 'approve', route: approve, status: 'approved', audit: 'succeeded', contains: 1 },
  { name: 'reject', route: reject, status: 'rejected', audit: 'denied', contains: 0 },
])('containment $name', ({ name, route, status, audit, contains }) => {
  it('transitions a pending request and writes both audit entries', async () => {
    expect((await call(route)).status).toBe(200)
    expect(m.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'c1', status: 'pending' }, data: { status } })
    expect(m.auditCreate.mock.calls[0][0].data).toMatchObject({ status: audit, approvedBy: 'u1' })
    expect(m.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: `containment_${name}` }))
    expect(m.incidentUpdateMany).toHaveBeenCalledTimes(contains)
  })

  it('does nothing more when already decided (double click)', async () => {
    m.updateMany.mockResolvedValue({ count: 0 })
    expect((await call(route)).status).toBe(409)
    expect(m.auditCreate).not.toHaveBeenCalled()
    expect(m.incidentUpdateMany).not.toHaveBeenCalled()
  })

  it('is admin only, including the MFA rule', async () => {
    m.requireAdmin.mockRejectedValue(new Error('MFA verification required'))
    expect((await call(route)).status).toBe(401)
    expect(m.updateMany).not.toHaveBeenCalled()
  })
})

it('approving never reopens a closed incident', async () => {
  await call(approve)
  expect(m.incidentUpdateMany).toHaveBeenCalledWith({
    where: { id: 'inc-1', status: { not: 'closed' } },
    data: { status: 'contained' },
  })
})
