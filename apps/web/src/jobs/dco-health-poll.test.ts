import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ containers: vi.fn(), vault: vi.fn() }))
vi.mock('@/lib/security/dco-health', () => ({ runContainerHealth: h.containers, runVaultHealth: h.vault }))

import { runDcoHealth } from './dco-health-poll'

describe('DCO health poll', () => {
  it('a failing container read does not stop the Vault check, and nothing throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.containers.mockRejectedValue(new Error('proxy down')); h.vault.mockResolvedValue('unsealed')
    await expect(runDcoHealth(new Date())).resolves.toBeUndefined()
    expect(h.vault).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('containers check failed: proxy down'))
  })
})
