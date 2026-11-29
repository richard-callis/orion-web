/** setup-token route: finish stores the token in Vault server-side (attributed to the admin, never returned to the browser); other actions pass the sidecar's status through. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ stored: [] as any[], storeFails: false, user: 'alice', adminFails: false, readBack: true, entry: null as null | { issuedAt: string | null } }))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => { if (h.adminFails) throw new Error('forbidden'); return { username: h.user } }),
}))
vi.mock('@/lib/claude-token', () => ({
  storeClaudeToken: vi.fn(async (t: string, by: string) => { if (h.storeFails) throw new Error('vault down'); h.stored.push([t, by]) }),
  getClaudeOAuthToken: vi.fn(async () => (h.readBack ? 'sk-ant-readback-0000000000000' : null)),
  getClaudeTokenEntry: vi.fn(async () => h.entry),
}))

import { POST, GET } from './route'

const TOKEN = 'sk-ant-oat01-route-test-0000000000'
const post = (action: string, body?: unknown) =>
  POST(new Request(`http://x/api/admin/claude/setup-token?action=${action}`, { method: 'POST', body: body ? JSON.stringify(body) : undefined }) as any)

let calls: { url: string; method: string; headers: Record<string, string> }[]
/** Stub the sidecar: `routes` maps a path suffix to [status, json]. */
function sidecar(routes: Record<string, [number, unknown]>) {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (u: string, init: any) => {
    calls.push({ url: u, method: init?.method, headers: init?.headers ?? {} })
    const hit = Object.entries(routes).find(([k]) => u.endsWith(k))
    const [status, body] = hit?.[1] ?? [200, { ok: true }]
    return new Response(JSON.stringify(body), { status })
  }))
}

beforeEach(async () => {
  h.stored = []; h.storeFails = false; h.user = 'alice'; h.adminFails = false; h.readBack = true; h.entry = null
  sidecar({})
  await post('cancel')  // clears the module-level flow owner
})

describe('POST setup-token?action=finish', () => {
  it('stores the sidecar token and responds without it', async () => {
    sidecar({ '/take': [200, { token: TOKEN }] })
    const res = await post('finish')
    expect(h.stored).toEqual([[TOKEN, 'alice']])
    expect(JSON.stringify(await res.json())).not.toContain(TOKEN)
    expect(calls.some(c => c.url.endsWith('/cancel'))).toBe(true)
  })

  it('reports a Vault failure and keeps the sidecar copy', async () => {
    h.storeFails = true
    sidecar({ '/take': [200, { token: TOKEN }] })
    const res = await post('finish')
    expect(res.status).toBe(502)
    expect((await res.json()).error).toMatch(/retry saving/)
    expect(calls.some(c => c.url.endsWith('/cancel'))).toBe(false)
  })

  it('fails, keeping the sidecar copy, when the stored token cannot be read back', async () => {
    h.readBack = false
    sidecar({ '/take': [200, { token: TOKEN }] })
    const res = await post('finish')
    expect(res.status).toBe(502)
    expect(calls.some(c => c.url.endsWith('/cancel'))).toBe(false)
  })

  it('409s when the sidecar holds no token', async () => {
    sidecar({ '/take': [404, { error: 'No token captured' }] })
    const res = await post('finish')
    expect(res.status).toBe(409)
    expect(h.stored).toEqual([])
  })

  it('is idempotent right after another page stored the token', async () => {
    sidecar({ '/take': [404, { error: 'No token captured' }] })
    h.entry = { issuedAt: new Date(Date.now() - 30_000).toISOString() }
    const res = await post('finish')
    expect(await res.json()).toEqual({ ok: true, status: 'stored' })
    h.entry = { issuedAt: new Date(Date.now() - 10 * 60_000).toISOString() }
    expect((await post('finish')).status).toBe(409)
  })
})

describe('other actions', () => {
  it('start, code and cancel forward to the sidecar with the x-mcp-token header', async () => {
    sidecar({ '/auth/setup-token': [200, { status: 'waiting', authUrl: 'https://claude.ai/x' }], '/code': [200, { status: 'completing', authUrl: null }] })
    expect(await (await post('start')).json()).toEqual({ status: 'waiting', authUrl: 'https://claude.ai/x' })
    expect(await (await post('code', { code: 'abcd1234' })).json()).toEqual({ status: 'completing', authUrl: null })
    expect((await post('cancel')).status).toBe(200)
    expect(calls.map(c => c.url.replace(/.*\/auth/, '/auth'))).toEqual(['/auth/setup-token', '/auth/setup-token/code', '/auth/setup-token/cancel'])
    expect(calls.every(c => 'x-mcp-token' in c.headers)).toBe(true)
  })

  it('surfaces a sidecar error status instead of a 200', async () => {
    sidecar({ '/auth/setup-token': [404, { error: 'Not found' }] })
    expect((await post('start')).status).toBe(404)
    sidecar({ '/poll': [500, { error: 'boom' }] })
    expect((await GET()).status).toBe(500)
  })

  it('polls', async () => {
    sidecar({ '/poll': [200, { status: 'waiting', authUrl: 'https://claude.ai/x' }] })
    expect(await (await GET()).json()).toEqual({ status: 'waiting', authUrl: 'https://claude.ai/x' })
  })

  it('503s when the sidecar is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    expect((await post('start')).status).toBe(503)
  })

  it('rejects non-admins before touching the sidecar', async () => {
    h.adminFails = true
    const f = vi.fn(); vi.stubGlobal('fetch', f)
    await expect(post('start')).rejects.toThrow()
    await expect(GET()).rejects.toThrow()
    expect(f).not.toHaveBeenCalled()
  })
})

describe('one flow at a time', () => {
  it('blocks another admin from the live flow, but lets them replace a dead one', async () => {
    sidecar({ '/auth/setup-token': [200, { status: 'waiting', authUrl: 'https://claude.ai/x' }], '/poll': [200, { status: 'waiting' }] })
    await post('start')
    h.user = 'bob'
    expect((await post('start')).status).toBe(409)
    expect((await post('code', { code: 'abcd1234' })).status).toBe(409)
    expect((await post('finish')).status).toBe(409)
    expect((await post('cancel')).status).toBe(409)
    sidecar({ '/auth/setup-token': [200, { status: 'starting', authUrl: null }], '/poll': [200, { status: 'error' }] })
    expect((await post('start')).status).toBe(200)
    h.user = 'alice'
    expect((await post('cancel')).status).toBe(409)  // bob owns it now
    h.user = 'bob'; await post('cancel')
  })
})
