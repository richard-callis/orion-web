/** resolveAgentGateway re-reads the token directly: an Environment loaded via an include is not decrypted. */
import { describe, it, expect, vi } from 'vitest'

const db = vi.hoisted(() => ({
  agentEnvironment: { findFirst: vi.fn() },
  environment: { findUnique: vi.fn() },
}))
vi.mock('./db', () => ({ prisma: db }))

import { resolveAgentGateway } from './agent-gateway'

describe('resolveAgentGateway', () => {
  it('returns the plaintext token from a direct environment read', async () => {
    db.agentEnvironment.findFirst.mockResolvedValue({ environmentId: 'env1' })
    db.environment.findUnique.mockResolvedValue({ id: 'env1', gatewayUrl: 'http://10.0.0.5:3100', gatewayToken: 'gw-plain' })
    const gw = await resolveAgentGateway('agent1')
    expect(gw?.token).toBe('gw-plain')
    expect(gw?.environmentId).toBe('env1')
    expect(db.environment.findUnique).toHaveBeenCalledWith({
      where: { id: 'env1' },
      select: { id: true, gatewayUrl: true, gatewayToken: true },
    })
  })

  it('returns null when the agent has no linked environment', async () => {
    db.agentEnvironment.findFirst.mockResolvedValue(null)
    expect(await resolveAgentGateway('agent2')).toBeNull()
  })
})
