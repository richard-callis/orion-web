/** POST /api/features — the accepted plan is written. */
import { describe, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({
  feature: { create: vi.fn(async () => ({ id: 'f1', title: 'F' })) },
  chatRoom: { create: vi.fn(async () => ({ id: 'r1' })) },
  task: { findMany: vi.fn(async () => []) },
  $transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(db),
}))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: async () => null }))
vi.mock('@/lib/seed-system-epic', () => ({ addActiveAdminsToRoom: async () => {} }))

import { POST } from './route'

describe('POST /api/features', () => {
  it('writes the plan', async () => {
    const body = JSON.stringify({ title: 'F', epicId: 'e1', plan: 'Step 1' })
    expect((await POST(new NextRequest('http://x/api/features', { method: 'POST', body }))).status).toBe(201)
    expect(db.feature.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ plan: 'Step 1' }) }))
  })
})
