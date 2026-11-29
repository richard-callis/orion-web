/**
 * Connect Claude via `claude setup-token` (long-lived, non-rotating token).
 *
 * POST ?action=start   — start the flow on orion-claude; returns { status, authUrl }
 * POST ?action=code    — forward the pasted authorization code
 * POST ?action=finish  — fetch the captured token (server-side only) and store it in Vault
 * POST ?action=cancel  — abandon the flow
 * GET  (poll)          — { status, authUrl }; the token itself is never returned to the browser
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { storeClaudeToken } from '@/lib/claude-token'

const CLAUDE_URL = process.env.ORION_CLAUDE_URL ?? 'http://orion-claude:3100'

async function sidecar(path: string, method: string, body?: unknown) {
  const res = await fetch(`${CLAUDE_URL}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      'x-mcp-token': process.env.ORION_MCP_TOKEN ?? '',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  })
  return { ok: res.ok, status: res.status, data: await res.json() as Record<string, unknown> }
}

export async function POST(req: NextRequest) {
  const user = await requireAdmin()
  const action = new URL(req.url).searchParams.get('action') ?? 'start'
  try {
    if (action === 'start') return NextResponse.json((await sidecar('/auth/setup-token', 'POST')).data)
    if (action === 'cancel') return NextResponse.json((await sidecar('/auth/setup-token/cancel', 'POST')).data)
    if (action === 'code') {
      const body = await req.json().catch(() => ({}))
      const r = await sidecar('/auth/setup-token/code', 'POST', { code: body.code })
      return NextResponse.json(r.data, { status: r.ok ? 200 : r.status })
    }
    if (action === 'finish') {
      const r = await sidecar('/auth/setup-token/take', 'POST')
      const token = r.data.token
      if (!r.ok || typeof token !== 'string') {
        return NextResponse.json({ error: (r.data.error as string) ?? 'No token available' }, { status: 409 })
      }
      try {
        await storeClaudeToken(token, user.username)
      } catch (e) {
        console.error('[claude-setup-token] Vault write failed:', e instanceof Error ? e.message : 'error')
        return NextResponse.json({ error: 'Could not store the token in Vault — start again' }, { status: 502 })
      }
      await sidecar('/auth/setup-token/cancel', 'POST').catch(() => null)  // drop the sidecar's copy
      return NextResponse.json({ ok: true, status: 'stored' })
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch {
    return NextResponse.json({ error: 'Claude Code service unreachable' }, { status: 503 })
  }
}

export async function GET() {
  await requireAdmin()
  try {
    return NextResponse.json((await sidecar('/auth/setup-token/poll', 'GET')).data)
  } catch {
    return NextResponse.json({ error: 'Claude Code service unreachable' }, { status: 503 })
  }
}
