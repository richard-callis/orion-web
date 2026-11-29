import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, role: 'admin' as string | null, audit: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.role === 'mfa') throw new Error('MFA verification required'); if (h.role !== 'admin') throw new Error('Unauthorized'); return { id: 'admin-1', role: 'admin' } }) }))
vi.mock('@/lib/audit', () => ({ logAudit: (a: unknown) => h.audit(a), getClientIp: () => '203.0.113.5', getUserAgent: () => 'test' }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/embedding-models', () => ({ isRefusedDefault: async () => false, EMBEDDING_MODEL_ERROR: 'x' }))

import { GET, PATCH } from './route'
import { PATCH as genericPatch } from '../settings/route'

const req = (body: unknown) => new NextRequest('http://x/api', { method: 'PATCH', body: JSON.stringify(body) })
beforeEach(() => { h.db = fakeDb(); h.role = 'admin'; h.audit = vi.fn(async () => {}) })

describe('/api/admin/registry-settings', () => {
  it('lists settings with value, default and edited flag; PATCH changes and resets them', async () => {
    expect((await (await GET()).json()).settings.find((s: any) => s.key === 'dco.f.pvc.warnPct')).toMatchObject({ value: 85, edited: false })
    expect((await PATCH(req({ key: 'dco.f.pvc.warnPct', value: 70 }))).status).toBe(200)
    expect((await (await GET()).json()).settings.find((s: any) => s.key === 'dco.f.pvc.warnPct')).toMatchObject({ value: 70, edited: true })
    expect((await PATCH(req({ key: 'dco.f.pvc.warnPct', reset: true }))).status).toBe(200)
    expect(h.audit).toHaveBeenCalledTimes(2)
  })
  it.each([{ key: 'dco.f.pvc.warnPct', value: 500 }, { key: 'unknown', value: 1 }, { key: 'dco.f.pvc.warnPct' }, {}])('rejects %j with 400', async body => {
    expect((await PATCH(req(body))).status).toBe(400)
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('is admin-only', async () => {
    h.role = null
    expect((await GET()).status).toBe(401)
    expect((await PATCH(req({ key: 'dco.f.pvc.warnPct', value: 70 }))).status).toBe(401)
    expect(h.db.t.securityConfig).toHaveLength(0)
  })
  it('answers 403 and writes nothing when MFA is not verified', async () => {
    h.role = 'mfa'
    expect((await GET()).status).toBe(403)
    expect((await PATCH(req({ key: 'dco.f.pvc.warnPct', value: 70 }))).status).toBe(403)
    expect(h.db.t.securityConfig).toHaveLength(0)
    expect(h.audit).not.toHaveBeenCalled()
  })
})

describe('generic /api/admin/settings', () => {
  it.each(['discord.enabled', 'alerting.severityBands', 'dco.f.pvc.warnPct', 'socQuietHours'])('refuses registry key %s', async key => {
    const res = await genericPatch(req({ key, value: 'x' }))
    expect(res.status).toBe(400)
    expect(h.db.t.systemSetting).toHaveLength(0)
  })
  it('still writes other keys', async () => {
    expect((await genericPatch(req({ key: 'site.name', value: 'x' }))).status).toBe(200)
    expect(h.db.t.systemSetting).toHaveLength(1)
  })
})
