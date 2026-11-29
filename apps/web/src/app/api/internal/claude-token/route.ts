/**
 * Internal: hands the shared Claude token to claude-refresh so its 6-hourly auth check
 * uses the same token as Orion and the agents.
 *
 * Requires: Authorization: Bearer <ORION_MCP_TOKEN> (constant-time compare). Not exposed
 * outside the Docker internal network. 404 when Vault holds no token.
 */
import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { getClaudeOAuthToken } from '@/lib/claude-token'

export const dynamic = 'force-dynamic'

function authorized(req: NextRequest): boolean {
  const want = process.env.ORION_MCP_TOKEN
  if (!want) return false
  const given = Buffer.from(req.headers.get('authorization') ?? '')
  const expected = Buffer.from(`Bearer ${want}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const token = await getClaudeOAuthToken()
  if (!token) return NextResponse.json({ error: 'No token in Vault' }, { status: 404 })
  return NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } })
}
