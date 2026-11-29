import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ env: null as any, health: null as any }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/db', () => ({
  prisma: { environment: { findUnique: async () => h.env }, environmentSourceHealth: { findUnique: async () => h.health } },
}))

import { GET } from './route'

const call = () => GET(new Request('http://orion.example.com/x') as any, { params: Promise.resolve({ id: 'env1' }) })
const timeout = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })

beforeEach(() => {
  h.env = { id: 'env1', gatewayUrl: 'http://gw.example.com:8080', gatewayToken: 'tok-secret', lastSeen: new Date(Date.now() - 20_000) }
  h.health = { lastSeenAt: new Date(Date.now() - 600_000) }
})

afterEach(() => vi.unstubAllGlobals())

describe('GET /api/environments/:id/infrastructure when the gateway call fails', () => {
  it('returns the diagnosis instead of a bare 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw timeout() }))
    const res = await call()
    const body = await res.json()
    expect(res.status).toBe(502)
    expect(body.error).toBe('ORION cannot reach the gateway (tcp_timeout, UND_ERR_CONNECT_TIMEOUT)')
    expect(body.detail).toContain('Target: gw.example.com:8080')
    expect(body.detail).toContain('Last successful call from ORION: 10 min ago')
    expect(body.detail).toContain('gateway → ORION direction works')
    expect(body.diagnosis).toEqual({ failureClass: 'tcp_timeout', errorCode: 'UND_ERR_CONNECT_TIMEOUT' })
    expect(JSON.stringify(body)).not.toContain('tok-secret')
  })

  it('a gateway that answers with an error keeps its own text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'kubectl: Forbidden' }), { status: 500 })))
    const res = await call()
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'kubectl: Forbidden' })
  })
})
