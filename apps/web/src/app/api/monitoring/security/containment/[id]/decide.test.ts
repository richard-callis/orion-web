/** Containment: what Warden asks for, what approve/reject do with it, and what Warden is told. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

type Row = Record<string, any>
// One request and its action row, with the compare-and-set the routes rely on.
const m = vi.hoisted(() => ({
  request: {} as Record<string, any>,
  row: null as Record<string, any> | null,
  tier: 'auto',
  requireAdmin: vi.fn(),
  contain: vi.fn(),
  run: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: m.requireAdmin }))
vi.mock('@/lib/audit', () => ({ logAudit: async () => {}, getClientIp: () => '10.0.0.1', getUserAgent: () => 'test' }))
vi.mock('@/lib/tool-registry', () => ({ registerTool: vi.fn() }))
vi.mock('@/lib/db', () => {
  const db = {
    agent: { findFirst: async () => ({ id: 'w' }) },
    environment: { findUnique: async () => ({ gatewayUrl: 'http://10.0.0.6:3001' }) },
    incident: { findUnique: async () => ({ id: 'inc-1', environmentId: 'env-1' }), updateMany: m.contain },
    actionPolicy: { findUnique: async () => ({ defaultTier: m.tier, targetPatterns: null }) },
    containmentRequest: {
      create: async ({ data }: Row) => (m.request = { id: 'c1', ...data }),
      findUnique: async () => ({ ...m.request }),
      update: async ({ data }: Row) => Object.assign(m.request, data),
      updateMany: async ({ where, data }: Row) => {
        if (m.request.status !== where.status) return { count: 0 }
        Object.assign(m.request, data)
        return { count: 1 }
      },
    },
    actionAudit: {
      findUnique: async () => m.row && { ...m.row },
      create: async ({ data }: Row) => (m.row = data),
      update: async ({ data }: Row) => Object.assign(m.row!, data),
      upsert: async ({ create, update }: Row) => (m.row = m.row ? { ...m.row, ...update } : create),
    },
  }
  return { prisma: { ...db, $transaction: (fn: (t: typeof db) => unknown) => fn(db) } }
})
vi.mock('@/lib/security/action-service', async (original) => ({
  ...await original<typeof import('@/lib/security/action-service')>(),
  gatewayExecutor: m.run,
}))

import { POST as approve } from './approve/route'
import { POST as reject } from './reject/route'
import { wardenManagementTools } from '@/lib/siem/warden-management-tools'

const tool = (name: string, args: Row) => wardenManagementTools.find(t => t.name === name)!.handler(args, { agentId: 'w' } as any)
const ask = (actionType?: string, target?: string) => tool('siem_request_containment', {
  incidentId: 'inc-1', action: 'contain it', justification: 'brute force',
  ...(actionType ? { proposedAction: { actionType, target } } : {}),
})
const status = async () => JSON.parse(await tool('siem_check_containment_status', { requestId: 'c1' })).status
const call = async (route: typeof approve, body?: Row) => {
  const res = await route(new NextRequest('http://x/api', { method: 'POST', body: body && JSON.stringify(body) }), { params: Promise.resolve({ id: 'c1' }) })
  return { code: res.status, ...await res.json() }
}
const block = () => ask('crowdsec_decision_create', '10.0.0.9')

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('NEXTAUTH_URL', 'http://10.0.0.5')
  m.requireAdmin.mockResolvedValue({ id: 'u1', username: 'admin' })
  m.run.mockResolvedValue({ success: true, result: 'blocked' })
  m.tier = 'auto'
  m.request = {}
  m.row = null
})
afterEach(() => { vi.unstubAllEnvs() })

describe('containment with a runnable action', () => {
  it('asking runs nothing; approving runs it once, then contains the incident', async () => {
    await block()
    expect(m.run).not.toHaveBeenCalled()
    expect(await status()).toBe('waiting')
    expect((await call(approve, { byHand: true, note: 'x' })).code).toBe(409)
    // Two admins at once: one runs it, the other is told it is taken.
    const codes = (await Promise.all([call(approve), call(approve)])).map(r => r.code)
    expect(codes.sort()).toEqual([200, 409])
    expect(m.run).toHaveBeenCalledTimes(1)
    expect(m.run.mock.calls[0][2]).toMatchObject({ duration: '24h' })
    expect(m.contain).toHaveBeenCalledWith({ where: { id: 'inc-1', status: { not: 'closed' } }, data: { status: 'contained' } })
    expect(m.row).toMatchObject({ status: 'succeeded', approvedBy: 'u1', incidentId: 'inc-1' })
    expect(await status()).toBe('done')
  })

  it('a failure leaves the incident alone and can be approved again', async () => {
    await block()
    m.run.mockRejectedValueOnce(new Error('gateway down'))
    expect(await call(approve)).toMatchObject({ success: false, result: 'gateway down', status: 'pending' })
    expect(m.contain).not.toHaveBeenCalled()
    expect(await status()).toBe('failed')
    expect(await call(approve)).toMatchObject({ success: true, status: 'approved' })
    expect(m.contain).toHaveBeenCalledTimes(1)
  })

  it('an escalated action needs the second confirmation', async () => {
    m.tier = 'escalate'
    await block()
    expect((await call(approve)).code).toBe(400)
    expect(m.run).not.toHaveBeenCalled()
    expect((await call(approve, { confirm: { actionType: 'crowdsec_decision_create', target: '10.0.0.9' } })).code).toBe(200)
  })

  it.each([
    ['crowdsec_decision_create', 'host-1'], ['crowdsec_decision_create', '10.0.0.0/8'],
    ['crowdsec_decision_create', '10.0.0.5'], ['crowdsec_decision_create', '10.0.0.6'], ['investigate', '10.0.0.9'],
  ])('refuses %s on %s', async (actionType, target) => {
    expect(await ask(actionType, target)).toMatch(/^Error: /)
    expect(m.request).toEqual({})
  })
})

describe('containment without a runnable action (also every old request)', () => {
  beforeEach(() => { m.request = { id: 'c1', incidentId: 'inc-1', action: 'isolate_host', requestedBy: 'w', status: 'pending' } })

  it('cannot be approved as if it ran, and by hand needs a note', async () => {
    expect((await call(approve)).code).toBe(409)
    expect((await call(approve, { byHand: true, note: ' ' })).code).toBe(400)
    expect(m.contain).not.toHaveBeenCalled()
  })

  it('done by hand contains the incident and says a person did it', async () => {
    expect((await call(approve, { byHand: true, note: 'unplugged it' })).code).toBe(200)
    expect(m.contain).toHaveBeenCalledTimes(1)
    expect(m.row).toMatchObject({ actionType: 'containment_by_hand', approvedBy: 'u1', result: 'Done by hand by admin: unplugged it' })
    expect(m.run).not.toHaveBeenCalled()
    expect(await status()).toBe('done by hand')
  })

  it('an old approved request is not reported as done', async () => {
    m.request.status = 'approved'
    expect(await status()).toBe('approved, but Orion ran nothing')
  })

  it('reject only records the decision, once', async () => {
    expect((await call(reject)).code).toBe(200)
    expect((await call(reject)).code).toBe(409)
    expect(m.contain).not.toHaveBeenCalled()
    expect(await status()).toBe('rejected')
  })

  it.each([approve, reject])('is admin only, including the MFA rule', async (route) => {
    m.requireAdmin.mockRejectedValue(new Error('MFA verification required'))
    expect((await call(route)).code).toBe(401)
    expect(m.request.status).toBe('pending')
  })
})
