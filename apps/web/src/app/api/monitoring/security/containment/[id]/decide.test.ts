/** Containment: what Warden asks for, what approve/reject do with it, and what Warden is told. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

type Row = Record<string, any>
// One request and its action row, with the compare-and-set the routes rely on.
const m = vi.hoisted(() => ({
  request: {} as Record<string, any>,
  row: null as Record<string, any> | null,
  audit: null as Record<string, any> | null,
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
    incident: { findUnique: async () => ({ id: 'inc-1', environmentId: 'env-1', status: 'open' }), updateMany: m.contain, update: async () => ({ status: 'contained' }) },
    actionPolicy: { findUnique: async () => ({ defaultTier: m.tier, targetPatterns: null }) },
    containmentRequest: {
      create: async ({ data }: Row) => (m.request = { id: 'c1', ...data }),
      findUnique: async () => ({ ...m.request }),
      findFirst: async ({ where }: Row) => (m.request.status === where.status ? m.request : null),
      update: async ({ data }: Row) => Object.assign(m.request, data),
      updateMany: async ({ where, data }: Row) => {
        if (m.request.status !== where.status) return { count: 0 }
        Object.assign(m.request, data)
        return { count: 1 }
      },
    },
    actionAudit: {
      findUnique: async () => m.row && { ...m.row },
      findFirst: async ({ where }: Row) => (m.row?.status === where.status ? m.row : null),
      // Only the request's own row is kept; reject also writes a separate audit row.
      create: async ({ data }: Row) => (data.id ? (m.row = { ...data, updatedAt: new Date() }) : (m.audit = data)),
      update: async ({ data }: Row) => Object.assign(m.row!, data, { updatedAt: new Date() }),
      upsert: async ({ create, update }: Row) => (m.row = m.row ? { ...m.row, ...update } : create),
      updateMany: async ({ where, data }: Row) => {
        const hit = !!m.row && (!where.status || m.row.status === where.status) && (!where.updatedAt || +m.row.updatedAt === +where.updatedAt)
        if (hit) Object.assign(m.row!, { updatedAt: new Date() }, data)
        return { count: hit ? 1 : 0 }
      },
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
  for (const name of ['NEXT_PUBLIC_APP_URL', 'ORION_CALLBACK_URL', 'ORION_PUBLIC_URL', 'MANAGEMENT_IP']) vi.stubEnv(name, '')
  m.requireAdmin.mockResolvedValue({ id: 'u1', username: 'admin' })
  m.run.mockResolvedValue({ success: true, result: 'blocked' })
  m.tier = 'auto'
  m.request = {}
  m.row = null
})
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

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
    // The gateway needs the environment and a token id made from the row.
    expect(m.run.mock.calls[0][2]).toMatchObject({ duration: '24h', __auditId: expect.stringMatching(/^containment-c1:/) })
    expect(m.run.mock.calls[0][3]).toBe('env-1')
    expect(m.contain).toHaveBeenCalledWith({ where: { id: 'inc-1', status: { not: 'closed' } }, data: { status: 'contained' } })
    expect(m.row).toMatchObject({ status: 'succeeded', proposedBy: 'warden', approvedBy: 'admin', incidentId: 'inc-1' })
    expect(await status()).toBe('done')
  })

  it('a failure leaves the incident alone and can be approved again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await block()
    m.run.mockRejectedValueOnce(new Error('gateway down'))
    expect(await call(approve)).toMatchObject({ success: false, result: 'gateway down', status: 'pending' })
    expect(m.contain).not.toHaveBeenCalled()
    expect(await status()).toBe('failed')
    vi.setSystemTime(Date.now() + 1000)
    expect(await call(approve)).toMatchObject({ success: true, status: 'approved' })
    expect(m.run.mock.calls[1][2].__auditId).not.toBe(m.run.mock.calls[0][2].__auditId)
    expect(m.contain).toHaveBeenCalledTimes(1)
  })

  it('after a failure the admin can record doing it by hand', async () => {
    m.tier = 'escalate'
    await block()
    m.run.mockResolvedValueOnce({ success: false, result: 'CrowdSec not configured' })
    await call(approve, { confirm: { actionType: 'crowdsec_decision_create', target: '10.0.0.9' } })
    expect((await call(approve, { byHand: true, note: 'blocked it' })).code).toBe(200)
    expect(m.run).toHaveBeenCalledTimes(1)
    expect(m.contain).toHaveBeenCalledTimes(1)
    expect(m.row).toMatchObject({ actionType: 'containment_by_hand', payload: { requestedActionType: 'crowdsec_decision_create', duration: '24h' } })
    expect(await status()).toBe('done by hand')
  })

  it('is waiting while it runs', async () => {
    await block()
    let finish = (_: unknown) => {}
    m.run.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const running = call(approve)
    await vi.waitFor(() => expect(m.run).toHaveBeenCalled())
    expect(await status()).toBe('waiting')
    expect(await tool('siem_update_incident_status', { incidentId: 'inc-1', status: 'contained' })).toMatch(/^Error: containment request c1 /)
    finish({ success: true, result: 'blocked' })
    await running
    expect(await status()).toBe('done')
  })

  const cutOff = async (minutes: number) => {
    await block()
    m.request.status = 'approved'
    Object.assign(m.row!, { status: 'attempting', updatedAt: new Date(Date.now() - minutes * 60_000) })
  }

  it('a run that may still be going cannot be decided again', async () => {
    await cutOff(1)
    expect(await status()).toBe('waiting')
    for (const res of [call(approve), call(approve, { byHand: true, note: 'x' }), call(reject)]) expect((await res).code).toBe(409)
    expect(m.run).not.toHaveBeenCalled()
  })

  it.each([
    ['approved', () => call(approve), 'done'],
    ['recorded by hand', () => call(approve, { byHand: true, note: 'checked it' }), 'done by hand'],
    ['rejected', () => call(reject), 'rejected'],
  ])('an interrupted run is reported as failed and can be %s, once', async (_, decideIt, after) => {
    await cutOff(11)
    expect(JSON.parse(await tool('siem_check_containment_status', { requestId: 'c1' }))).toMatchObject({ status: 'failed', result: 'Interrupted, result unknown' })
    expect((await Promise.all([decideIt(), decideIt()])).map(r => r.code).sort()).toEqual([200, 409])
    expect(await status()).toBe(after)
  })

  it('Warden cannot mark the incident contained while the request is open', async () => {
    const mark = () => tool('siem_update_incident_status', { incidentId: 'inc-1', status: 'contained' })
    await block()
    expect(await mark()).toMatch(/^Error: containment request c1 /)
    await call(approve)
    expect(JSON.parse(await mark())).toMatchObject({ status: 'contained' })
  })

  it('checks the address again before running it', async () => {
    await block()
    vi.stubEnv('MANAGEMENT_IP', '10.0.0.9')
    expect(await call(approve)).toMatchObject({ code: 400, error: expect.stringContaining('an address of Orion') })
    expect(m.run).not.toHaveBeenCalled()
    expect(m.request.status).toBe('pending')
  })

  it.each([
    ['MANAGEMENT_IP', '10.0.0.9', 'an address of Orion'],
    ['ORION_PUBLIC_URL', 'https://10.0.0.9', 'an address of Orion'],
    ['ORION_CALLBACK_URL', 'http://10.0.0.9:3000', 'an address of Orion'],
    // A label over 63 characters never resolves, whatever the resolver does.
    ['ORION_CALLBACK_URL', `http://${'a'.repeat(64)}.example.com`, 'could not check'],
  ])('refuses when %s is %s', async (name, value, why) => {
    vi.stubEnv(name, value)
    expect(await block()).toContain(why)
    expect(m.request).toEqual({})
  })

  it('an escalated action needs the second confirmation', async () => {
    m.tier = 'escalate'
    await block()
    expect((await call(approve)).code).toBe(400)
    expect((await call(approve, { confirm: { actionType: 'crowdsec_decision_create', target: '10.0.0.8' } })).code).toBe(400)
    expect(m.run).not.toHaveBeenCalled()
    expect((await call(approve, { confirm: { actionType: 'crowdsec_decision_create', target: '10.0.0.9' } })).code).toBe(200)
  })

  it.each([
    ['crowdsec_decision_create', 'host-1'], ['crowdsec_decision_create', '10.0.0.0/8'],
    ['crowdsec_decision_create', '10.0.0.5'], ['crowdsec_decision_create', '10.0.0.6'], ['investigate', '10.0.0.9'],
    ...['0.0.0.0', '127.0.0.1', '169.254.1.1', '224.0.0.1', '::', '::1', 'fe80::1', 'ff02::1', '::ffff:192.0.2.1', '64:ff9b::192.0.2.1']
      .map(ip => ['crowdsec_decision_create', ip]),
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
    expect(await call(approve, { byHand: true, note: 'x'.repeat(2001) })).toMatchObject({ code: 400, error: 'The note can be at most 2000 characters' })
    expect(m.contain).not.toHaveBeenCalled()
  })

  it('done by hand contains the incident and says a person did it', async () => {
    expect((await call(approve, { byHand: true, note: 'unplugged it' })).code).toBe(200)
    expect(m.contain).toHaveBeenCalledTimes(1)
    expect(m.row).toMatchObject({ actionType: 'containment_by_hand', approvedBy: 'admin', result: 'Done by hand by admin: unplugged it' })
    expect(m.run).not.toHaveBeenCalled()
    expect(await status()).toBe('done by hand')
  })

  it('an old approved request is not reported as done', async () => {
    m.request.status = 'approved'
    expect(await status()).toBe('approved, but Orion ran nothing')
  })

  it('reject only records the decision, once', async () => {
    m.row = { id: 'containment-c1', status: 'failed', result: 'boom' }
    expect((await call(reject)).code).toBe(200)
    expect(m.row).toMatchObject({ status: 'denied' })
    expect(m.audit).toMatchObject({ proposedBy: 'warden', approvedBy: 'admin', result: 'Containment rejected by admin' })
    expect((await call(reject)).code).toBe(409)
    expect(m.contain).not.toHaveBeenCalled()
    expect(JSON.parse(await tool('siem_check_containment_status', { requestId: 'c1' }))).toMatchObject({ status: 'rejected', result: null })
  })

  it.each([approve, reject])('is admin only, including the MFA rule', async (route) => {
    m.requireAdmin.mockRejectedValue(new Error('MFA verification required'))
    expect((await call(route)).code).toBe(401)
    expect(m.request.status).toBe('pending')
  })
})
