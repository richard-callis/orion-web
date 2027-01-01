import { it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ admin: false }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => h.admin ? Promise.resolve() : Promise.reject(new Error('Unauthorized')) }))
vi.mock('@/lib/specs/git-origin', () => ({ gitOrigin: () => Promise.resolve('https://git.example.com') }))

import Page from './page'

it('redirects anyone who is not an admin from a feature', async () => {
  await expect(Page({ params: Promise.resolve({ id: 'a' }) })).rejects.toThrow('redirect /')
})

it('gives an admin the feature and the git host to link to', async () => {
  h.admin = true
  expect((await Page({ params: Promise.resolve({ id: 'a' }) })).props).toEqual({ id: 'a', gitOrigin: 'https://git.example.com' })
})
