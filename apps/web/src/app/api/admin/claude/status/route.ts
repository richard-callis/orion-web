import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { getClaudeTokenEntry, lastVaultError } from '@/lib/claude-token'

const CLAUDE_URL = process.env.ORION_CLAUDE_URL ?? 'http://orion-claude:3100'

export async function GET() {
  await requireAdmin()
  try {
    const res = await fetch(`${CLAUDE_URL}/auth/status`, { signal: AbortSignal.timeout(5000) })
    const data = await res.json()
    // A Vault token takes precedence over the legacy credentials file
    const entry = await getClaudeTokenEntry()
    if (entry) {
      return NextResponse.json({ ...data, authenticated: true, valid: true, reason: null, expiresAt: null,
        source: 'vault', issuedAt: entry.issuedAt, issuedBy: entry.issuedBy })
    }
    // vaultError: a Vault token may exist but couldn't be read, so the legacy credentials are in use
    return NextResponse.json({ ...data, source: 'credentials-file', ...(lastVaultError && { vaultError: true }) })
  } catch {
    return NextResponse.json({ authenticated: false, valid: false, reason: 'Claude Code service unreachable' })
  }
}
