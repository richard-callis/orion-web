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

/** Same pattern as the sidecar (deploy/orion-claude/prompt.js): it ignores any other token. */
export const CLAUDE_TOKEN_RE = /^sk-ant-[A-Za-z0-9_-]{20,}$/

let cache: { at: number; entry: ClaudeTokenEntry | null } | null = null
let inflight: Promise<ClaudeTokenEntry | null> | null = null
/** Bumped on store/reset so a read that started earlier can't repopulate the cache. */
let gen = 0
/** Set when the last Vault read failed (sealed, no admin token…); null after a successful read. */
export let lastVaultError: string | null = null

async function readEntry(): Promise<ClaudeTokenEntry | null> {
  const g = gen
  let entry: ClaudeTokenEntry | null = null
  try {
    // Same credentials as the write (updateVaultSecret), including the VAULT_ALLOW_ENV_TOKEN fallback
    const data = await readVaultSecret(CLAUDE_TOKEN_VAULT_PATH, { allowEnvToken: process.env.VAULT_ALLOW_ENV_TOKEN === '1' })
    lastVaultError = null
    const t = data?.oauth_token?.trim()
    if (t && CLAUDE_TOKEN_RE.test(t)) {
      entry = { token: t, issuedAt: data?.issued_at ?? null, issuedBy: data?.issued_by ?? null }
    } else if (t) {
      console.warn(`[claude-token] malformed token at ${CLAUDE_TOKEN_VAULT_PATH}`)
    }
  } catch (e) {
    lastVaultError = e instanceof Error ? e.message : 'error'
    console.warn('[claude-token] Vault read failed, falling back to credentials file:', lastVaultError)
  }
  if (g === gen) cache = { at: Date.now(), entry }
  return entry
}

/** The Vault token entry, cached briefly. Vault trouble counts as "no token" so callers fall back. */
export async function getClaudeTokenEntry(): Promise<ClaudeTokenEntry | null> {
  if (cache && Date.now() - cache.at < (cache.entry ? HIT_TTL_MS : MISS_TTL_MS)) return cache.entry
  if (!inflight) { const p = readEntry().finally(() => { if (inflight === p) inflight = null }); inflight = p }
  return inflight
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
  cache = null; inflight = null; gen++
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

export function _resetClaudeTokenCache(): void { cache = null; inflight = null; gen++; lastVaultError = null }
