/** claude-refresh's token hand-off: bearer-gated with ORION_MCP_TOKEN. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ token: null as string | null, readFails: false }))
vi.mock('@/lib/vault', () => ({
  readVaultSecret: vi.fn(async () => {
    if (h.readFails) throw new Error('sealed')
    return h.token ? { oauth_token: h.token } : null
  }),
  updateVaultSecret: vi.fn(),
}))

import { _resetClaudeTokenCache } from '@/lib/claude-token'
import { GET } from './route'

const get = (auth?: string) => GET(new Request('http://x/api/internal/claude-token', { headers: auth ? { authorization: auth } : {} }) as any)

beforeEach(() => { process.env.ORION_MCP_TOKEN = 'mcp-secret'; h.token = 'sk-ant-oat01-internal-000000000'; h.readFails = false; _resetClaudeTokenCache() })
afterEach(() => { delete process.env.ORION_MCP_TOKEN })

describe('GET /api/internal/claude-token', () => {
  it('returns the token to the right bearer', async () => {
    const res = await get('Bearer mcp-secret')
    expect(await res.json()).toEqual({ token: 'sk-ant-oat01-internal-000000000' })
  })
  it('401s a wrong or missing bearer', async () => {
    expect((await get('Bearer nope')).status).toBe(401)
    expect((await get()).status).toBe(401)
  })
  it('401s everything when ORION_MCP_TOKEN is unset', async () => {
    delete process.env.ORION_MCP_TOKEN
    expect((await get('Bearer ')).status).toBe(401)
  })
  it('404s when Vault holds no token', async () => {
    h.token = null
    expect((await get('Bearer mcp-secret')).status).toBe(404)
  })
  it('503s (not 404) when Vault cannot be read', async () => {
    h.readFails = true
    expect((await get('Bearer mcp-secret')).status).toBe(503)
  })
})
