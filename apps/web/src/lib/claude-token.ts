/**
 * The long-lived Claude token (`claude setup-token`) lives in Vault and is the
 * single source of Claude auth for Orion and for the dispatcher's agents.
 *
 * Auth order for Orion's own Claude use: Vault token (passed to the sidecar as
 * CLAUDE_CODE_OAUTH_TOKEN) → the legacy credentials file on the shared volume.
 */
import fs from 'node:fs'
import { readVaultSecret, updateVaultSecret } from './vault'

export const CLAUDE_TOKEN_VAULT_PATH = process.env.CLAUDE_TOKEN_VAULT_PATH || 'claude/oauth-token'
const HIT_TTL_MS = 60_000
const MISS_TTL_MS = 15_000

export interface ClaudeTokenEntry { token: string; issuedAt: string | null; issuedBy: string | null }

let cache: { at: number; entry: ClaudeTokenEntry | null } | null = null

/** The Vault token entry, cached briefly. Vault trouble counts as "no token" so callers fall back. */
export async function getClaudeTokenEntry(): Promise<ClaudeTokenEntry | null> {
  const now = Date.now()
  if (cache && now - cache.at < (cache.entry ? HIT_TTL_MS : MISS_TTL_MS)) return cache.entry
  let entry: ClaudeTokenEntry | null = null
  try {
    const data = await readVaultSecret(CLAUDE_TOKEN_VAULT_PATH)
    if (data?.oauth_token) {
      entry = { token: data.oauth_token, issuedAt: data.issued_at ?? null, issuedBy: data.issued_by ?? null }
    }
  } catch (e) {
    console.warn('[claude-token] Vault read failed, falling back to credentials file:', e instanceof Error ? e.message : 'error')
  }
  cache = { at: now, entry }
  return entry
}

export async function getClaudeOAuthToken(): Promise<string | null> {
  return (await getClaudeTokenEntry())?.token ?? null
}

/** Store a freshly issued token. updateVaultSecret merges, so other keys at the path survive. */
export async function storeClaudeToken(token: string, issuedBy: string): Promise<void> {
  await updateVaultSecret(CLAUDE_TOKEN_VAULT_PATH, {
    oauth_token: token,
    issued_at: new Date().toISOString(),
    issued_by: issuedBy,
  })
  cache = null
}

export function claudeCredsFileExists(): boolean {
  const p = process.env.CLAUDE_CREDENTIALS_PATH ?? '/claude-creds/.credentials.json'
  return fs.existsSync(/*turbopackIgnore: true*/ p)
}

/** Which source Orion's Claude use would authenticate with right now. */
export async function claudeAuthSource(): Promise<'vault' | 'credentials-file' | 'none'> {
  if (await getClaudeOAuthToken()) return 'vault'
  return claudeCredsFileExists() ? 'credentials-file' : 'none'
}

export function _resetClaudeTokenCache(): void { cache = null }
