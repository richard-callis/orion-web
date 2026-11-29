/** Alerts list: assetId is derived from rawEvent.assetId for dco.* events only. */
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as any[] }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({ prisma: { securityEvent: { findMany: vi.fn(async () => h.rows), count: vi.fn(async () => h.rows.length) } } }))

import { GET } from './route'

const row = (id: string, type: string, rawEvent: unknown) => ({ id, type, source: 's', severity: 50, title: 't', description: null, acknowledged: false, acknowledgedAt: null, createdAt: new Date(), rawEvent })

describe('GET /alerts', () => {
  it('derives assetId from rawEvent for dco.* events, and is null otherwise', async () => {
    h.rows = [row('1', 'dco.host.down', { assetId: 'a1' }), row('2', 'dco.host.down', {}), row('3', 'dco.host.down', null), row('4', 'host_agent', { assetId: '../../admin' })]
    const body = await (await GET(new Request('http://x/api'))).json()
    expect(body.events.map((e: any) => e.assetId)).toEqual(['a1', null, null, null])
  })
})
