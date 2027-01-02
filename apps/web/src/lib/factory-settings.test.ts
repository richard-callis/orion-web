import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'
import { FACTORY_BASE_PATH_KEY } from './factory-layout'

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
  it('registers every key of the design §4.2 table with its default, range and allowed values', () => {
    const effort = ['low', 'medium', 'high', 'xhigh', 'max']
    const stages: [string, unknown, object?][] = ['spec', 'plan', 'tasks', 'slice', 'bug'].flatMap(s => [
      [`stage.${s}.model`, '', { max: 100 }], [`stage.${s}.effort`, 'medium', { values: effort }]])
    const rows: [string, unknown, object?][] = [['enabled', false], ['approval.spec', true], ['approval.plan', true], ['approval.tasks', true],
      ['smallFix.enabled', true], ['smallFix.maxAddedLines', 60, { min: 1, max: 200 }], ['smallFix.maxFiles', 3, { min: 1, max: 10 }],
      ['smallFix.sources', ['bug', 'admin'], { values: ['bug', 'admin'] }], ['slice.maxAddedLines', 300, { min: 50, max: 600 }],
      ['parallel.maxSlices', 2, { min: 1, max: 5 }], ['parallel.maxSpecsInProgress', 2, { min: 1, max: 10 }], ...stages,
      ['usage.priorityAtPct', 60, { min: 10, max: 100 }], ['usage.pauseAtPct', 80, { min: 10, max: 100 }],
      ['usage.perSpecUsd', 20, { min: 1, max: 1000 }], ['usage.perSliceUsd', 5, { min: 1, max: 1000 }],
      ['gate.maxRounds', 5, { min: 1, max: 10 }], ['builder.selfConvergeRounds', 0, { min: 0, max: 2 }],
      ['intake.minRole', 'admin', { values: ['admin'] }], ['intake.maxPerDay', 5, { min: 0, max: 100 }], ['sync.minutes', 2, { min: 1, max: 30 }],
      ['deploy.basePath', 'deployments/factory', { max: 200 }]]
    const expected = Object.fromEntries(rows.map(([k, def, limits]) => [`factory.${k}`, { default: def, ...limits }]))
    const defs = r.SETTINGS.filter(d => d.key.startsWith('factory.') && !['Factory logs', 'Factory learning'].includes(d.group))
    expect(Object.fromEntries(defs.map(d => [d.key, { default: d.default, ...(d.min !== undefined && { min: d.min }), ...(d.max !== undefined && { max: d.max }), ...(d.values && { values: d.values }) }]))).toEqual(expected)
    for (const d of defs) expect([d.key, d.group, d.changedBy, r.validSetting(d, d.default), r.isRegistryKey(d.key)]).toEqual([d.key, 'Software factory', 'admin', true, true])
    for (const d of defs.filter(d => d.type === 'int'))
      expect([d.key, ...[d.min!, d.max!, d.min! - 1, d.max! + 1].map(v => r.validSetting(d, v))]).toEqual([d.key, true, true, false, false])
    const efforts = defs.filter(d => d.key.endsWith('.effort'))
    expect(efforts).toHaveLength(5)
    for (const d of efforts) expect([d.key, d.values]).toEqual([d.key, effort])
    expect(r.getDef(FACTORY_BASE_PATH_KEY)).toBeDefined()
  })
  it('registers the factory log settings (factory-logging.md §9) and checks their ranges on write', async () => {
    const defs = r.SETTINGS.filter(d => d.group === 'Factory logs')
    expect(defs.map(d => [d.key, d.default, d.min, d.max])).toEqual([
      ['factory.logs.enabled', true, undefined, undefined], ['factory.logs.transcripts.enabled', true, undefined, undefined],
      ['factory.logs.transcripts.maxMiB', 100, 1, 1024],
      ['factory.logs.syncSeconds', 60, 15, 3600], ['factory.logs.pollMinutes', 5, 1, 60],
      ['factory.logs.backfill.perMinute', 30, 1, 600], ['factory.monitor.tailSeconds', 30, 10, 300]])
    for (const d of defs) {
      const bad = d.type === 'int' ? [d.min! - 1, d.max! + 1, d.min! + 0.5, String(d.default)] : ['false', 0]
      for (const v of bad) expect(await r.changeSetting(d.key, v, admin), `${d.key} = ${v}`).toMatchObject({ ok: false, status: 400 })
      for (const v of d.type === 'int' ? [d.min, d.max] : [false]) expect(await r.changeSetting(d.key, v, admin), `${d.key} = ${v}`).toMatchObject({ ok: true })
    }
    const warning = (await r.listSettings()).find(s => s.key === 'factory.logs.enabled')!.offWarning
    expect(warning).toContain('nothing is recorded')
    expect(warning).toContain('only for a limited time')
  })
  it('registers the two learning settings of the measures (factory-logging.md §13)', () => {
    const defs = r.SETTINGS.filter(d => d.group === 'Factory learning')
    expect(defs.map(d => [d.key, d.default, d.min, d.max, d.changedBy])).toEqual([['factory.learning.compareDays', 30, 7, 365, 'admin'], ['factory.learning.minTasks', 10, 3, 1000, 'admin']])
    for (const d of defs) expect([d.min!, d.max!, d.min! - 1, d.max! + 1].map(v => r.validSetting(d, v))).toEqual([true, true, false, false])
  })
  it('the app registry and the bootstrap script load the same seed files', async () => {
    const { loadSettings } = await import(/* @vite-ignore */ resolve(__dirname, '../../prisma/seed/seed-settings.mjs'))
    expect(loadSettings().map((d: { key: string }) => d.key).sort()).toEqual(r.SETTINGS.map(d => d.key).sort())
  })
  it('seeding an empty database stores every factory setting, and a second run changes nothing', async () => {
    const seeded: { key: string; default: unknown }[] = JSON.parse(readFileSync(resolve(__dirname, '../../prisma/seed/factory-settings.json'), 'utf8')).settings
    const stored = () => Object.fromEntries(h.db.t.systemSetting.map((row: { key: string; value: unknown }) => [row.key, row.value]))
    expect(await r.seedSettings()).toEqual(expect.arrayContaining(seeded.map(d => d.key)))
    const first = stored()
    for (const d of seeded) expect([d.key, first[d.key]]).toEqual([d.key, d.default])
    expect(await r.seedSettings()).toEqual([])
    expect(stored()).toEqual(first)
  })
  it('seeding adds the keys an upgrade is missing and keeps an edited one', async () => {
    await store('factory.enabled', true)
    const added = await r.seedSettings()
    expect(added).toContain('factory.sync.minutes')
    expect(added).not.toContain('factory.enabled')
    expect(await read('factory.enabled')).toBe(true)
  })
  it.each([['factory.enabled', 'true'], ['factory.smallFix.maxFiles', 11], ['factory.smallFix.sources', ['chat']], ['factory.stage.spec.effort', 'huge'],
    ['factory.intake.minRole', 'user'], ['factory.stage.spec.model', 'a b'], ['factory.stage.bug.model', 'm'.repeat(101)], ['factory.stage.plan.model', null],
    ['factory.deploy.basePath', 'deployments/../x'], ['factory.deploy.basePath', ''], ['factory.deploy.basePath', 'deployments/*']])('rejects %s = %j on write and ignores it on read', async (key, value) => {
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
    for (const [key, value, other] of [[LOW, 80, `${HIGH} is at its default 80`], [LOW, 90, `${HIGH} is at its default 80`], [HIGH, 60, `${LOW} is at its default 60`], [HIGH, 50, `${LOW} is at its default 60`]] as const)
      expect(await r.changeSetting(key, value, admin)).toMatchObject({ ok: false, error: `${LOW} must be below ${HIGH} (${other}; change that one first)` })
    expect(h.db.t.systemSetting).toHaveLength(0)
    expect((await r.changeSetting(HIGH, 95, admin)).ok).toBe(true)
    expect((await r.changeSetting(LOW, 90, admin)).ok).toBe(true)
    expect(await r.resetSetting(HIGH, admin)).toMatchObject({ ok: false, error: `${LOW} must be below ${HIGH} (${LOW} is stored as 90; change that one first)` }) // default 80 is below the stored 90
  })
  it.each([[90, 50], [70, 70], [90, undefined], [undefined, 50]])('a stored pair %s / %s reads as both defaults and is flagged', async (low, high) => {
    if (low) await store(LOW, low)
    if (high) await store(HIGH, high)
    expect(await pair()).toEqual([60, 80])
    const flagged = (await r.listSettings()).filter(s => s.invalid).map(s => s.key)
    expect(flagged).toEqual(expect.arrayContaining([low && LOW, high && HIGH].filter(Boolean)))
  })
  it('with a broken stored pair, re-saving the stored value is refused and a repair audits the effective value', async () => {
    await store(LOW, 90); await store(HIGH, 50)
    expect(await r.changeSetting(LOW, 90, admin)).toMatchObject({ ok: false, status: 400, error: expect.stringContaining('reset both to their defaults first') })
    expect(h.audit).not.toHaveBeenCalled()
    expect((await r.changeSetting(LOW, 40, admin)).ok).toBe(true)
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ detail: expect.objectContaining({ before: 60, after: 40 }) }))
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
  }, 30_000)
})
