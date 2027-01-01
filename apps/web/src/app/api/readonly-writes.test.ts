/**
 * Read-only users may not write; other users and service tokens still can.
 * Runs the real lib/auth, with only the session and the database faked.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const h = vi.hoisted(() => ({ role: null as string | null, calls: [] as string[] }))

vi.mock('next-auth', () => ({
  getServerSession: async () => (h.role ? { user: { id: 'u1', username: 'u1', role: h.role } } : null),
}))
// Every model method is recorded and returns an empty result.
vi.mock('@/lib/db', () => ({
  prisma: new Proxy({}, {
    get: (_t, model: string) => new Proxy({}, {
      get: (_m, op: string) => async () => {
        h.calls.push(`${model}.${op}`)
        return op === 'findMany' ? [] : op.startsWith('find') ? null : { id: 'x' }
      },
    }),
  }),
}))
vi.mock('@/jobs/security-scan-vulns', () => ({ runDailyScan: vi.fn(), summarizeScan: vi.fn() }))
vi.mock('@/lib/seed-system-epic', () => ({ addActiveAdminsToRoom: vi.fn() }))
vi.mock('@/lib/bugs', () => ({ updateBug: async () => ({}), deleteBug: async () => {} }))

import * as bug from './bugs/[id]/route'
import * as suites from './eval-suites/route'
import * as suite from './eval-suites/[id]/route'
import * as cases from './eval-suites/[id]/cases/route'
import * as evalCase from './eval-suites/[id]/cases/[caseId]/route'
import * as run from './eval-suites/[id]/run/route'
import * as score from './eval-runs/[id]/score/route'
import * as features from './features/route'
import * as scans from './vulnerabilities/scans/route'

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string; caseId: string }> }) => Promise<NextResponse>

const WRITES = Object.entries({
  'PUT bugs/[id]': bug.PUT,
  'DELETE bugs/[id]': bug.DELETE,
  'POST eval-suites': suites.POST,
  'PUT eval-suites/[id]': suite.PUT,
  'DELETE eval-suites/[id]': suite.DELETE,
  'POST cases': cases.POST,
  'PUT cases/[caseId]': evalCase.PUT,
  'DELETE cases/[caseId]': evalCase.DELETE,
  'POST run': run.POST,
  'POST score': score.POST,
  'POST features': features.POST,
}) as unknown as [string, Handler][]

const call = (handler: unknown, headers: Record<string, string> = {}) =>
  (handler as Handler)(
    new NextRequest('http://example.com/api', { method: 'POST', headers, body: '{}' }),
    { params: Promise.resolve({ id: 'i1', caseId: 'c1' }) },
  )

process.env.ORION_GATEWAY_TOKEN = 'test-gateway-token'
afterAll(() => { delete process.env.ORION_GATEWAY_TOKEN })
beforeEach(() => { h.role = null; h.calls = [] })

describe.each(WRITES)('%s', (_name, handler) => {
  it('refuses a readonly user without touching the database', async () => {
    h.role = 'readonly'
    expect((await call(handler)).status).toBe(403)
    expect(h.calls).toEqual([])
  })

  it('still serves a normal user and a service token', async () => {
    h.role = 'user'
    expect([401, 403]).not.toContain((await call(handler)).status)
    h.role = null
    expect([401, 403]).not.toContain((await call(handler, { authorization: 'Bearer test-gateway-token' })).status)
  })
})

describe('vulnerability scans', () => {
  it('starting one needs write access', async () => {
    expect((await call(scans.POST)).status).toBe(401)
    h.role = 'readonly'
    expect((await call(scans.POST)).status).toBe(403)
    h.role = 'user'
    expect((await call(scans.POST)).status).toBe(400) // past the guard, rejected on the empty body
    expect(h.calls).toEqual([])
  })

  it('a readonly user can still read them', async () => {
    h.role = 'readonly'
    expect((await scans.GET()).status).toBe(200)
  })
})
