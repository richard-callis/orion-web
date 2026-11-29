/** Ack-all acknowledges SecurityEvents only: it never makes an Asset known (design §9). */
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ asset: { update: vi.fn(), updateMany: vi.fn() }, ev: vi.fn(async () => ({ count: 3 })) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({ prisma: { securityEvent: { updateMany: h.ev }, asset: h.asset } }))

import { POST } from './route'

describe('POST /alerts/ack-all', () => {
  it('leaves Asset.known untouched', async () => {
    const res = await POST(new Request('http://x/api', { method: 'POST' }) as any)
    expect(await res.json()).toEqual({ acknowledged: 3 })
    expect(h.ev.mock.calls[0][0].data).not.toHaveProperty('known')
    expect(h.asset.update).not.toHaveBeenCalled()
    expect(h.asset.updateMany).not.toHaveBeenCalled()
  })
})
