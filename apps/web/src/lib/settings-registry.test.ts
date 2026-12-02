import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, audit: null as any, redis: null as any, redisInstance: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/audit', () => ({ logAudit: (a: unknown) => h.audit(a) }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => h.redis }))

const admin = { id: 'admin-1', role: 'admin' }
let r: typeof import('./settings-registry')
const sys = (key: string) => h.db.t.systemSetting.find((x: any) => x.key === key)
const sec = (key: string) => h.db.t.securityConfig.find((x: any) => x.key === key)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
  const store: Record<string, number> = {}
  h.db = fakeDb(); h.audit = vi.fn(async () => {})
  h.redis = h.redisInstance = { get: async (k: string) => (k in store ? String(store[k]) : null), incr: vi.fn(async (k: string) => (store[k] = (store[k] ?? 0) + 1)) }
  vi.resetModules()
  r = await import('./settings-registry')
})
afterEach(() => vi.useRealTimers())

describe('seed', () => {
  it('inserts every default in the right store, and never overwrites an edit', async () => {
    expect((await r.seedSettings()).length).toBe(r.SETTINGS.length)
    expect(sys('socQuietHours').value).toEqual({ start: '23:00', end: '07:00', enabled: false })
    expect(JSON.parse(sec('dco.f.pvc.warnPct').value)).toBe(85)
    await r.changeSetting('dco.f.pvc.warnPct', 70, admin)
    await r.changeSetting('socQuietHours', { start: '22:00', end: '06:00', enabled: true }, admin)
    expect(await r.seedSettings()).toEqual([])
    expect(await r.getSetting('dco.f.pvc.warnPct', { cached: false })).toBe(70)
    expect(sys('socQuietHours').value.enabled).toBe(true)
  })
  it('converts a string-encoded quiet-hours value once, keeping its content', async () => {
    h.db.t.systemSetting.push({ key: 'socQuietHours', value: JSON.stringify({ start: '21:00', end: '05:00', enabled: true }) })
    await r.seedSettings()
    expect(sys('socQuietHours').value).toEqual({ start: '21:00', end: '05:00', enabled: true })
  })
})

describe('seed: transaction client', () => {
  it('runs its reads and writes on the transaction client, not the global one', async () => {
    const reads: string[] = []
    for (const m of ['securityConfig', 'systemSetting']) for (const f of ['findFirst', 'findUnique', 'updateMany', 'create', 'upsert']) {
      const orig = h.db.prisma[m][f]
      if (orig) h.db.prisma[m][f] = (...a: unknown[]) => { reads.push(`${m}.${f}`); return orig(...a) }
    }
    await r.seedSettings()
    expect(h.db.txUses).toEqual(expect.arrayContaining(['securityConfig', 'systemSetting']))
    // Every model access during the seed went through the proxy: one per query.
    expect(h.db.txUses.filter((u: string) => u === 'securityConfig' || u === 'systemSetting')).toHaveLength(reads.length)
  })
})

describe('database errors', () => {
  it('a reader falls back to the default; list and change reject without writing or auditing', async () => {
    h.db.prisma.securityConfig.findFirst = async () => { throw new Error('db down') }
    expect(await r.getSetting('dco.f.pvc.warnPct', { cached: false })).toBe(85)
    await expect(r.listSettings()).rejects.toThrow('db down')
    await expect(r.changeSetting('dco.f.pvc.warnPct', 70, admin)).rejects.toThrow('db down')
    await expect(r.resetSetting('dco.f.pvc.warnPct', admin)).rejects.toThrow('db down')
    expect(h.db.t.securityConfig).toHaveLength(0)
    expect(h.audit).not.toHaveBeenCalled()
  })
})

describe('seed: existing rows', () => {
  it('leaves a corrupt or null row alone instead of overwriting it', async () => {
    h.db.t.securityConfig.push({ key: 'dco.f.pvc.warnPct', environmentId: null, value: 'not json' })
    h.db.t.systemSetting.push({ key: 'socQuietHours', value: null })
    const added = await r.seedSettings()
    expect(added).not.toContain('dco.f.pvc.warnPct')
    expect(added).not.toContain('socQuietHours')
    expect(h.db.t.securityConfig.find((x: any) => x.key === 'dco.f.pvc.warnPct').value).toBe('not json')
    expect(sys('socQuietHours').value).toBeNull()
  })
})

describe('list', () => {
  it('shows a stored default whose object keys are reordered (jsonb) as not edited', async () => {
    h.db.t.systemSetting.push({ key: 'socQuietHours', value: { end: '07:00', start: '23:00', enabled: false } })
    const q = (await r.listSettings()).find(s => s.key === 'socQuietHours')!
    expect(q).toMatchObject({ edited: false, missing: false, invalid: false })
  })
  it('flags a missing row and an invalid stored value, and Reset repairs the invalid one', async () => {
    h.db.t.securityConfig.push({ key: 'dco.f.pvc.warnPct', environmentId: null, value: '"high"' })
    const find = async (k: string) => (await r.listSettings()).find(s => s.key === k)!
    expect(await find('dco.f.pvc.warnPct')).toMatchObject({ value: 85, edited: false, missing: false, invalid: true })
    expect(await find('dco.f.pvc.criticalPct')).toMatchObject({ missing: true, invalid: false })
    expect(await r.resetSetting('dco.f.pvc.warnPct', admin)).toMatchObject({ ok: true })
    expect(await find('dco.f.pvc.warnPct')).toMatchObject({ value: 85, invalid: false })
    expect(JSON.parse(sec('dco.f.pvc.warnPct').value)).toBe(85)
  })
})

describe('read', () => {
  it('reads a string-encoded value as enabled, and falls back to the default for an invalid stored value', async () => {
    h.db.t.systemSetting.push({ key: 'socQuietHours', value: JSON.stringify({ start: '23:00', end: '07:00', enabled: true }) })
    expect((await r.getSetting<{ enabled: boolean }>('socQuietHours', { cached: false })).enabled).toBe(true)
    h.db.t.systemSetting[0].value = '{"start":"25:00","end":"07:00","enabled":true}'
    expect(await r.getSetting('socQuietHours', { cached: false })).toEqual({ start: '23:00', end: '07:00', enabled: false })
    h.db.t.securityConfig.push({ key: 'dco.f.pvc.warnPct', environmentId: null, value: '"high"' })
    expect(await r.getSetting('dco.f.pvc.warnPct', { cached: false })).toBe(85)
    h.db.t.securityConfig[0].value = 'not json'
    expect(await r.getSetting('dco.f.pvc.warnPct', { cached: false })).toBe(85)
  })
})

describe('write', () => {
  it.each([['dco.f.pvc.warnPct', 0], ['dco.f.pvc.warnPct', 85.5], ['dco.f.pvc.warnPct', '90'], ['dco.f.pvc.warnPct', 101], ['dco.f.serviceOptOut', 'a'], ['dco.f.serviceOptOut', ['a b']], ['socQuietHours', { start: '9:00', end: '07:00', enabled: true }], ['socQuietHours', { start: '23:00', end: '07:00' }], ['nope.key', 1]])('rejects %s = %j: nothing stored, nothing audited', async (key, value) => {
    expect((await r.changeSetting(key, value, admin)).ok).toBe(false)
    expect(h.db.t.systemSetting).toHaveLength(0)
    expect(h.db.t.securityConfig).toHaveLength(0)
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('says what is expected when a value is rejected', async () => {
    expect(await r.changeSetting('dco.f.pvc.warnPct', 0, admin)).toMatchObject({ ok: false, error: 'dco.f.pvc.warnPct must be an integer from 1 to 100' })
    expect(await r.changeSetting('socQuietHours', 'x', admin)).toMatchObject({ ok: false, error: expect.stringContaining('"HH:MM"') })
    expect(await r.changeSetting('dco.f.serviceOptOut', 'x', admin)).toMatchObject({ ok: false, error: expect.stringContaining('list of names') })
  })
  it('saving an unchanged value writes, bumps and audits nothing', async () => {
    await r.changeSetting('dco.f.pvc.warnPct', 70, admin)
    expect(await r.changeSetting('dco.f.pvc.warnPct', 70, admin)).toMatchObject({ ok: true, before: 70, after: 70 })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.redisInstance.incr).toHaveBeenCalledTimes(1)
  })
  it('refuses a non-admin actor', async () => {
    expect(await r.changeSetting('dco.f.pvc.warnPct', 70, { id: 'u', role: 'user' })).toMatchObject({ ok: false, status: 403 })
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('audits before, after and actor: dco.setting.change for dco.f.*, notes.setting.change for notes.graph.*, discord.setting.change otherwise; reset restores the default', async () => {
    await r.changeSetting('dco.f.pvc.warnPct', 70, admin)
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'admin-1', action: 'dco.setting.change', target: 'setting:dco.f.pvc.warnPct', detail: { key: 'dco.f.pvc.warnPct', before: 85, after: 70 } }))
    await r.changeSetting('socQuietHours', { start: '22:00', end: '06:00', enabled: true }, admin)
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'discord.setting.change' }))
    await r.changeSetting('notes.graph.layoutTicks', 200, admin)
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'notes.setting.change', target: 'setting:notes.graph.layoutTicks' }))
    expect(await r.resetSetting('dco.f.pvc.warnPct', admin)).toMatchObject({ ok: true, before: 70, after: 85 })
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({ detail: { key: 'dco.f.pvc.warnPct', before: 70, after: 85, reset: true } }))
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(85)
  })
})

describe('revision', () => {
  it('a reader in another process sees a change after the revision bump, without a restart', async () => {
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(85) // cached
    // Another process writes and bumps the revision; this process's cache has not been told.
    await h.db.prisma.securityConfig.create({ data: { key: 'dco.f.pvc.warnPct', environmentId: null, value: '60' } })
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(85)
    vi.setSystemTime(Date.now() + r.REV_CHECK_MS + 1)
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(85) // revision unchanged, cache still valid
    await h.redis.incr('orion:settings:rev')
    vi.setSystemTime(Date.now() + r.REV_CHECK_MS + 1)
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(60)
  })
  it('a write through one module instance is seen by another, once per successful change and never for a rejected one', async () => {
    const writer = r
    vi.resetModules()
    const reader = await import('./settings-registry')
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(85) // cached in the reader
    expect((await writer.changeSetting('dco.f.pvc.warnPct', 500, admin)).ok).toBe(false)
    expect(h.redisInstance.incr).not.toHaveBeenCalled()
    expect((await writer.changeSetting('dco.f.pvc.warnPct', 70, admin)).ok).toBe(true)
    expect(h.redisInstance.incr).toHaveBeenCalledTimes(1)
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(85) // within the check interval
    vi.setSystemTime(Date.now() + reader.REV_CHECK_MS + 1)
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(70)
  })
  it('a change whose bump was missed (writer had no Redis) still reaches a reader once its cache entry is too old', async () => {
    const writer = r
    vi.resetModules()
    const reader = await import('./settings-registry')
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(85)
    h.redis = null // the writer's client is gone: the bump is skipped
    expect((await writer.changeSetting('dco.f.pvc.warnPct', 70, admin)).ok).toBe(true)
    h.redis = h.redisInstance
    vi.setSystemTime(Date.now() + reader.REV_CHECK_MS + 1)
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(85) // revision unchanged, entry still young
    vi.setSystemTime(Date.now() + reader.CACHE_MAX_AGE_MS)
    expect(await reader.getSetting('dco.f.pvc.warnPct')).toBe(70)
  })
  it('re-reads on every interval when Redis is unavailable', async () => {
    h.redis = null
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(85)
    await h.db.prisma.securityConfig.create({ data: { key: 'dco.f.pvc.warnPct', environmentId: null, value: '60' } })
    vi.setSystemTime(Date.now() + r.REV_CHECK_MS + 1)
    expect(await r.getSetting('dco.f.pvc.warnPct')).toBe(60)
  })
})

describe('ownership', () => {
  it.each(['discord.enabled', 'alerting.severityBands', 'dco.f.pvc.warnPct', 'socQuietHours'])('%s is a registry key', k => expect(r.isRegistryKey(k)).toBe(true))
  it.each(['dco.flows.topN', 'site.name', 'discordish', 'dco.fx'])('%s is not', k => expect(r.isRegistryKey(k)).toBe(false))
})

describe('notes.graph settings', () => {
  it('are registered with the documented defaults, ranges and a boolean type', () => {
    expect(['notes.graph.savedLayout', 'notes.graph.layoutTicks', 'notes.graph.layoutDebounceSeconds'].map(k => r.getDef(k)?.default)).toEqual([false, 100, 60])
    const bool = r.getDef('notes.graph.savedLayout')!, ticks = r.getDef('notes.graph.layoutTicks')!
    expect([r.validSetting(bool, true), r.validSetting(bool, 'true'), r.validSetting(ticks, 19), r.validSetting(ticks, 20), r.validSetting(ticks, 1000), r.validSetting(ticks, 1001)]).toEqual([true, false, false, true, true, false])
    expect(r.isRegistryKey('notes.graph.layoutTicks')).toBe(true)
  })
  it('semanticTopK: integer 0 (no limit) to 50, default 5', () => {
    const d = r.getDef('notes.graph.semanticTopK')!
    expect([d.default, d.group, d.changedBy]).toEqual([5, 'Notes graph', 'admin'])
    expect([-1, 0, 5, 50, 51, 2.5, '5', null].map(v => r.validSetting(d, v))).toEqual([false, true, true, true, false, false, false, false])
  })
})
