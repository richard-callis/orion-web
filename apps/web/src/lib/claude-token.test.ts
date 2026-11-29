/** Shared Claude token: Vault write shape, auth-source fallback order, and what the sidecar request carries. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ vault: null as Record<string, string> | null, readFails: false, writes: [] as any[], creds: false, readOpts: [] as any[] }))

vi.mock('./vault', () => ({
  readVaultSecret: vi.fn(async (_p: string, opts?: { allowEnvToken?: boolean }) => {
    h.readOpts.push(opts)
    if (h.readFails) throw new Error('sealed')
    return h.vault
  }),
  updateVaultSecret: vi.fn(async (path: string, set: Record<string, string>) => { h.writes.push({ path, set }) }),
}))
vi.mock('node:fs', () => ({ default: { existsSync: vi.fn(() => h.creds) } }))

import * as ct from './claude-token'
import { storeClaudeToken, claudeAuthSource, getClaudeOAuthToken, getClaudeTokenEntry, _resetClaudeTokenCache, CLAUDE_TOKEN_VAULT_PATH } from './claude-token'
import { sidecarCollect } from './agent-runner/engine/providers/claude-sidecar'

beforeEach(() => { h.vault = null; h.readFails = false; h.writes = []; h.creds = false; h.readOpts = []; delete process.env.VAULT_ALLOW_ENV_TOKEN; _resetClaudeTokenCache(); vi.unstubAllGlobals() })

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

describe('reading the Vault entry', () => {
  it('reads with the same env-token allowance as the write (VAULT_ALLOW_ENV_TOKEN=1)', async () => {
    process.env.VAULT_ALLOW_ENV_TOKEN = '1'
    h.vault = { oauth_token: 'sk-ant-oat01-env-token-00000000' }
    await getClaudeOAuthToken()
    expect(h.readOpts[0]).toEqual({ allowEnvToken: true })
    _resetClaudeTokenCache(); delete process.env.VAULT_ALLOW_ENV_TOKEN
    await getClaudeOAuthToken()
    expect(h.readOpts[1]).toEqual({ allowEnvToken: false })
  })
  it('trims a token with a trailing newline', async () => {
    h.vault = { oauth_token: 'sk-ant-oat01-trailing-nl-00000\n', issued_by: 'bob' }
    expect(await getClaudeTokenEntry()).toMatchObject({ token: 'sk-ant-oat01-trailing-nl-00000', issuedBy: 'bob' })
  })
  it('treats a malformed token as absent, like the sidecar does', async () => {
    h.vault = { oauth_token: 'not-a-token' }; h.creds = true
    expect(await getClaudeOAuthToken()).toBeNull()
    expect(await claudeAuthSource()).toBe('credentials-file')
  })
  it('records the Vault read error, and clears it after a good read', async () => {
    h.readFails = true
    await getClaudeOAuthToken()
    expect(ct.lastVaultError).toBe('sealed')
    _resetClaudeTokenCache(); h.readFails = false; h.vault = null
    await getClaudeOAuthToken()
    expect(ct.lastVaultError).toBeNull()
  })
  it('shares one Vault read between concurrent cache misses', async () => {
    h.vault = { oauth_token: 'sk-ant-oat01-concurrent-0000000' }
    await Promise.all([getClaudeOAuthToken(), getClaudeOAuthToken(), getClaudeOAuthToken()])
    expect(h.readOpts).toHaveLength(1)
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

describe('cache vs store race', () => {
  it('a Vault read that started before storeClaudeToken cannot repopulate the cache with its stale result', async () => {
    const { readVaultSecret } = await import('./vault')
    let release!: (v: null) => void
    vi.mocked(readVaultSecret).mockImplementationOnce(() => new Promise(r => { release = r as (v: null) => void }))
    const stale = getClaudeOAuthToken()
    await storeClaudeToken('sk-ant-oat01-stored-token-0000', 'alice')
    h.vault = { oauth_token: 'sk-ant-oat01-stored-token-0000' }
    release(null)
    await stale
    expect(await getClaudeOAuthToken()).toBe('sk-ant-oat01-stored-token-0000')
  })
})
