/**
 * Power-window endpoint logic (docs/design/dco-visibility.md §5.3, §10). A host-side timer reports
 * open / heartbeat / close; Orion, not the timer, remembers an open run, so a rebooted host leaves an
 * orphaned run that dco-power.checkWindows alerts on. The bearer token lives in Vault only.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { prisma } from '@/lib/db'
import { readVaultSecret } from '@/lib/vault'
import { WINDOW_VAULT_PATH } from './dco-config'

const digest = (s: string) => createHash('sha256').update(s).digest()
/** Constant-time compare (digests, so lengths never leak). */
export const bearerOk = (header: string | null, token: string) => {
  const m = /^Bearer (.+)$/.exec(header ?? '')
  return !!m && !!token && timingSafeEqual(digest(m[1]), digest(token))
}

let cached: { token: string | null; at: number; error?: boolean } | null = null
const TOKEN_TTL_MS = 60_000, TOKEN_ERROR_TTL_MS = 10_000
/** The reporter token, cached for a minute (a failure for 10 s) so unauthenticated requests cannot hammer Vault. Throws when Vault is unavailable. */
export async function windowToken(now = Date.now()): Promise<string | null> {
  if (cached && now - cached.at < (cached.error ? TOKEN_ERROR_TTL_MS : TOKEN_TTL_MS)) {
    if (cached.error) throw new Error('token store unavailable')
    return cached.token
  }
  try {
    const token = (await readVaultSecret(WINDOW_VAULT_PATH))?.token ?? null
    cached = { token, at: now }
    return token
  } catch (e) { cached = { token: null, at: now, error: true }; throw e }
}
export const _resetWindowTokenForTests = () => { cached = null }

export interface WindowEvent { event: 'open' | 'heartbeat' | 'close'; window: string; expectedOffAt?: string; reason?: string }
export type WindowResult = { status: number; body: { ok: boolean; runId?: string; error?: string } }

/** Strict ISO-8601 with a time zone ("2026-11-28T06:00:00Z", "...+01:00"); Date.parse alone also takes "Nov 28", "1", local times and rolls "02-31" over to March. */
const ISO_TS = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/
function isoTimestamp(v: unknown): v is string {
  const m = typeof v === 'string' ? ISO_TS.exec(v) : null
  if (!m || Number.isNaN(Date.parse(v as string))) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d && mo >= 1 && mo <= 12
}

export function parseWindowEvent(b: unknown): WindowEvent | string {
  const o = (typeof b === 'object' && b !== null ? b : {}) as Record<string, unknown>
  if (o.event !== 'open' && o.event !== 'heartbeat' && o.event !== 'close') return 'event must be open, heartbeat or close'
  if (typeof o.window !== 'string' || !o.window || o.window.length > 128) return 'window must be a window id or name'
  if (o.expectedOffAt !== undefined && !isoTimestamp(o.expectedOffAt)) return 'expectedOffAt must be an ISO-8601 timestamp with a time zone, e.g. 2026-11-28T06:00:00Z'
  if (o.reason !== undefined && (typeof o.reason !== 'string' || o.reason.length > 200)) return 'reason must be a short string'
  return { event: o.event, window: o.window, expectedOffAt: o.expectedOffAt as string | undefined, reason: o.reason as string | undefined }
}

export async function applyWindowEvent(e: WindowEvent, now = new Date()): Promise<WindowResult> {
  let w = await prisma.powerWindow.findUnique({ where: { id: e.window } })
  if (!w) {
    const byName = await prisma.powerWindow.findMany({ where: { name: e.window }, take: 2 }) // names are not unique
    if (byName.length > 1) return { status: 409, body: { ok: false, error: 'ambiguous window name' } }
    w = byName[0] ?? null
  }
  if (!w) return { status: 404, body: { ok: false, error: 'unknown window' } }
  const active = (await prisma.powerWindowRun.findMany({ where: { windowId: w.id, closedAt: null } })).sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
  const expectedOffAt = e.expectedOffAt ? new Date(e.expectedOffAt) : undefined
  if (e.event === 'open') {
    // A run still open when the next one starts was never closed: close it so it stops alerting.
    for (const r of active) await prisma.powerWindowRun.update({ where: { id: r.id }, data: { closedAt: now, status: 'closed', detail: { closeReason: 'superseded' } } })
    const run = await prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: now, lastHeartbeatAt: now, expectedOffAt: expectedOffAt ?? null, status: 'open' } })
    return { status: 200, body: { ok: true, runId: run.id } }
  }
  const run = active[0]
  if (!run) return { status: 404, body: { ok: false, error: 'no open run for this window' } }
  if (e.event === 'heartbeat') await prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: now, ...(expectedOffAt ? { expectedOffAt } : {}) } })
  else await prisma.powerWindowRun.update({ where: { id: run.id }, data: { closedAt: now, status: 'closed', detail: { closeReason: e.reason ?? 'closed by owner' } } })
  return { status: 200, body: { ok: true, runId: run.id } }
}
