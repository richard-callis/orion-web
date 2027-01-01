/**
 * GET /api/environments adds `outageReason` to environments in error with an open gateway outage.
 * POST hands plaintext secrets to the (extension-backed) client, which encrypts them.
 */
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ envs: [] as any[], events: [] as any[] }))

vi.mock('@/lib/auth', () => ({ getCurrentUser: vi.fn(async () => ({ id: 'u1' })), requireAdmin: vi.fn(async () => ({ id: 'u1' })) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    environment: {
      findMany: vi.fn(async () => h.envs),
      create: vi.fn(async ({ data }: any) => ({ id: 'e9', name: data.name, type: data.type })),
      findUnique: vi.fn(async () => null),
    },
    mcpTool: { createMany: vi.fn(async () => ({})) },
    securityEvent: { findMany: vi.fn(async () => h.events) },
  },
}))
vi.mock('@/lib/default-novas', () => ({ seedNovaDefinitions: vi.fn(async () => {}) }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => {}), getClientIp: () => '10.0.0.1', getUserAgent: () => 'test' }))
vi.mock('@/lib/environment-dto', () => ({ toEnvironmentDTO: (e: any) => ({ id: e.id, name: e.name, status: e.status }) }))

import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db'
import { GET, POST } from './route'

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

describe('POST /api/environments', () => {
  it('passes the submitted federationToken to environment.create unchanged (the extension encrypts it)', async () => {
    const req = new NextRequest('http://localhost/api/environments', {
      method: 'POST',
      body: JSON.stringify({ name: 'hub', type: 'cluster', gatewayUrl: null, federationToken: 'fed-test-token' }),
    })
    const res = await POST(req)
    expect(res.status).toBe(201)
    const call = vi.mocked(prisma.environment.create).mock.calls[0][0] as any
    expect(call.data.federationToken).toBe('fed-test-token')
  })

  it('writes the federation role and URLs of a spoke', async () => {
    const spoke = { federationRole: 'spoke', spokeUrl: 'https://spoke.example.com', hubUrl: 'https://hub.example.com' }
    const req = new NextRequest('http://localhost/api/environments', {
      method: 'POST',
      body: JSON.stringify({ name: 'spoke', gatewayUrl: null, ...spoke }),
    })
    expect((await POST(req)).status).toBe(201)
    expect((vi.mocked(prisma.environment.create).mock.lastCall![0] as any).data).toMatchObject(spoke)
  })
})
