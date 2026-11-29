import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ auth: vi.fn(), findUnique: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: { environment: { findUnique: h.findUnique } } }))
vi.mock('@/lib/auth', () => ({ requireAuth: h.auth }))

import { GET } from './route'

const get = (qs: string) => GET(new NextRequest(`http://x/api/environments/e1/deployment-status${qs}`), { params: Promise.resolve({ id: 'e1' }) })

beforeEach(() => {
  h.auth.mockReset().mockResolvedValue({ id: 'u1' })
  h.findUnique.mockReset().mockResolvedValue({ id: 'e1', name: 'prod', type: 'cluster', metadata: { argocd: { reportedAt: new Date().toISOString(), applications: [{ name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy', revision: 'abc1234' }] } } })
})

describe('GET /api/environments/:id/deployment-status', () => {
  it('401 without a session, before touching the database', async () => {
    h.auth.mockRejectedValue(new Error('Unauthorized'))
    expect((await get('?app=web')).status).toBe(401)
    expect(h.findUnique).not.toHaveBeenCalled()
  })
  it('400 without app, 404 for an unknown environment', async () => {
    expect((await get('')).status).toBe(400)
    h.findUnique.mockResolvedValue(null)
    expect((await get('?app=web')).status).toBe(404)
  })
  it('400 for an expectedRevision that is not 7-40 hex chars or a bad since', async () => {
    expect((await get('?app=web&expectedRevision=abc')).status).toBe(400)
    expect((await get('?app=web&since=soon')).status).toBe(400)
  })
  it('returns the verdict', async () => {
    const r = await get('?app=web&expectedRevision=abc1234')
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ verdict: 'healthy', app: 'web', expected: { revision: { value: 'abc1234', matched: true } } })
  })
})
