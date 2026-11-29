/** finish: the token is stored in Vault server-side (attributed to the admin) and never returned to the browser. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ stored: [] as any[], storeFails: false }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ username: 'alice' })) }))
vi.mock('@/lib/claude-token', () => ({
  storeClaudeToken: vi.fn(async (t: string, by: string) => { if (h.storeFails) throw new Error('vault down'); h.stored.push([t, by]) }),
}))

import { POST } from './route'

const TOKEN = 'sk-ant-oat01-route-test-0000000000'
const finish = () => POST(new Request('http://x/api/admin/claude/setup-token?action=finish', { method: 'POST' }) as any)

beforeEach(() => { h.stored = []; h.storeFails = false })

describe('POST setup-token?action=finish', () => {
  it('stores the sidecar token and responds without it', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      calls.push(u)
      return new Response(JSON.stringify(u.endsWith('/take') ? { token: TOKEN } : { ok: true }))
    }))
    const res = await finish()
    expect(h.stored).toEqual([[TOKEN, 'alice']])
    expect(JSON.stringify(await res.json())).not.toContain(TOKEN)
    expect(calls.some(c => c.endsWith('/cancel'))).toBe(true)
  })

  it('reports a Vault failure and keeps the sidecar copy', async () => {
    h.storeFails = true
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { calls.push(u); return new Response(JSON.stringify({ token: TOKEN })) }))
    const res = await finish()
    expect(res.status).toBe(502)
    expect(JSON.stringify(await res.json())).not.toContain(TOKEN)
    expect(calls.some(c => c.endsWith('/cancel'))).toBe(false)
  })
})
