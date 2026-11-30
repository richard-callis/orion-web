import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ upsert: vi.fn(), tx: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: { systemSetting: { upsert: h.upsert }, $transaction: h.tx } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1', role: 'admin' })) }))
vi.mock('@/lib/system-cache', () => ({ invalidateAll: vi.fn() }))
vi.mock('@/lib/embedding-models', () => ({ isRefusedDefault: async () => false, EMBEDDING_MODEL_ERROR: 'x' }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))

import { saveSettings } from './actions'

describe('saveSettings server action', () => {
  it('refuses a registry-owned key and writes nothing', async () => {
    const r = await saveSettings([{ key: 'site.name', value: 'x' }, { key: 'socQuietHours', value: 'x' }])
    expect(r.error).toContain('socQuietHours')
    expect(h.tx).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
})
