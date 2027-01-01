import { it, expect, vi } from 'vitest'

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => Promise.reject(new Error('Unauthorized')) }))

import Page from './page'

it('redirects anyone who is not an admin from a feature', async () => {
  await expect(Page({ params: Promise.resolve({ id: 'a' }) })).rejects.toThrow('redirect /')
})
