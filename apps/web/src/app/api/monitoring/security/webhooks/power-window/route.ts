/**
 * POST /api/monitoring/security/webhooks/power-window: window open / heartbeat / close from a host-side timer.
 * Auth is a bearer token (Vault), compared in constant time; 401 without or with a wrong token.
 * Body: { event: 'open'|'heartbeat'|'close', window: <id or name>, expectedOffAt?: ISO-8601 timestamp with a time zone, e.g. 2026-11-28T06:00:00Z, reason?: string }
 */
import { NextRequest, NextResponse } from 'next/server'
import { checkWebhookBodySize } from '@/lib/security/webhook-auth'
import { applyWindowEvent, bearerOk, parseWindowEvent, windowToken } from '@/lib/security/dco-window'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  let token: string | null
  try { token = await windowToken() } catch { return NextResponse.json({ error: 'Token store unavailable' }, { status: 503 }) }
  // Unconfigured counts as unauthorised: there is nothing to compare against.
  if (!token || !bearerOk(req.headers.get('authorization'), token)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const size = checkWebhookBodySize(req)
  if (!size.ok) return NextResponse.json({ error: size.reason === 'too_large' ? 'Body too large' : 'Content-Length required' }, { status: size.reason === 'too_large' ? 413 : 411 })
  const event = parseWindowEvent(await req.json().catch(() => null))
  if (typeof event === 'string') return NextResponse.json({ error: event }, { status: 400 })
  const { status, body } = await applyWindowEvent(event)
  return NextResponse.json(body, { status })
}
