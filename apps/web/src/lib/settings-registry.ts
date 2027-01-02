/**
 * Runtime settings registry (docs/design/discord-integration.md §10.1). Defaults are data (prisma/seed/*-settings.json);
 * values live in SystemSetting (plain JSON) or, for `store: "security"`, in global SecurityConfig rows.
 * Every read validates and falls back to the seeded default; every write is validated, audited and bumps a Redis revision.
 */
import { isDeepStrictEqual } from 'node:util'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { logAudit } from '@/lib/audit'
import { getRedisClient } from '@/lib/rate-limit-redis'
import { setConfigJson } from '@/lib/security/dco-config'
import { isFactoryBasePath } from '@/lib/factory-layout'
import discordSeed from '../../prisma/seed/discord-settings.json'
import factorySeed from '../../prisma/seed/factory-settings.json'

export interface SettingDef {
  key: string; group: string; label: string; description: string
  type: 'int' | 'bool' | 'enum' | 'string' | 'stringList' | 'quietHours' | 'severityBands' | 'routeTemplate' | 'factoryBasePath'
  default: unknown; min?: number; max?: number; values?: string[]
  store?: 'security'
  offWarning?: string // shown by the form while a bool is, or is about to be, false
  changedBy: 'admin'
}
// Static imports so the bundle carries them; a test fails when a prisma/seed/*-settings.json is missing here.
export const SETTINGS = [discordSeed, factorySeed].flatMap(s => s.settings as unknown[]) as SettingDef[]
const byKey = new Map(SETTINGS.map(d => [d.key, d]))
export const getDef = (key: string) => byKey.get(key)

/** Keys the registry owns, registered or not: the generic settings routes must not write them. */
export const isRegistryKey = (key: string) => /^(discord\.|alerting\.|dco\.f\.|notes\.graph\.|factory\.)/.test(key) || key === 'socQuietHours'
export const REGISTRY_KEY_ERROR = (key: string) => `${key} is managed by the settings registry; change it on the admin page Discord & alerting`

/** Severity band names, highest first. Info has no lower bound (everything below Low). */
export const BANDS = ['Critical', 'High', 'Medium', 'Low', 'Info'] as const
export type Band = typeof BANDS[number]
const isBand = (v: unknown): v is Band => BANDS.includes(v as Band)
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const PURPOSE = /^[a-z][a-z0-9_-]{0,31}$/
const ROLE = /^orion-admins$/ // until D8 adds DiscordChannelAccess, only the admins role (the id in discord.config) may be pinged

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const NAME = /^[A-Za-z0-9_./-]{1,253}$/

export function validSetting(d: SettingDef, v: unknown): boolean {
  switch (d.type) {
    case 'int': return Number.isInteger(v) && (v as number) >= (d.min ?? -Infinity) && (v as number) <= (d.max ?? Infinity)
    case 'bool': return typeof v === 'boolean'
    case 'enum': return typeof v === 'string' && !!d.values?.includes(v)
    case 'string': return typeof v === 'string' && v.length <= (d.max ?? 253) && (v === '' || NAME.test(v)) // max is the length
    case 'stringList': return Array.isArray(v) && v.length <= 200 && v.every(x => typeof x === 'string' && NAME.test(x) && (d.values?.includes(x) ?? true))
    case 'factoryBasePath': return typeof v === 'string' && v.length <= (d.max ?? 200) && isFactoryBasePath(v)
    case 'quietHours': {
      const o = v as Record<string, unknown> | null
      return !!o && typeof o === 'object' && Object.keys(o).sort().join() === 'enabled,end,start' && typeof o.enabled === 'boolean' && HHMM.test(String(o.start)) && HHMM.test(String(o.end))
    }
    case 'severityBands': { // lower bounds of Critical > High > Medium > Low, strictly descending
      if (!isRec(v) || Object.keys(v).sort().join() !== 'Critical,High,Low,Medium') return false
      const n = BANDS.slice(0, 4).map(b => v[b])
      return n.every((x, i) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 100 && (i === 0 || (x as number) < (n[i - 1] as number)))
    }
    case 'routeTemplate': { // { routes: band -> purpose key, purposes: purpose key -> ping policy }
      if (!isRec(v) || Object.keys(v).sort().join() !== 'purposes,routes' || !isRec(v.routes) || !isRec(v.purposes) || Object.keys(v.routes).sort().join() !== [...BANDS].sort().join()) return false
      const ps = Object.entries(v.purposes)
      return Object.values(v.routes).every(p => typeof p === 'string' && PURPOSE.test(p) && Object.hasOwn(v.purposes as object, p)) && ps.length <= 20 && ps.every(([k, p]) => PURPOSE.test(k) && isRec(p)
        && Object.keys(p).sort().join() === 'pingMinSeverity,pingRole' && (p.pingMinSeverity === null || isBand(p.pingMinSeverity)) && (p.pingRole === null || (typeof p.pingRole === 'string' && ROLE.test(p.pingRole))))
    }
  }
}

/** Structured values were once stored string-encoded (seed-soc-config); read them as objects. */
const decode = (d: SettingDef, raw: unknown) => {
  if ((d.type === 'quietHours' || d.type === 'stringList') && typeof raw === 'string') { try { return JSON.parse(raw) } catch { return undefined } }
  return raw
}
/** What a setting must look like, for error messages and the admin page. */
export function describeSetting(d: SettingDef): string {
  switch (d.type) {
    case 'int': return `${d.key} must be an integer from ${d.min ?? '-∞'} to ${d.max ?? '∞'}`
    case 'bool': return `${d.key} must be true or false`
    case 'enum': return `${d.key} must be one of: ${(d.values ?? []).join(', ')}`
    case 'string': return `${d.key} must be empty or a name of at most ${d.max ?? 253} characters (letters, digits, . _ / -)`
    case 'stringList': return `${d.key} must be a list of names (${d.values ? `from: ${d.values.join(', ')}` : 'letters, digits, . _ / -'})`
    case 'factoryBasePath': return `${d.key} must be a folder under deployments/ of at most ${d.max ?? 200} characters (letters, digits, . _ -), with no '..', leading or trailing slash, or glob characters, and no folder named 'app'`
    case 'quietHours': return `${d.key}: expected {"start":"HH:MM","end":"HH:MM","enabled":true|false}`
    case 'severityBands': return `${d.key}: expected lower bounds {"Critical":n,"High":n,"Medium":n,"Low":n}, whole numbers 1 to 100, strictly descending`
    case 'routeTemplate': return `${d.key}: expected {"routes":{<Critical|High|Medium|Low|Info>:<purpose>},"purposes":{<purpose>:{"pingMinSeverity":<band>|null,"pingRole":"orion-admins"|null}}} (every route names a purpose)`
  }
}

type Db = Prisma.TransactionClient | typeof prisma
/** The stored row, if any. `raw` is undefined for a missing row or one whose SecurityConfig text is not JSON. */
async function readRow(d: SettingDef, db: Db = prisma): Promise<{ exists: boolean; raw: unknown }> {
  if (d.store === 'security') {
    const row = await db.securityConfig.findFirst({ where: { environmentId: null, key: d.key }, orderBy: { updatedAt: 'desc' }, select: { value: true } })
    if (!row) return { exists: false, raw: undefined }
    try { return { exists: true, raw: JSON.parse(row.value) } } catch { return { exists: true, raw: undefined } }
  }
  const row = await db.systemSetting.findUnique({ where: { key: d.key } })
  return { exists: !!row, raw: row?.value }
}
/** True when a row for the key is stored (until a setting is seeded, features take their safest state). False on a read error. */
export async function hasSettingRow(key: string): Promise<boolean> {
  const d = getDef(key)
  if (!d) return false
  try { return (await readRow(d)).exists } catch { return false }
}
/** The stored row (raw and decoded), whether it exists, and whether it validates. */
async function readState(d: SettingDef) {
  const { exists, raw } = await readRow(d) // a read error propagates: only getSetting falls back to the default
  const stored = decode(d, raw)
  return { exists, raw, stored, valid: validSetting(d, stored) }
}

// LOW must stay below HIGH: a write that breaks this is refused, and a stored pair that breaks it reads as both defaults.
const LOW = 'factory.usage.priorityAtPct'
const HIGH = 'factory.usage.pauseAtPct'
/** The other key of this key's pair and the value it is compared with (null for unpaired keys). */
async function pairOther(d: SettingDef) {
  if (d.key !== LOW && d.key !== HIGH) return null
  const o = getDef(d.key === LOW ? HIGH : LOW)!
  const s = await readState(o)
  return { key: o.key, value: (s.valid ? s.stored : o.default) as number, stored: s.valid }
}
/** Whether `value` for this key is in order with the other key of its pair (true for unpaired keys). */
async function pairOk(d: SettingDef, value: unknown): Promise<boolean> {
  const o = await pairOther(d)
  if (!o) return true
  return d.key === LOW ? (value as number) < o.value : o.value < (value as number)
}
/** readState, with a stored value that breaks its pair counted as invalid. */
async function readChecked(d: SettingDef) {
  const s = await readState(d)
  return { ...s, valid: s.valid && await pairOk(d, s.stored) }
}
const writeRaw = (d: SettingDef, value: unknown, db: Db = prisma) => d.store === 'security' ? setConfigJson(d.key, value, db)
  : db.systemSetting.upsert({ where: { key: d.key }, update: { value: value as Prisma.InputJsonValue }, create: { key: d.key, value: value as Prisma.InputJsonValue } })

// ── Revision: a Redis counter bumped on every write; readers re-check it every few seconds ──────────
// A missed bump (Redis down for the writer, or restarted without persistence) must not leave a reader stale forever,
// so a cache entry also expires after CACHE_MAX_AGE_MS whatever the revision says.
const REV_KEY = 'orion:settings:rev'
export const REV_CHECK_MS = 2000
export const CACHE_MAX_AGE_MS = 60_000
const cache = new Map<string, { value: unknown; at: number }>()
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
  if (opts.cached !== false) {
    await syncRevision()
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_MAX_AGE_MS) return hit.value as T
  }
  let s: { stored: unknown; valid: boolean }
  try { s = await readChecked(d) } catch { s = { stored: undefined, valid: false } } // a reader never breaks on a database error
  const value = s.valid ? s.stored : d.default
  if (opts.cached !== false) cache.set(key, { value, at: Date.now() })
  return value as T
}

export interface Actor { id: string; role?: string }
export type ChangeResult = { ok: true; before: unknown; after: unknown } | { ok: false; status: 400 | 403; error: string }

const AUDIT_ACTIONS = [['dco.f.', 'dco.setting.change'], ['notes.graph.', 'notes.setting.change'], ['factory.', 'factory.setting.change']] as const

/** The one validated, audited writer (the audit action follows the key prefix, see AUDIT_ACTIONS; else `discord.setting.change`). */
export async function changeSetting(key: string, value: unknown, actor: Actor, meta: { reset?: boolean; ipAddress?: string; userAgent?: string } = {}): Promise<ChangeResult> {
  const d = getDef(key)
  if (!d) return { ok: false, status: 400, error: `Unknown setting ${key}` }
  if (actor.role !== d.changedBy) return { ok: false, status: 403, error: `Only ${d.changedBy} may change ${key}` }
  if (!validSetting(d, value)) return { ok: false, status: 400, error: describeSetting(d) }
  const { raw, stored, valid } = await readChecked(d)
  const before = valid ? stored : d.default
  if (valid && isDeepStrictEqual(raw, value)) return { ok: true, before, after: value } // unchanged: no write, bump or audit row
  // A reset may still repair one side of a pair that is already broken.
  if (!(await pairOk(d, value)) && !(meta.reset && !(await pairOk(d, before)))) {
    const o = (await pairOther(d))!
    return { ok: false, status: 400, error: `${LOW} must be below ${HIGH} (${!valid && validSetting(d, stored) ? 'the stored pair already breaks this; reset both to their defaults first' : `${o.key} is ${o.stored ? 'stored as' : 'at its default'} ${o.value}; change that one first`})` }
  }
  await writeRaw(d, value)
  cache.clear()
  try { await (await getRedisClient())?.incr(REV_KEY) } catch { /* a missed bump is covered by the cache's maximum age */ }
  const action = AUDIT_ACTIONS.find(([prefix]) => key.startsWith(prefix))?.[1] ?? 'discord.setting.change'
  await logAudit({ userId: actor.id, action, target: `setting:${key}`, detail: { key, before, after: value, ...(meta.reset && { reset: true }) }, ipAddress: meta.ipAddress, userAgent: meta.userAgent })
  return { ok: true, before, after: value }
}

export const resetSetting = (key: string, actor: Actor, meta = {}) => changeSetting(key, getDef(key)?.default, actor, { ...meta, reset: true })

/** Insert every missing key with its default; never overwrites an edit (an existing row, valid or not, is left alone). Also converts a string-encoded stored object once. Returns the keys inserted. */
export async function seedSettings(): Promise<string[]> {
  const added: string[] = []
  // One seeder at a time: SecurityConfig's unique (environmentId, key) does not stop duplicate null-env rows.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('orion:settings-seed'))`
    for (const d of SETTINGS) {
      const row = await readRow(d, tx)
      if (!row.exists) { await writeRaw(d, d.default, tx); added.push(d.key) }
      else if (typeof row.raw === 'string' && d.type === 'quietHours' && validSetting(d, decode(d, row.raw))) await writeRaw(d, decode(d, row.raw), tx)
    }
  }, { timeout: 30_000 })
  return added
}

/** Current value, default, whether it was edited, and whether the row is missing or holds an invalid value (admin menu). */
export async function listSettings() {
  return Promise.all(SETTINGS.map(async d => {
    const { exists, stored, valid } = await readChecked(d)
    const value = valid ? stored : d.default
    return { ...d, value, edited: !isDeepStrictEqual(value, d.default), missing: !exists, invalid: exists && !valid }
  }))
}
