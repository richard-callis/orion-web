/** Shared Claude token: Vault write shape, auth-source fallback order, and what the sidecar request carries. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ vault: null as Record<string, string> | null, readFails: false, writes: [] as any[], creds: false }))

vi.mock('./vault', () => ({
  readVaultSecret: vi.fn(async () => { if (h.readFails) throw new Error('sealed'); return h.vault }),
  updateVaultSecret: vi.fn(async (path: string, set: Record<string, string>) => { h.writes.push({ path, set }) }),
}))
vi.mock('node:fs', () => ({ default: { existsSync: vi.fn(() => h.creds) } }))

import { storeClaudeToken, claudeAuthSource, getClaudeOAuthToken, _resetClaudeTokenCache, CLAUDE_TOKEN_VAULT_PATH } from './claude-token'
import { sidecarCollect } from './agent-runner/engine/providers/claude-sidecar'

beforeEach(() => { h.vault = null; h.readFails = false; h.writes = []; h.creds = false; _resetClaudeTokenCache(); vi.unstubAllGlobals() })

describe('storeClaudeToken', () => {
  it('merge-writes oauth_token, issued_at (ISO) and issued_by with updateVaultSecret', async () => {
    await storeClaudeToken('sk-ant-oat01-example-token-0000', 'alice')
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].path).toBe(CLAUDE_TOKEN_VAULT_PATH)
    expect(CLAUDE_TOKEN_VAULT_PATH).toBe('claude/oauth-token')
    expect(Object.keys(h.writes[0].set).sort()).toEqual(['issued_at', 'issued_by', 'oauth_token'])
    expect(h.writes[0].set).toMatchObject({ oauth_token: 'sk-ant-oat01-example-token-0000', issued_by: 'alice' })
    expect(new Date(h.writes[0].set.issued_at).toISOString()).toBe(h.writes[0].set.issued_at)
  })
})

describe('auth source fallback order', () => {
  it('prefers the Vault token over the credentials file', async () => {
    h.vault = { oauth_token: 'sk-ant-oat01-from-vault-000000' }; h.creds = true
    expect(await claudeAuthSource()).toBe('vault')
    expect(await getClaudeOAuthToken()).toBe('sk-ant-oat01-from-vault-000000')
  })
  it('falls back to the credentials file when Vault has no token', async () => {
    h.vault = null; h.creds = true
    expect(await claudeAuthSource()).toBe('credentials-file')
    expect(await getClaudeOAuthToken()).toBeNull()
  })
  it('falls back to the credentials file when Vault is unavailable', async () => {
    h.readFails = true; h.creds = true
    expect(await claudeAuthSource()).toBe('credentials-file')
  })
  it('is none when neither exists', async () => {
    expect(await claudeAuthSource()).toBe('none')
  })
  it('caches the Vault read briefly', async () => {
    h.vault = { oauth_token: 'sk-ant-oat01-cached-0000000000' }
    await getClaudeOAuthToken(); h.vault = null
    expect(await getClaudeOAuthToken()).toBe('sk-ant-oat01-cached-0000000000')
  })
})

describe('sidecar request', () => {
  const send = async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'ok' })))
    vi.stubGlobal('fetch', fetchMock)
    await sidecarCollect({ messages: [{ role: 'user', content: 'hi' }] }, { timeoutMs: 1000 })
    return JSON.parse((fetchMock.mock.calls[0] as any)[1].body)
  }
  it('carries the Vault token as oauthToken', async () => {
    h.vault = { oauth_token: 'sk-ant-oat01-for-sidecar-00000' }
    expect((await send()).oauthToken).toBe('sk-ant-oat01-for-sidecar-00000')
  })
  it('omits oauthToken when Vault has none (sidecar uses its credentials file)', async () => {
    expect(await send()).not.toHaveProperty('oauthToken')
  })
})
