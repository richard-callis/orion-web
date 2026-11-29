/** GET /api/environments adds `outageReason` to environments in error with an open gateway outage. */
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ envs: [] as any[], events: [] as any[] }))

vi.mock('@/lib/auth', () => ({ getCurrentUser: vi.fn(async () => ({ id: 'u1' })), requireAdmin: vi.fn(async () => ({ id: 'u1' })) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    environment: { findMany: vi.fn(async () => h.envs) },
    securityEvent: { findMany: vi.fn(async () => h.events) },
  },
}))
vi.mock('@/lib/environment-dto', () => ({ toEnvironmentDTO: (e: any) => ({ id: e.id, name: e.name, status: e.status }) }))

import { GET } from './route'

describe('GET /api/environments', () => {
  it('includes outageReason for an environment in error and null for the others', async () => {
    h.envs = [
      { id: 'e1', name: 'a', status: 'error' },
      { id: 'e2', name: 'b', status: 'connected' },
    ]
    h.events = [{ environmentId: 'e1', rawEvent: { failureClass: 'tcp_timeout', targetKind: 'gateway' } }]
    const body = await (await GET()).json()
    expect(body).toEqual([
      { id: 'e1', name: 'a', status: 'error', outageReason: "Orion can't reach the gateway (connection timed out)" },
      { id: 'e2', name: 'b', status: 'connected', outageReason: null },
    ])
  })
})
