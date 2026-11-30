import { describe, it, expect, vi, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ extends: vi.fn((e: unknown) => ({ extended: e })) }))
vi.mock('@prisma/client', () => ({
  PrismaClient: class { $extends = h.extends },
  Prisma: { defineExtension: (e: unknown) => e },
}))
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }))

import { createPrismaClient } from './db'

afterEach(() => { vi.unstubAllEnvs(); h.extends.mockClear() })

describe('createPrismaClient', () => {
  it('attaches the encryption extension even when ORION_ENCRYPTION_KEY is unset (fail closed)', () => {
    vi.stubEnv('ORION_ENCRYPTION_KEY', '')
    expect(createPrismaClient()).toHaveProperty('extended')
    expect(h.extends).toHaveBeenCalledTimes(1)
  })
  it('only the explicit raw client (backfill) skips it', () => {
    expect(createPrismaClient({ encryption: false })).not.toHaveProperty('extended')
  })
})
