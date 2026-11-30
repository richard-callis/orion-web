/** requireGatewayAuthForEnvironment relies on the extension's decrypt: it must not decrypt (or warn) again. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const db = vi.hoisted(() => ({ environment: { findUnique: vi.fn() } }))
vi.mock('./db', () => ({ prisma: db }))
vi.mock('./audit', () => ({ logAudit: vi.fn() }))
vi.mock('./seed-system-epic', () => ({ syncSystemRoomMembership: vi.fn() }))
vi.mock('./totp', () => ({ verifyTOTP: vi.fn(), verifyRecoveryCode: vi.fn(), consumeRecoveryCode: vi.fn() }))
vi.mock('./security/notification-service', () => ({ sendNotification: vi.fn() }))

import { requireGatewayAuthForEnvironment } from './auth'
import { resetPlaintextWarnings } from './encryption'

const req = (token: string) => ({ headers: new Headers({ authorization: `Bearer ${token}` }) })

describe('requireGatewayAuthForEnvironment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetPlaintextWarnings()
    db.environment.findUnique.mockResolvedValue({ gatewayToken: 'gw-token' })
  })

  it('accepts the stored (already decrypted) token without a plaintext warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(requireGatewayAuthForEnvironment(req('gw-token'), 'env1')).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('rejects a wrong bearer token', async () => {
    await expect(requireGatewayAuthForEnvironment(req('wrong-tok'), 'env1')).rejects.toThrow('Unauthorized')
  })
})
