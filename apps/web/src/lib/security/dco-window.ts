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

let cached: { token: string | null; at: number } | null = null
/** The reporter token, cached for a minute so unauthenticated requests cannot hammer Vault. Throws when Vault is unavailable. */
export async function windowToken(now = Date.now()): Promise<string | null> {
  if (cached && now - cached.at < 60_000) return cached.token
  const token = (await readVaultSecret(WINDOW_VAULT_PATH))?.token ?? null
  cached = { token, at: now }
  return token
}
export const _resetWindowTokenForTests = () => { cached = null }

export interface WindowEvent { event: 'open' | 'heartbeat' | 'close'; window: string; expectedOffAt?: string; reason?: string }
export type WindowResult = { status: number; body: { ok: boolean; runId?: string; error?: string } }

export function parseWindowEvent(b: unknown): WindowEvent | string {
  const o = (typeof b === 'object' && b !== null ? b : {}) as Record<string, unknown>
  if (o.event !== 'open' && o.event !== 'heartbeat' && o.event !== 'close') return 'event must be open, heartbeat or close'
  if (typeof o.window !== 'string' || !o.window || o.window.length > 128) return 'window must be a window id or name'
  if (o.expectedOffAt !== undefined && (typeof o.expectedOffAt !== 'string' || Number.isNaN(Date.parse(o.expectedOffAt)))) return 'expectedOffAt must be an ISO date'
  if (o.reason !== undefined && (typeof o.reason !== 'string' || o.reason.length > 200)) return 'reason must be a short string'
  return { event: o.event, window: o.window, expectedOffAt: o.expectedOffAt as string | undefined, reason: o.reason as string | undefined }
}

export async function applyWindowEvent(e: WindowEvent, now = new Date()): Promise<WindowResult> {
  const w = await prisma.powerWindow.findFirst({ where: { OR: [{ id: e.window }, { name: e.window }] } })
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
