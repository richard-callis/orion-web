import { describe, it, expect, beforeEach, vi } from 'vitest'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, audit: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/audit', () => ({ logAudit: (a: unknown) => h.audit(a), getClientIp: () => undefined, getUserAgent: () => undefined }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({ id: 'admin-1', role: 'admin' }) }))

const admin = { id: 'admin-1', role: 'admin' }
const LOW = 'factory.usage.priorityAtPct'
const HIGH = 'factory.usage.pauseAtPct'
let r: typeof import('./settings-registry')
const read = (key: string) => r.getSetting(key, { cached: false })
const store = (key: string, value: unknown) => h.db.prisma.systemSetting.upsert({ where: { key }, update: { value }, create: { key, value } })
const pair = async () => [await read(LOW), await read(HIGH)]

beforeEach(async () => {
  h.db = fakeDb(); h.audit = vi.fn(async () => {})
  vi.resetModules()
  r = await import('./settings-registry')
})

describe('software factory settings', () => {
  it('registers every key of the design §4.2 table with its default', () => {
    const stages = ['spec', 'plan', 'tasks', 'slice', 'bug'].flatMap(s => [[`stage.${s}.model`, ''], [`stage.${s}.effort`, 'medium']])
    const expected = Object.fromEntries([['enabled', false], ['approval.spec', true], ['approval.plan', true], ['approval.tasks', true],
      ['smallFix.enabled', true], ['smallFix.maxAddedLines', 60], ['smallFix.maxFiles', 3], ['smallFix.sources', ['bug', 'admin']],
      ['slice.maxAddedLines', 300], ['parallel.maxSlices', 2], ['parallel.maxSpecsInProgress', 2], ...stages,
      ['usage.priorityAtPct', 60], ['usage.pauseAtPct', 80], ['usage.perSpecUsd', 20], ['usage.perSliceUsd', 5], ['gate.maxRounds', 5],
      ['builder.selfConvergeRounds', 0], ['intake.minRole', 'admin'], ['intake.maxPerDay', 5], ['sync.minutes', 2]].map(([k, v]) => [`factory.${k}`, v]))
    const defs = r.SETTINGS.filter(d => d.key.startsWith('factory.'))
    expect(Object.fromEntries(defs.map(d => [d.key, d.default]))).toEqual(expected)
    for (const d of defs) expect([d.key, d.group, d.changedBy, r.validSetting(d, d.default), r.isRegistryKey(d.key)]).toEqual([d.key, 'Software factory', 'admin', true, true])
  })
  it('the app registry and the bootstrap script load the same seed files', async () => {
    const { loadSettings } = await import(/* @vite-ignore */ resolve(__dirname, '../../prisma/seed/seed-settings.mjs'))
    expect(loadSettings().map((d: { key: string }) => d.key).sort()).toEqual(r.SETTINGS.map(d => d.key).sort())
  })
  it('seeding adds the keys an upgrade is missing and keeps an edited one', async () => {
    await store('factory.enabled', true)
    const added = await r.seedSettings()
    expect(added).toContain('factory.sync.minutes')
    expect(added).not.toContain('factory.enabled')
    expect(await read('factory.enabled')).toBe(true)
  })
  it.each([['factory.enabled', 'true'], ['factory.smallFix.maxFiles', 11], ['factory.smallFix.sources', ['chat']], ['factory.stage.spec.effort', 'huge'],
    ['factory.intake.minRole', 'user'], ['factory.stage.spec.model', 'a b'], ['factory.stage.bug.model', 'm'.repeat(101)], ['factory.stage.plan.model', null]])('rejects %s = %j on write and ignores it on read', async (key, value) => {
    expect(await r.changeSetting(key, value, admin)).toMatchObject({ ok: false, status: 400 })
    expect(h.db.t.systemSetting).toHaveLength(0)
    await store(key, value)
    expect(await read(key)).toEqual(r.getDef(key)!.default)
  })
  it('a model name may be set and emptied again, takes effect at once, and is audited', async () => {
    const key = 'factory.stage.slice.model'
    expect(await r.getSetting(key)).toBe('')
    for (const v of ['m'.repeat(100), '', 'vendor/model-1.5']) {
      expect(await r.changeSetting(key, v, admin)).toMatchObject({ ok: true })
      expect(await r.getSetting(key)).toBe(v)
    }
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'factory.setting.change', target: `setting:${key}` }))
  })
  it('refuses a write that does not keep priorityAtPct below pauseAtPct', async () => {
    for (const [key, value] of [[LOW, 80], [LOW, 90], [HIGH, 60], [HIGH, 50]] as const)
      expect(await r.changeSetting(key, value, admin)).toMatchObject({ ok: false, error: `${LOW} must be below ${HIGH}` })
    expect(h.db.t.systemSetting).toHaveLength(0)
    expect((await r.changeSetting(HIGH, 95, admin)).ok).toBe(true)
    expect((await r.changeSetting(LOW, 90, admin)).ok).toBe(true)
    expect(await r.resetSetting(HIGH, admin)).toMatchObject({ ok: false }) // default 80 is below the stored 90
  })
  it.each([[90, 50], [70, 70], [90, undefined], [undefined, 50]])('a stored pair %s / %s reads as both defaults and is flagged', async (low, high) => {
    if (low) await store(LOW, low)
    if (high) await store(HIGH, high)
    expect(await pair()).toEqual([60, 80])
    const flagged = (await r.listSettings()).filter(s => s.invalid).map(s => s.key)
    expect(flagged).toEqual(expect.arrayContaining([low && LOW, high && HIGH].filter(Boolean)))
  })
  it('reset repairs a broken stored pair', async () => {
    await store(LOW, 90); await store(HIGH, 50)
    expect((await r.resetSetting(LOW, admin)).ok).toBe(true)
    expect((await r.resetSetting(HIGH, admin)).ok).toBe(true)
    expect((await r.listSettings()).filter(s => s.invalid)).toEqual([])
  })
  it('the generic settings route refuses factory keys', async () => {
    const { PATCH } = await import('@/app/api/admin/settings/route')
    const res = await PATCH(new NextRequest('http://example.com/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ key: 'factory.enabled', value: 'true' }) }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('settings registry')
    expect(h.db.t.systemSetting).toHaveLength(0)
  })
})
