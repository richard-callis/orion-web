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
import { storeClaudeToken, getClaudeTokenEntry, getClaudeOAuthToken } from '@/lib/claude-token'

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

const JUST_STORED_MS = 2 * 60 * 1000

// The sidecar runs one flow at a time; this is the admin who started it (null: none, or web restarted)
let flowOwner: string | null = null

const passThrough = (r: { ok: boolean; status: number; data: Record<string, unknown> }) =>
  NextResponse.json(r.data, { status: r.ok ? 200 : r.status })
const busy = () => NextResponse.json({ error: `A setup-token flow is in progress by ${flowOwner}` }, { status: 409 })

export async function POST(req: NextRequest) {
  const user = await requireAdmin()
  const action = new URL(req.url).searchParams.get('action') ?? 'start'
  try {
    const foreign = flowOwner !== null && flowOwner !== user.username
    if (action === 'start') {
      // Another admin's flow that is still live is theirs; a dead one (idle/error) can be replaced
      if (foreign && ['starting', 'waiting', 'completing', 'done'].includes(String((await sidecar('/auth/setup-token/poll', 'GET')).data.status))) return busy()
      const r = await sidecar('/auth/setup-token', 'POST')
      if (r.ok) flowOwner = user.username
      return passThrough(r)
    }
    if (action === 'cancel') {
      if (foreign) return busy()
      const r = await sidecar('/auth/setup-token/cancel', 'POST')
      if (r.ok) flowOwner = null
      return passThrough(r)
    }
    if (action === 'code') {
      if (foreign) return busy()
      const body = await req.json().catch(() => ({}))
      return passThrough(await sidecar('/auth/setup-token/code', 'POST', { code: body.code }))
    }
    if (action === 'finish') {
      if (foreign) return busy()
      const r = await sidecar('/auth/setup-token/take', 'POST')
      const token = r.data.token
      if (!r.ok || typeof token !== 'string') {
        // Another page of the same flow may have just stored it: that is success, not an error
        const issuedAt = r.status === 404 ? (await getClaudeTokenEntry())?.issuedAt : null
        if (issuedAt && Date.now() - new Date(issuedAt).getTime() < JUST_STORED_MS) return NextResponse.json({ ok: true, status: 'stored' })
        return NextResponse.json({ error: (r.data.error as string) ?? 'No token available' }, { status: 409 })
      }
      try {
        await storeClaudeToken(token, user.username)
      } catch (e) {
        console.error('[claude-setup-token] Vault write failed:', e instanceof Error ? e.message : 'error')
        return NextResponse.json({ error: 'Could not store the token in Vault — retry saving' }, { status: 502 })
      }
      if (!(await getClaudeOAuthToken())) {
        return NextResponse.json({ error: 'Stored, but Orion cannot read it back from Vault' }, { status: 502 })
      }
      flowOwner = null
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
    return passThrough(await sidecar('/auth/setup-token/poll', 'GET'))
  } catch {
    return NextResponse.json({ error: 'Claude Code service unreachable' }, { status: 503 })
  }
}
