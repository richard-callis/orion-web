/** The Factory page: admins only, and what it reads for the overview. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ requireAdmin: vi.fn(), getSetting: vi.fn(), getGitProvider: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: h.getSetting }))
vi.mock('@/lib/git-provider', () => ({ getGitProvider: h.getGitProvider }))

import Page from './page'

beforeEach(() => {
  h.requireAdmin.mockReset().mockResolvedValue({ id: 'admin-1' })
  h.getSetting.mockReset().mockResolvedValue(true)
  h.getGitProvider.mockReset().mockResolvedValue({ getPRUrl: () => 'https://git.example.com/o/r/pulls/1' })
})

describe('factory page', () => {
  it('redirects anyone who is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    await expect(Page()).rejects.toThrow('redirect /')
    expect(h.getSetting).not.toHaveBeenCalled()
  })

  it('passes the configured git origin, and whether the setting turns the factory off', async () => {
    expect((await Page()).props).toEqual({ factoryOff: false, gitOrigin: 'https://git.example.com' })
    h.getSetting.mockResolvedValue(false)
    expect((await Page()).props.factoryOff).toBe(true)
    expect(h.getSetting).toHaveBeenCalledWith('factory.enabled')
  })

  it('claims neither when they cannot be read', async () => {
    h.getSetting.mockRejectedValue(new Error('no db'))
    h.getGitProvider.mockRejectedValue(new Error('not configured'))
    expect((await Page()).props).toEqual({ factoryOff: false, gitOrigin: null })
  })
})
