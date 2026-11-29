/** Single/bulk ack acknowledges SecurityEvents only: it never makes an Asset known (design §9). */
import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ asset: { update: vi.fn(), updateMany: vi.fn() }, ev: vi.fn(async () => ({ count: 1 })) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({ prisma: { securityEvent: { updateMany: h.ev }, asset: h.asset } }))

import { POST } from './route'

describe('POST /alerts/ack', () => {
  it('leaves Asset.known untouched', async () => {
    const res = await POST(new Request('http://x/api', { method: 'POST', body: JSON.stringify({ ids: ['e1'] }) }) as any)
    expect(await res.json()).toEqual({ acknowledged: 1 })
    expect(h.asset.update).not.toHaveBeenCalled()
    expect(h.asset.updateMany).not.toHaveBeenCalled()
  })
})
