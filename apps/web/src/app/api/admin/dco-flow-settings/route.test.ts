import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, admin: true, audit: null as any, denial: 'Unauthorized' }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (!h.admin) throw new Error(h.denial); return { id: 'admin-1' } }) }))
vi.mock('@/lib/audit', () => ({ logAudit: (a: unknown) => h.audit(a), getClientIp: () => '203.0.113.5', getUserAgent: () => 'test' }))

import { GET, PATCH } from './route'
import { getFlowSettings, seedFlowSettings } from '@/lib/security/dco-flows'

const patch = (body: unknown) => PATCH(new NextRequest('http://x/api/admin/dco-flow-settings', { method: 'PATCH', body: JSON.stringify(body) }))

beforeEach(() => { h.db = fakeDb(); h.admin = true; h.denial = 'Unauthorized'; h.audit = vi.fn(async () => {}) })

describe('/api/admin/dco-flow-settings', () => {
  it('seeds defaults without overwriting an admin edit', async () => {
    await seedFlowSettings()
    expect(h.db.t.systemSetting.map((r: any) => r.value).sort((a: number, b: number) => a - b)).toEqual([24, 30, 50, 365])
    await patch({ topN: 10 })
    await seedFlowSettings()
    expect((await getFlowSettings()).topN).toBe(10)
  })
  it('GET returns settings and limits; PATCH changes them at runtime and writes an audit entry with before and after', async () => {
    const got = await (await GET()).json()
    expect(got.settings).toEqual({ topN: 50, retention5mDays: 30, retention1hDays: 365, batchDedupHours: 24 })
    expect(got.limits.topN).toMatchObject({ default: 50 })
    const res = await patch({ topN: 20, retention5mDays: 14 })
    expect(res.status).toBe(200)
    expect(await getFlowSettings()).toMatchObject({ topN: 20, retention5mDays: 14 })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', action: 'settings_update', target: 'settings:dco-flows', detail: { before: expect.objectContaining({ topN: 50 }), after: expect.objectContaining({ topN: 20 }) } }))
  })
  it.each([{ topN: 0 }, { topN: 1.5 }, { topN: '5' }, { retention5mDays: 99999 }, { nope: 1 }, {}, [] as unknown as object])('rejects %j with 400 and changes nothing', async body => {
    expect((await patch(body)).status).toBe(400)
    expect(h.db.t.systemSetting).toHaveLength(0)
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('is admin-only', async () => {
    h.admin = false
    expect((await GET()).status).toBe(401)
    expect((await patch({ topN: 5 })).status).toBe(401)
    expect(h.db.t.systemSetting).toHaveLength(0)
  })
  it('answers 403 while MFA is pending', async () => {
    h.admin = false; h.denial = 'MFA verification required'
    expect((await GET()).status).toBe(403)
    expect((await patch({ topN: 5 })).status).toBe(403)
  })
  it('refuses 1-hour retention shorter than 5-minute retention, counting the stored values', async () => {
    expect((await patch({ retention1hDays: 10 })).status).toBe(400) // 5m default is 30
    expect((await patch({ retention5mDays: 400 })).status).toBe(400) // 1h default is 365
    expect((await patch({ retention5mDays: 400, retention1hDays: 500 })).status).toBe(200)
    expect(h.audit).toHaveBeenCalledTimes(1)
  })
  it('writes all settings in one transaction', async () => {
    await patch({ topN: 20, retention5mDays: 14 })
    expect(h.db.txOptions).toHaveLength(1)
  })
})
