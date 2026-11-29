/**
 * Runtime settings registry (docs/design/discord-integration.md §10.1). Defaults are data (prisma/seed/discord-settings.json);
 * values live in SystemSetting (plain JSON) or, for `store: "security"`, in global SecurityConfig rows.
 * Every read validates and falls back to the seeded default; every write is validated, audited and bumps a Redis revision.
 */
import { prisma } from '@/lib/db'
import { logAudit } from '@/lib/audit'
import { getRedisClient } from '@/lib/rate-limit-redis'
import { getConfigJson, setConfigJson } from '@/lib/security/dco-config'
import seed from '../../prisma/seed/discord-settings.json'

export interface SettingDef {
  key: string; group: string; label: string; description: string
  type: 'int' | 'enum' | 'stringList' | 'quietHours'
  default: unknown; min?: number; max?: number; values?: string[]
  store?: 'security'
  changedBy: 'admin'
}
export const SETTINGS = seed.settings as SettingDef[]
const byKey = new Map(SETTINGS.map(d => [d.key, d]))
export const getDef = (key: string) => byKey.get(key)

/** Keys the registry owns, registered or not: the generic settings routes must not write them. */
export const isRegistryKey = (key: string) => /^(discord\.|alerting\.|dco\.f\.)/.test(key) || key === 'socQuietHours'
export const REGISTRY_KEY_ERROR = (key: string) => `${key} is managed by the settings registry (Settings → Discord & alerting)`

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const NAME = /^[A-Za-z0-9_.\/-]{1,253}$/

export function validSetting(d: SettingDef, v: unknown): boolean {
  switch (d.type) {
    case 'int': return Number.isInteger(v) && (v as number) >= (d.min ?? -Infinity) && (v as number) <= (d.max ?? Infinity)
    case 'enum': return typeof v === 'string' && !!d.values?.includes(v)
    case 'stringList': return Array.isArray(v) && v.length <= 200 && v.every(x => typeof x === 'string' && NAME.test(x))
    case 'quietHours': {
      const o = v as Record<string, unknown> | null
      return !!o && typeof o === 'object' && Object.keys(o).sort().join() === 'enabled,end,start' && typeof o.enabled === 'boolean' && HHMM.test(String(o.start)) && HHMM.test(String(o.end))
    }
  }
}

/** Structured values were once stored string-encoded (seed-soc-config); read them as objects. */
const decode = (d: SettingDef, raw: unknown) => {
  if ((d.type === 'quietHours' || d.type === 'stringList') && typeof raw === 'string') { try { return JSON.parse(raw) } catch { return undefined } }
  return raw
}
const readRaw = async (d: SettingDef): Promise<unknown> => d.store === 'security' ? getConfigJson(d.key) : (await prisma.systemSetting.findUnique({ where: { key: d.key } }))?.value
const writeRaw = (d: SettingDef, value: unknown) => d.store === 'security' ? setConfigJson(d.key, value)
  : prisma.systemSetting.upsert({ where: { key: d.key }, update: { value: value as any }, create: { key: d.key, value: value as any } })

// ── Revision: a Redis counter bumped on every write; readers re-check it every few seconds ──────────
const REV_KEY = 'orion:settings:rev'
export const REV_CHECK_MS = 2000
const cache = new Map<string, unknown>()
let seenRev: string | null = null
let checkedAt = 0

async function syncRevision() {
  if (Date.now() - checkedAt < REV_CHECK_MS) return
  checkedAt = Date.now()
  let rev: string | null = null
  try { const c = await getRedisClient(); if (c) rev = (await c.get(REV_KEY)) ?? '0' } catch { /* Redis down: no revision, so the cache lives one interval */ }
  if (rev === null || rev !== seenRev) cache.clear()
  seenRev = rev
}

/** Effective value: the stored one if it validates, else the seeded default. `cached: false` always reads the database. */
export async function getSetting<T = unknown>(key: string, opts: { cached?: boolean } = {}): Promise<T> {
  const d = getDef(key)
  if (!d) throw new Error(`Unknown setting ${key}`)
  if (opts.cached !== false) { await syncRevision(); if (cache.has(key)) return cache.get(key) as T }
  let v: unknown
  try { v = decode(d, await readRaw(d)) } catch { v = undefined }
  const value = validSetting(d, v) ? v : d.default
  if (opts.cached !== false) cache.set(key, value)
  return value as T
}

export interface Actor { id: string; role?: string }
export type ChangeResult = { ok: true; before: unknown; after: unknown } | { ok: false; status: 400 | 403; error: string }

/** The one validated, audited writer (`dco.setting.change` for dco.f.*, else `discord.setting.change`). */
export async function changeSetting(key: string, value: unknown, actor: Actor, meta: { reset?: boolean; ipAddress?: string; userAgent?: string } = {}): Promise<ChangeResult> {
  const d = getDef(key)
  if (!d) return { ok: false, status: 400, error: `Unknown setting ${key}` }
  if (actor.role !== d.changedBy) return { ok: false, status: 403, error: `Only ${d.changedBy} may change ${key}` }
  if (!validSetting(d, value)) return { ok: false, status: 400, error: `Invalid value for ${key}` }
  const before = await getSetting(key, { cached: false })
  await writeRaw(d, value)
  cache.clear()
  try { await (await getRedisClient())?.incr(REV_KEY) } catch { /* readers fall back to the interval expiry */ }
  const action = key.startsWith('dco.f.') ? 'dco.setting.change' : 'discord.setting.change'
  await logAudit({ userId: actor.id, action, target: `setting:${key}`, detail: { key, before, after: value, ...(meta.reset && { reset: true }) }, ipAddress: meta.ipAddress, userAgent: meta.userAgent })
  return { ok: true, before, after: value }
}

export const resetSetting = (key: string, actor: Actor, meta = {}) => changeSetting(key, getDef(key)?.default, actor, { ...meta, reset: true })

/** Insert every missing key with its default; never overwrites an edit. Also converts a string-encoded stored object once. Returns the keys inserted. */
export async function seedSettings(): Promise<string[]> {
  const added: string[] = []
  for (const d of SETTINGS) {
    const raw = await readRaw(d)
    if (raw === undefined || raw === null) { await writeRaw(d, d.default); added.push(d.key) }
    else if (typeof raw === 'string' && d.type === 'quietHours' && validSetting(d, decode(d, raw))) await writeRaw(d, decode(d, raw))
  }
  return added
}

/** Current value, default and whether it was edited, for every setting (admin menu). */
export async function listSettings() {
  return Promise.all(SETTINGS.map(async d => { const value = await getSetting(d.key, { cached: false }); return { ...d, value, edited: JSON.stringify(value) !== JSON.stringify(d.default) } }))
}
